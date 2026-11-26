import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFString, StandardFonts, degrees } from '@cantoo/pdf-lib';
import { describe, expect, it } from 'vitest';
import { imageDimensions, readMetadata, type WatermarkSettings } from './logic';
import { PDF_ERRORS, watermarkPdf } from './pdf';

const settings: WatermarkSettings = {
  text: 'Copie pour l’agence Exemple\nle 26/11/2026 – réservée',
  opacity: 0.3,
  sizePercent: 5,
  angle: 30,
  color: '#c00000',
  density: 'normal',
};

const fixture = new Uint8Array(readFileSync('fixtures/document-exemple.pdf'));

/** Contenu décompressé de tous les flux de contenu de la page. */
function pageContent(doc: PDFDocument, index: number): string {
  const page = doc.getPage(index);
  const contents = page.node.Contents();
  const refs = contents && 'asArray' in contents ? contents.asArray() : [page.node.get(PDFName.of('Contents'))];
  return refs
    .map((ref) => {
      const stream = doc.context.lookup(ref);
      if (!(stream instanceof PDFRawStream)) return '';
      const raw = stream.getContents();
      const filter = stream.dict.get(PDFName.of('Filter'));
      return Buffer.from(filter ? inflateSync(raw) : raw).toString('latin1');
    })
    .join('\n');
}

describe('watermarkPdf', () => {
  it('garde les pages, leur rotation et leur boîte, et ajoute le texte sur chacune', async () => {
    const { bytes, pages } = await watermarkPdf(fixture, settings);
    expect(pages).toBe(3);
    const before = await PDFDocument.load(fixture);
    const after = await PDFDocument.load(bytes);
    expect(after.getPageCount()).toBe(3);
    for (let i = 0; i < 3; i++) {
      expect(after.getPage(i).getRotation().angle).toBe(before.getPage(i).getRotation().angle);
      expect(after.getPage(i).getCropBox()).toEqual(before.getPage(i).getCropBox());
      const content = pageContent(after, i);
      // Le contenu d'origine est isolé (q … Q) avant le filigrane.
      expect(content.trimStart().startsWith('q')).toBe(true);
      // Texte encodé en hexadécimal WinAnsi : « Copie pour » = 436F70696520706F7572.
      expect(content).toContain('436F70696520706F7572');
    }
    // Page 2 tournée de 90° : le texte est dessiné à 30° + 90° dans le repère de la page.
    const rotated = pageContent(after, 1);
    // Matrice de texte cos 120°, sin 120° : -0,5 0,866.
    expect(rotated).toMatch(/-0\.(49999\d*|5) 0\.866\d* -0\.866\d* -0\.(49999\d*|5) [-\d.]+ [-\d.]+ Tm/);
  });

  it('refuse un caractère hors police standard', async () => {
    await expect(watermarkPdf(fixture, { ...settings, text: 'Copie 😀' })).rejects.toThrow(/impossible à écrire.*😀/);
  });

  it('refuse un texte vide', async () => {
    await expect(watermarkPdf(fixture, { ...settings, text: ' \n ' })).rejects.toThrow(PDF_ERRORS.text);
  });

  it('signale un PDF corrompu', async () => {
    await expect(watermarkPdf(new Uint8Array(readFileSync('fixtures/corrompu.pdf')), settings)).rejects.toThrow(PDF_ERRORS.unreadable);
  });

  it('signale un PDF chiffré', async () => {
    const doc = await PDFDocument.create();
    doc.addPage();
    doc.encrypt({ userPassword: 'secret', ownerPassword: 'secret' });
    const encrypted = await doc.save();
    await expect(watermarkPdf(encrypted, settings)).rejects.toThrow(PDF_ERRORS.encrypted);
  });
});

describe('formulaires et annotations', () => {
  const form = new Uint8Array(readFileSync('fixtures/formulaire-exemple.pdf'));

  function annotSubtypes(doc: PDFDocument): string[] {
    const annots = doc.getPage(0).node.lookupMaybe(PDFName.of('Annots'), PDFArray);
    return (annots?.asArray() ?? []).map((ref) => doc.context.lookup(ref, PDFDict).lookup(PDFName.of('Subtype'), PDFName).decodeText());
  }

  it('la fixture contient bien champs, case cochée, FreeText et lien', async () => {
    const doc = await PDFDocument.load(form);
    expect(annotSubtypes(doc).sort()).toEqual(['FreeText', 'Link', 'Widget', 'Widget']);
    expect(doc.getForm().getFields()).toHaveLength(2);
  });

  it('aplatit champs et annotations, garde les liens, trace le filigrane en dernier', async () => {
    const { bytes } = await watermarkPdf(form, settings);
    const doc = await PDFDocument.load(bytes);
    // Plus de champ remplissable ni d'annotation dessinée par le lecteur : seul le lien reste.
    expect(annotSubtypes(doc)).toEqual(['Link']);
    expect(doc.catalog.get(PDFName.of('AcroForm'))).toBeUndefined();
    const content = pageContent(doc, 0);
    // Trois apparences (champ texte, case cochée, FreeText) dessinées, puis le filigrane après la dernière.
    const draws = [...content.matchAll(/\/Annot-?\d+ Do/g)];
    expect(draws).toHaveLength(3);
    const lastDraw = draws.at(-1)!.index!;
    const watermark = content.indexOf('436F70696520706F7572');
    expect(watermark).toBeGreaterThan(lastDraw);
    expect(content.slice(watermark)).not.toMatch(/ Do\b/);
    // L'apparence du FreeText est placée sur son rectangle (300, 500).
    expect(content).toMatch(/1 0 0 1 300 500 cm\s+\/Annot-?\d+ Do/);
  });

  it('refuse une annotation visible sans apparence enregistrée', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage();
    const annot = doc.context.register(
      doc.context.obj({ Type: 'Annot', Subtype: 'FreeText', Rect: [10, 10, 200, 60], Contents: PDFString.of('x'), DA: PDFString.of('/Helv 12 Tf 0 g') }),
    );
    page.node.set(PDFName.of('Annots'), doc.context.obj([annot]));
    await expect(watermarkPdf(await doc.save(), settings)).rejects.toThrow(PDF_ERRORS.annotation);
  });

  it('ignore une annotation masquée, dessine la case décochée avec son apparence /Off', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage();
    await doc.embedFont(StandardFonts.Helvetica);
    const box = doc.getForm().createCheckBox('non');
    box.addToPage(page, { x: 50, y: 50, width: 20, height: 20 });
    const hidden = doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Square', Rect: [10, 10, 50, 50], F: 2 }));
    page.node.lookup(PDFName.of('Annots'), PDFArray).push(hidden);
    const { bytes } = await watermarkPdf(await doc.save(), settings);
    const out = await PDFDocument.load(bytes);
    expect(annotSubtypes(out)).toEqual([]);
    // Seule la case (cadre vide) est dessinée ; l'annotation masquée ne l'est pas.
    expect([...pageContent(out, 0).matchAll(/ Do\b/g)]).toHaveLength(1);
  });
});

describe('fixtures images', () => {
  it('le JPEG porte un EXIF fictif avec GPS', () => {
    expect(readMetadata(new Uint8Array(readFileSync('fixtures/photo-exif-gps.jpg')))).toMatchObject({ exif: true, gps: true });
  });

  it('dimensions lues dans l’en-tête', () => {
    for (const f of ['fixtures/photo-exif-gps.jpg', 'fixtures/exemple.png', 'fixtures/exemple.heic']) {
      expect(imageDimensions(new Uint8Array(readFileSync(f)))).toEqual({ width: 640, height: 480 });
    }
  });
});

describe('cas de la revue', () => {
  async function onePage(size: [number, number] = [100, 100]) {
    const doc = await PDFDocument.create();
    const page = doc.addPage(size);
    return { doc, page };
  }

  function opaqueAppearance(doc: PDFDocument, w: number, h: number) {
    return doc.context.register(doc.context.stream(`1 0 0 rg 0 0 ${w} ${h} re f`, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, w, h] }));
  }

  function addAnnot(doc: PDFDocument, page: ReturnType<PDFDocument['addPage']>, dict: Record<string, unknown>) {
    const ref = doc.context.register(doc.context.obj(dict as never));
    const annots = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
    if (annots) annots.push(ref);
    else page.node.set(PDFName.of('Annots'), doc.context.obj([ref]));
    return ref;
  }

  function annotDicts(doc: PDFDocument) {
    const annots = doc.getPage(0).node.lookupMaybe(PDFName.of('Annots'), PDFArray);
    return (annots?.asArray() ?? []).map((r) => doc.context.lookup(r, PDFDict));
  }

  it('lien avec apparence opaque : apparence aplatie sous le filigrane, lien gardé sans /AP ni bordure', async () => {
    const { doc, page } = await onePage();
    addAnnot(doc, page, { Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 100, 100], AP: { N: opaqueAppearance(doc, 100, 100) }, A: { S: 'URI', URI: PDFString.of('https://example.invalid/') } });
    const out = await PDFDocument.load((await watermarkPdf(await doc.save(), settings)).bytes);
    const [link] = annotDicts(out);
    expect(link!.get(PDFName.of('AP'))).toBeUndefined();
    expect(link!.lookup(PDFName.of('Border'), PDFArray).asArray().map(String)).toEqual(['0', '0', '0']);
    const content = pageContent(out, 0);
    expect(content.indexOf('436F70696520706F7572')).toBeGreaterThan(content.search(/\/Annot-?\d+ Do/));
    expect(content.search(/\/Annot-?\d+ Do/)).toBeGreaterThan(-1);
  });

  it('NeedAppearances avec des champs : refus', async () => {
    const { doc, page } = await onePage([300, 300]);
    const field = doc.getForm().createTextField('montant');
    field.setText('900');
    field.addToPage(page, { x: 10, y: 10, width: 100, height: 20 });
    doc.getForm().acroForm.dict.set(PDFName.of('NeedAppearances'), doc.context.obj(true));
    await expect(watermarkPdf(await doc.save({ updateFieldAppearances: false }), settings)).rejects.toThrow(PDF_ERRORS.needAppearances);
  });

  it('NeedAppearances sans champ affiché : accepté', async () => {
    const { doc } = await onePage();
    doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: [], NeedAppearances: true }));
    await expect(watermarkPdf(await doc.save(), settings)).resolves.toMatchObject({ pages: 1 });
  });

  it('zone visible = CropBox ∩ MediaBox : filigrane dans la MediaBox', async () => {
    const { doc, page } = await onePage();
    page.setCropBox(0, -260, 3000, 3000);
    const out = await PDFDocument.load((await watermarkPdf(await doc.save(), settings)).bytes);
    const content = pageContent(out, 0);
    // Origines du texte : toutes à moins d'un bloc de la MediaBox 100 × 100.
    const origins = [...content.matchAll(/ (-?[\d.]+) (-?[\d.]+) Tm/g)].map((m) => [Number(m[1]), Number(m[2])]);
    expect(origins.length).toBeGreaterThan(0);
    for (const [x, y] of origins) {
      expect(x).toBeGreaterThan(-150);
      expect(x).toBeLessThan(250);
      expect(y).toBeGreaterThan(-150);
      expect(y).toBeLessThan(250);
    }
  });

  it('NoView retiré même avec Print ; sans Print mais visible : aplati', async () => {
    const { doc, page } = await onePage();
    addAnnot(doc, page, { Type: 'Annot', Subtype: 'Square', Rect: [0, 0, 50, 50], F: 32 | 4, AP: { N: opaqueAppearance(doc, 50, 50) } });
    addAnnot(doc, page, { Type: 'Annot', Subtype: 'Square', Rect: [50, 50, 100, 100], F: 0, AP: { N: opaqueAppearance(doc, 50, 50) } });
    const out = await PDFDocument.load((await watermarkPdf(await doc.save(), settings)).bytes);
    expect(annotDicts(out)).toEqual([]);
    expect([...pageContent(out, 0).matchAll(/ Do\b/g)]).toHaveLength(1);
    expect(pageContent(out, 0)).toMatch(/1 0 0 1 50 50 cm\s+\/Annot-?\d+ Do/);
  });

  it('NoRotate sur page tournée : refus ; sur page droite : accepté', async () => {
    for (const rotation of [90, 0]) {
      const { doc, page } = await onePage();
      page.setRotation(degrees(rotation));
      addAnnot(doc, page, { Type: 'Annot', Subtype: 'Stamp', Rect: [10, 10, 40, 40], F: 16 | 4, AP: { N: opaqueAppearance(doc, 30, 30) } });
      const run = watermarkPdf(await doc.save(), settings);
      if (rotation) await expect(run).rejects.toThrow(PDF_ERRORS.noRotate);
      else await expect(run).resolves.toMatchObject({ pages: 1 });
    }
  });

  it('pièces jointes retirées (/EmbeddedFiles, FileAttachment, /AF)', async () => {
    const { doc, page } = await onePage();
    await doc.attach(new TextEncoder().encode('contenu fictif'), 'piece.txt', { mimeType: 'text/plain' });
    const fs = doc.context.register(doc.context.obj({ Type: 'Filespec', F: PDFString.of('note.txt') }));
    addAnnot(doc, page, { Type: 'Annot', Subtype: 'FileAttachment', Rect: [0, 0, 20, 20], FS: fs, AP: { N: opaqueAppearance(doc, 20, 20) } });
    addAnnot(doc, page, { Type: 'Annot', Subtype: 'FileAttachment', Rect: [30, 0, 50, 20], FS: fs });
    const result = await watermarkPdf(await doc.save(), settings);
    expect(result.attachmentsRemoved).toBeGreaterThan(0);
    const out = await PDFDocument.load(result.bytes);
    expect(annotDicts(out)).toEqual([]);
    const names = out.catalog.lookupMaybe(PDFName.of('Names'), PDFDict);
    expect(names?.get(PDFName.of('EmbeddedFiles'))).toBeUndefined();
    expect(out.catalog.get(PDFName.of('AF'))).toBeUndefined();
    // Aucun objet de pièce jointe ne subsiste dans le fichier, même non référencé.
    const leftovers = out.context.enumerateIndirectObjects().filter(([, obj]) => {
      const dict = obj instanceof PDFDict ? obj : 'dict' in obj && obj.dict instanceof PDFDict ? obj.dict : null;
      const type = dict?.get(PDFName.of('Type'));
      return type === PDFName.of('EmbeddedFile') || type === PDFName.of('Filespec');
    });
    expect(leftovers).toEqual([]);
  });
});

describe('contre-revue', () => {
  const ok = (doc: PDFDocument) => doc.save().then((b) => watermarkPdf(b, settings));

  function addAnnot(doc: PDFDocument, page: ReturnType<PDFDocument['addPage']>, dict: Record<string, unknown>) {
    const ref = doc.context.register(doc.context.obj(dict as never));
    const annots = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
    if (annots) annots.push(ref);
    else page.node.set(PDFName.of('Annots'), doc.context.obj([ref]));
    return ref;
  }

  function redBox(doc: PDFDocument, w: number, h: number) {
    return doc.context.register(doc.context.stream(`1 0 0 rg 0 0 ${w} ${h} re f`, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, w, h] }));
  }

  it('annotation soumise à un groupe /OC désactivé : dessin conditionné par /OC … BDC … EMC', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([100, 100]);
    const ocg = doc.context.register(doc.context.obj({ Type: 'OCG', Name: PDFString.of('Calque masqué') }));
    doc.catalog.set(PDFName.of('OCProperties'), doc.context.obj({ OCGs: [ocg], D: { OFF: [ocg] } }));
    addAnnot(doc, page, { Type: 'Annot', Subtype: 'Square', Rect: [0, 0, 100, 100], OC: ocg, AP: { N: redBox(doc, 100, 100) } });
    const out = await PDFDocument.load((await ok(doc)).bytes);
    const content = pageContent(out, 0);
    const m = /\/OC \/(\S+) BDC\s+q\s+[^Q]*\/Annot-?\d+ Do\s+Q\s+EMC/.exec(content);
    expect(m).not.toBeNull();
    const props = out.getPage(0).node.Resources()!.lookup(PDFName.of('Properties'), PDFDict);
    expect(props.get(PDFName.of(m![1]!))).toEqual(ocg);
  });

  it('pages partageant un tableau /Contents et des ressources : une seule mosaïque par page', async () => {
    const doc = await PDFDocument.create();
    const p1 = doc.addPage([200, 300]);
    const p2 = doc.addPage([400, 150]);
    p2.setRotation(degrees(90));
    const s = doc.context.register(doc.context.stream('0 0 1 rg 10 10 50 50 re f'));
    const contents = doc.context.register(doc.context.obj([s]));
    const resources = doc.context.register(doc.context.obj({}));
    for (const p of [p1, p2]) {
      p.node.set(PDFName.of('Contents'), contents);
      p.node.set(PDFName.of('Resources'), resources);
    }
    const out = await PDFDocument.load((await ok(doc)).bytes);
    for (const i of [0, 1]) expect([...pageContent(out, i).matchAll(/\bBT\b/g)]).toHaveLength(1);
    // Le flux d'origine reste partagé et intact.
    for (const i of [0, 1]) expect(pageContent(out, i)).toContain('10 10 50 50 re f');
  });

  it('/AF sur un élément de structure : flux du fichier joint neutralisé et compté', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([100, 100]);
    const file = doc.context.register(doc.context.stream('contenu-joint-fictif', { Type: 'EmbeddedFile' }));
    const spec = doc.context.register(doc.context.obj({ Type: 'Filespec', F: PDFString.of('joint.txt'), EF: { F: file } }));
    const elem = doc.context.register(doc.context.obj({ Type: 'StructElem', S: 'Document', AF: [spec] }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.obj({ Type: 'StructTreeRoot', K: elem }));
    const result = await ok(doc);
    expect(result.attachmentsRemoved).toBeGreaterThan(0);
    expect(Buffer.from(result.bytes).includes(Buffer.from('contenu-joint-fictif'))).toBe(false);
    const out = await PDFDocument.load(result.bytes);
    const left = out.context.enumerateIndirectObjects().filter(([, o]) => 'dict' in o && (o as PDFRawStream).dict.get(PDFName.of('Type')) === PDFName.of('EmbeddedFile'));
    expect(left).toEqual([]);
  });

  it('non-régression : une forme nommée /AF et un glyphe Type 3 nommé /AF restent dessinés', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([200, 200]);
    const form = doc.context.register(doc.context.stream('0 1 0 rg 0 0 20 20 re f', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 20, 20] }));
    const glyph = doc.context.register(doc.context.stream('1000 0 0 0 750 750 d1 0 0 750 750 re f'));
    const t3 = doc.context.register(
      doc.context.obj({
        Type: 'Font', Subtype: 'Type3', FontBBox: [0, 0, 750, 750], FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
        CharProcs: { AF: glyph }, Encoding: { Type: 'Encoding', Differences: [65, PDFName.of('AF')] }, FirstChar: 65, LastChar: 65, Widths: [1000],
      } as never),
    );
    page.node.set(PDFName.of('Resources'), doc.context.obj({ XObject: { AF: form }, Font: { T3: t3 } }));
    const s = doc.context.register(doc.context.stream('q /AF Do Q BT /T3 20 Tf 50 50 Td (A) Tj ET'));
    page.node.set(PDFName.of('Contents'), s);
    const out = await PDFDocument.load((await ok(doc)).bytes);
    const res = out.getPage(0).node.Resources()!;
    expect(res.lookup(PDFName.of('XObject'), PDFDict).get(PDFName.of('AF'))).toBeDefined();
    const font = res.lookup(PDFName.of('Font'), PDFDict).lookup(PDFName.of('T3'), PDFDict);
    expect(font.lookup(PDFName.of('CharProcs'), PDFDict).get(PDFName.of('AF'))).toBeDefined();
    expect(out.context.lookup(font.lookup(PDFName.of('CharProcs'), PDFDict).get(PDFName.of('AF')))).toBeInstanceOf(PDFRawStream);
    expect(pageContent(out, 0)).toContain('/AF Do');
  });

  it('/NeedAppearances avec seulement des widgets masqués : accepté', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([300, 300]);
    const field = doc.getForm().createTextField('cache');
    field.setText('secret');
    field.addToPage(page, { x: 10, y: 10, width: 100, height: 20, hidden: true });
    doc.getForm().acroForm.dict.set(PDFName.of('NeedAppearances'), doc.context.obj(true));
    await expect(watermarkPdf(await doc.save({ updateFieldAppearances: false }), settings)).resolves.toMatchObject({ pages: 1 });
  });

  it('lien dont l’apparence est retirée : /H /N (pas d’inversion au clic)', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([100, 100]);
    addAnnot(doc, page, { Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 50, 50], AP: { N: redBox(doc, 50, 50) }, A: { S: 'URI', URI: PDFString.of('https://example.invalid/') } });
    addAnnot(doc, page, { Type: 'Annot', Subtype: 'Link', Rect: [50, 50, 100, 100], A: { S: 'URI', URI: PDFString.of('https://example.invalid/') } });
    const out = await PDFDocument.load((await ok(doc)).bytes);
    const links = out.getPage(0).node.lookup(PDFName.of('Annots'), PDFArray).asArray().map((r) => out.context.lookup(r, PDFDict));
    for (const l of links) expect(l.get(PDFName.of('H'))).toBe(PDFName.of('N'));
  });

  it('purge : /Info, /Names /Dests et arbre de structure cyclique conservés', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([100, 100]);
    doc.setTitle('Titre fictif');
    const dest = doc.context.obj([page.ref, PDFName.of('Fit')]);
    doc.catalog.set(PDFName.of('Names'), doc.context.obj({ Dests: { Names: [PDFString.of('debut'), dest] } }));
    const rootRef = doc.context.nextRef();
    const elemRef = doc.context.nextRef();
    doc.context.assign(elemRef, doc.context.obj({ Type: 'StructElem', S: 'P', P: rootRef, Pg: page.ref }));
    doc.context.assign(rootRef, doc.context.obj({ Type: 'StructTreeRoot', K: elemRef }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), rootRef);
    const out = await PDFDocument.load((await ok(doc)).bytes, { updateMetadata: false });
    expect(out.getTitle()).toBe('Titre fictif');
    const names = out.catalog.lookup(PDFName.of('Names'), PDFDict).lookup(PDFName.of('Dests'), PDFDict);
    expect(names.lookup(PDFName.of('Names'), PDFArray).size()).toBe(2);
    const root = out.catalog.lookup(PDFName.of('StructTreeRoot'), PDFDict);
    const elem = root.lookup(PDFName.of('K'), PDFDict);
    expect(elem.get(PDFName.of('P'))).toEqual(out.catalog.get(PDFName.of('StructTreeRoot')));
  });
});

describe('contre-revue 9f93b27', () => {
  const run = (doc: PDFDocument) => doc.save().then((b) => watermarkPdf(b, settings));

  it('pièce jointe : /Type du Filespec indirect, flux sans /Type, et /EF sans /Type du tout', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([100, 100]);
    const typeRef = doc.context.register(PDFName.of('Filespec'));
    const f1 = doc.context.register(doc.context.stream('secret-numero-un'));
    const f2 = doc.context.register(doc.context.stream('secret-numero-deux'));
    const spec1 = doc.context.register(doc.context.obj({ Type: typeRef, F: PDFString.of('a.txt'), EF: { F: f1 } }));
    const spec2 = doc.context.register(doc.context.obj({ F: PDFString.of('b.txt'), EF: { UF: f2 } }));
    const elem = doc.context.register(doc.context.obj({ Type: 'StructElem', S: 'Document', AF: [spec1, spec2] }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.obj({ Type: 'StructTreeRoot', K: elem }));
    const result = await run(doc);
    expect(result.attachmentsRemoved).toBe(2);
    const text = Buffer.from(result.bytes).toString('latin1');
    expect(text).not.toContain('secret-numero-un');
    expect(text).not.toContain('secret-numero-deux');
    const out = await PDFDocument.load(result.bytes);
    for (const [, o] of out.context.enumerateIndirectObjects()) {
      if (o instanceof PDFDict) {
        expect(o.get(PDFName.of('EF'))).toBeUndefined();
        expect(o.get(PDFName.of('RF'))).toBeUndefined();
      }
    }
  });

  it('lien sans /AP avec bordure rouge de 4 pt : bordure dessinée sous le filigrane, puis retirée du lien', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([200, 200]);
    const link = doc.context.register(
      doc.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [20, 30, 120, 80], Border: [0, 0, 4], C: [1, 0, 0], A: { S: 'URI', URI: PDFString.of('https://example.invalid/') } }),
    );
    const dashed = doc.context.register(
      doc.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [20, 100, 120, 150], BS: { W: 2, S: 'D', D: [3, 2] }, C: [0, 0, 1], A: { S: 'URI', URI: PDFString.of('https://example.invalid/') } }),
    );
    page.node.set(PDFName.of('Annots'), doc.context.obj([link, dashed]));
    const out = await PDFDocument.load((await run(doc)).bytes);
    const content = pageContent(out, 0);
    // Rectangle rouge de 4 pt, intérieur au /Rect (décalé d'un demi-trait), tracé avant le filigrane.
    const border = content.search(/1 0 0 RG\s+4 w\s+\[\]\s*0 d\s+22 32 96 46 re\s+S/);
    expect(border).toBeGreaterThan(-1);
    expect(content).toMatch(/0 0 1 RG\s+2 w\s+\[3 2\] 0 d\s+21 101 98 48 re\s+S/);
    expect(content.indexOf('436F70696520706F7572')).toBeGreaterThan(border);
    for (const ref of out.getPage(0).node.lookup(PDFName.of('Annots'), PDFArray).asArray()) {
      const l = out.context.lookup(ref, PDFDict);
      expect(l.lookup(PDFName.of('Border'), PDFArray).asArray().map(String)).toEqual(['0', '0', '0']);
      expect(l.get(PDFName.of('BS'))).toBeUndefined();
    }
  });

  it('lien sans couleur /C : bordure laissée telle quelle (rien à reproduire)', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([200, 200]);
    const link = doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [20, 30, 120, 80], Border: [0, 0, 2] }));
    page.node.set(PDFName.of('Annots'), doc.context.obj([link]));
    const out = await PDFDocument.load((await run(doc)).bytes);
    const l = out.context.lookup(out.getPage(0).node.lookup(PDFName.of('Annots'), PDFArray).get(0), PDFDict);
    expect(l.lookup(PDFName.of('Border'), PDFArray).asArray().map(String)).toEqual(['0', '0', '2']);
  });

  it('150 000 références dans /Contents : pas de dépassement de pile', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([100, 100]);
    const s = doc.context.register(doc.context.stream(' '));
    page.node.set(PDFName.of('Contents'), doc.context.obj(new Array(150_000).fill(s)));
    await expect(run(doc)).resolves.toMatchObject({ pages: 1 });
  }, 60_000);
});

describe('non-régression : ressources nommées /EF', () => {
  it('forme, police et glyphe Type 3 nommés /EF restent intacts', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([200, 200]);
    const form = doc.context.register(doc.context.stream('0 1 0 rg 0 0 20 20 re f', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 20, 20] }));
    const helv = doc.context.register(doc.context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica' }));
    const glyph = doc.context.register(doc.context.stream('1000 0 0 0 750 750 d1 0 0 750 750 re f'));
    const t3 = doc.context.register(
      doc.context.obj({
        Type: 'Font', Subtype: 'Type3', FontBBox: [0, 0, 750, 750], FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
        CharProcs: { EF: glyph }, Encoding: { Type: 'Encoding', Differences: [65, PDFName.of('EF')] }, FirstChar: 65, LastChar: 65, Widths: [1000],
      } as never),
    );
    page.node.set(PDFName.of('Resources'), doc.context.obj({ XObject: { EF: form }, Font: { EF: helv, T3: t3 } }));
    page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream('q /EF Do Q BT /EF 12 Tf 10 10 Td (x) Tj ET BT /T3 20 Tf 50 50 Td (A) Tj ET')));
    const result = await watermarkPdf(await doc.save(), settings);
    expect(result.attachmentsRemoved).toBe(0);
    const out = await PDFDocument.load(result.bytes);
    const res = out.getPage(0).node.Resources()!;
    expect(out.context.lookup(res.lookup(PDFName.of('XObject'), PDFDict).get(PDFName.of('EF')))).toBeInstanceOf(PDFRawStream);
    const fonts = res.lookup(PDFName.of('Font'), PDFDict);
    expect(fonts.lookup(PDFName.of('EF'), PDFDict).get(PDFName.of('BaseFont'))).toBe(PDFName.of('Helvetica'));
    const procs = fonts.lookup(PDFName.of('T3'), PDFDict).lookup(PDFName.of('CharProcs'), PDFDict);
    expect(out.context.lookup(procs.get(PDFName.of('EF')))).toBeInstanceOf(PDFRawStream);
  });
});
