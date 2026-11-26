import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFString, StandardFonts, degrees } from '@cantoo/pdf-lib';
import { describe, expect, it } from 'vitest';
import { imageDimensions, readMetadata, type WatermarkSettings } from './logic';
import { PDF_ERRORS, attachmentScan, watermarkPdf } from './pdf';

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

  it('lien dont l’apparence est aplatie : /H /N ; lien sans apparence intact', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([100, 100]);
    addAnnot(doc, page, { Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 50, 50], AP: { N: redBox(doc, 50, 50) }, A: { S: 'URI', URI: PDFString.of('https://example.invalid/') } });
    addAnnot(doc, page, { Type: 'Annot', Subtype: 'Link', Rect: [50, 50, 100, 100], A: { S: 'URI', URI: PDFString.of('https://example.invalid/') } });
    const out = await PDFDocument.load((await ok(doc)).bytes);
    const [withAp, withoutAp] = out.getPage(0).node.lookup(PDFName.of('Annots'), PDFArray).asArray().map((r) => out.context.lookup(r, PDFDict));
    expect(withAp!.get(PDFName.of('H'))).toBe(PDFName.of('N'));
    // Lien sans apparence : laissé intact.
    expect(withoutAp!.get(PDFName.of('H'))).toBeUndefined();
  });

  it('/Info, /Names /Dests et arbre de structure cyclique conservés', async () => {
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
  it('forme et glyphe Type 3 nommés /EF restent intacts ; une police nommée /EF fait refuser le PDF (faux positif assumé)', async () => {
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
    page.node.set(PDFName.of('Resources'), doc.context.obj({ XObject: { EF: form }, Font: { T3: t3 } }));
    page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream('q /EF Do Q BT /T3 20 Tf 50 50 Td (A) Tj ET')));
    const result = await watermarkPdf(await doc.save(), settings);
    const out = await PDFDocument.load(result.bytes);
    const res = out.getPage(0).node.Resources()!;
    expect(out.context.lookup(res.lookup(PDFName.of('XObject'), PDFDict).get(PDFName.of('EF')))).toBeInstanceOf(PDFRawStream);
    expect(pageContent(out, 0)).toContain('/EF Do');
    const procs = res.lookup(PDFName.of('Font'), PDFDict).lookup(PDFName.of('T3'), PDFDict).lookup(PDFName.of('CharProcs'), PDFDict);
    expect(out.context.lookup(procs.get(PDFName.of('EF')))).toBeInstanceOf(PDFRawStream);

    // Une police nommée /EF : son dictionnaire ressemble à un /EF de fichiers (entrées résolues en dictionnaires).
    // La détection, volontairement large, refuse alors le PDF : rien n'est perdu, l'utilisateur est prévenu.
    const doc2 = await PDFDocument.create();
    const page2 = doc2.addPage([200, 200]);
    const desc = doc2.context.register(doc2.context.obj({ Type: 'FontDescriptor', FontName: 'Helvetica' }));
    const helv2 = doc2.context.register(doc2.context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', FontDescriptor: desc }));
    page2.node.set(PDFName.of('Resources'), doc2.context.obj({ Font: { EF: helv2 } }));
    await expect(watermarkPdf(await doc2.save(), settings)).rejects.toThrow(PDF_ERRORS.attachment);
  });
});

describe('pièces jointes : refus', () => {
  async function base() {
    const doc = await PDFDocument.create();
    const page = doc.addPage([100, 100]);
    return { doc, page };
  }
  const refused = async (doc: PDFDocument) => expect(watermarkPdf(await doc.save(), settings)).rejects.toThrow(PDF_ERRORS.attachment);

  it('message', () => {
    expect(PDF_ERRORS.attachment).toBe('Ce PDF contient des pièces jointes ; retirez-les avant d’ajouter un filigrane.');
  });

  it('/Names /EmbeddedFiles', async () => {
    const { doc } = await base();
    await doc.attach(new TextEncoder().encode('fictif'), 'a.txt', { mimeType: 'text/plain' });
    await refused(doc);
  });

  it('annotation FileAttachment, même sans apparence', async () => {
    const { doc, page } = await base();
    const annot = doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'FileAttachment', Rect: [0, 0, 20, 20], FS: PDFString.of('note.txt') }));
    page.node.set(PDFName.of('Annots'), doc.context.obj([annot]));
    await refused(doc);
  });

  it('/AF dans le catalogue ou dans une page', async () => {
    const a = await base();
    a.doc.catalog.set(PDFName.of('AF'), a.doc.context.obj([]));
    await refused(a.doc);
    const b = await base();
    b.page.node.set(PDFName.of('AF'), b.doc.context.obj([]));
    await refused(b.doc);
  });

  it('/EF avec une entrée null et un flux sans /Type, rattaché à un élément de structure', async () => {
    const { doc } = await base();
    const file = doc.context.register(doc.context.stream('secret-fictif'));
    const spec = doc.context.register(doc.context.obj({ F: PDFString.of('a.txt'), EF: { F: file, UF: null } } as never));
    const elem = doc.context.register(doc.context.obj({ Type: 'StructElem', S: 'Document', AF: [spec] }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.obj({ Type: 'StructTreeRoot', K: elem }));
    await refused(doc);
  });

  it('/RF de fichiers liés, avec une entrée null', async () => {
    const { doc } = await base();
    const part = doc.context.register(doc.context.stream('partie-fictive'));
    const rf = doc.context.register(doc.context.obj([PDFString.of('p1'), part]));
    const spec = doc.context.register(doc.context.obj({ Type: 'Filespec', F: PDFString.of('a.txt'), RF: { F: rf, UF: null } } as never));
    doc.catalog.set(PDFName.of('Extra'), spec);
    await refused(doc);
  });

  it('PDF sans pièce jointe : accepté', async () => {
    const { doc } = await base();
    await expect(watermarkPdf(await doc.save(), settings)).resolves.toMatchObject({ pages: 1 });
  });
});

describe('liens sans apparence : intacts', () => {
  it('bordure rouge de 4 pt laissée au lecteur, rien dessiné', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([200, 200]);
    const link = doc.context.register(
      doc.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [20, 30, 120, 80], Border: [15, 15, 4], C: [1, 0, 0], A: { S: 'URI', URI: PDFString.of('https://example.invalid/') } }),
    );
    page.node.set(PDFName.of('Annots'), doc.context.obj([link]));
    const out = await PDFDocument.load((await watermarkPdf(await doc.save(), settings)).bytes);
    const l = out.context.lookup(out.getPage(0).node.lookup(PDFName.of('Annots'), PDFArray).get(0), PDFDict);
    expect(l.lookup(PDFName.of('Border'), PDFArray).asArray().map(String)).toEqual(['15', '15', '4']);
    expect(l.lookup(PDFName.of('C'), PDFArray).asArray().map(String)).toEqual(['1', '0', '0']);
    expect(l.get(PDFName.of('H'))).toBeUndefined();
    expect(pageContent(out, 0)).not.toMatch(/ RG\b/);
  });

  it('lien /NoRotate sans apparence sur une page tournée : refus, comme toute annotation NoRotate', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([200, 200]);
    page.setRotation(degrees(90));
    const link = doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [20, 30, 120, 80], F: 16, BS: { W: 2, S: 'U' }, C: [1, 0, 0] }));
    page.node.set(PDFName.of('Annots'), doc.context.obj([link]));
    await expect(watermarkPdf(await doc.save(), settings)).rejects.toThrow(PDF_ERRORS.noRotate);
  });
});

describe('pile et volume d’opérateurs', () => {
  it('page 14 400 × 3, 100 lignes « I », 2 %, Dense : pas de dépassement de pile', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([14400, 3]);
    const text = new Array(100).fill('I').join('\n');
    await expect(watermarkPdf(await doc.save(), { ...settings, text, sizePercent: 2, angle: 0, density: 'dense' })).resolves.toMatchObject({ pages: 1 });
  }, 120_000);
});

describe('revue finale d7d560f', () => {
  const refuses = async (doc: PDFDocument, message: string) => expect(watermarkPdf(await doc.save(), settings)).rejects.toThrow(message);

  function withAf(doc: PDFDocument, spec: unknown) {
    const elem = doc.context.register(doc.context.obj({ Type: 'StructElem', S: 'Document', AF: [spec] } as never));
    doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.obj({ Type: 'StructTreeRoot', K: elem }));
  }

  it.each([2, 3])('/EF atteint par %i références successives : refus', async (hops) => {
    const doc = await PDFDocument.create();
    doc.addPage([100, 100]);
    const file = doc.context.register(doc.context.stream('secret-fictif'));
    let ef = doc.context.register(doc.context.obj({ F: file }));
    for (let i = 1; i < hops; i++) ef = doc.context.register(ef);
    withAf(doc, doc.context.obj({ F: PDFString.of('a.txt'), EF: ef }));
    await refuses(doc, PDF_ERRORS.attachment);
  });

  it('cycle de références sur /EF : considéré comme pièce jointe, refus', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([100, 100]);
    const a = doc.context.nextRef();
    const b = doc.context.nextRef();
    doc.context.assign(a, b);
    doc.context.assign(b, a);
    withAf(doc, doc.context.obj({ F: PDFString.of('a.txt'), EF: a }));
    await refuses(doc, PDF_ERRORS.attachment);
  });

  it('plafond global d’opérateurs, toutes pages confondues', async () => {
    const doc = await PDFDocument.create();
    for (let i = 0; i < 3; i++) doc.addPage([14400, 3]);
    const text = new Array(100).fill('I').join('\n');
    await expect(watermarkPdf(await doc.save(), { ...settings, text, sizePercent: 2, angle: 0, density: 'dense' })).rejects.toThrow(PDF_ERRORS.tooComplex);
  }, 120_000);

  it('tableau /RF partagé : examiné une seule fois, chaque élément décompté', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([100, 100]);
    const items = Array.from({ length: 1000 }, (_, i) => PDFString.of(`partie-${i}`));
    const shared = doc.context.register(doc.context.obj(items));
    for (let i = 0; i < 100; i++) doc.context.register(doc.context.obj({ RF: { F: shared } }));
    // Budget de 10 000 visites : suffisant si le tableau n'est examiné qu'une fois (pas de flux : aucune pièce jointe).
    expect(attachmentScan(doc, 10_000)).toBe(false);
    // Budget trop faible pour décompter ses 1000 éléments : considéré comme présent (refus).
    expect(attachmentScan(doc, 500)).toBe(true);
  });

  it('formulaire XFA : refus', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([100, 100]);
    const xfa = doc.context.register(doc.context.stream('<xdp:xdp/>'));
    doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: [], XFA: xfa }));
    expect(PDF_ERRORS.xfa).toBe('Ce PDF contient un formulaire XFA ; imprimez-le en PDF avant d’ajouter un filigrane.');
    await refuses(doc, PDF_ERRORS.xfa);
  });

  it('bulle /Popup ouverte rattachée à une note affichée : refus ; fermée : acceptée', async () => {
    for (const open of [true, false]) {
      const doc = await PDFDocument.create();
      const page = doc.addPage([200, 200]);
      const ap = doc.context.register(doc.context.stream('1 1 0 rg 0 0 20 20 re f', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 20, 20] }));
      const note = doc.context.nextRef();
      const popup = doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Popup', Rect: [30, 30, 180, 120], Parent: note, Open: open }));
      doc.context.assign(note, doc.context.obj({ Type: 'Annot', Subtype: 'Text', Rect: [10, 10, 30, 30], Contents: PDFString.of('Note fictive'), Popup: popup, AP: { N: ap } }));
      page.node.set(PDFName.of('Annots'), doc.context.obj([note, popup]));
      const run = watermarkPdf(await doc.save(), settings);
      if (open) await expect(run).rejects.toThrow(PDF_ERRORS.openPopup);
      else await expect(run).resolves.toMatchObject({ pages: 1 });
    }
  });
});

describe('vérification 03bd567', () => {
  it('bulle /Open true dont la note est sur un calque désactivé : acceptée', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([200, 200]);
    const ocg = doc.context.register(doc.context.obj({ Type: 'OCG', Name: PDFString.of('Calque masqué') }));
    doc.catalog.set(PDFName.of('OCProperties'), doc.context.obj({ OCGs: [ocg], D: { OFF: [ocg] } }));
    const ap = doc.context.register(doc.context.stream('1 1 0 rg 0 0 20 20 re f', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 20, 20] }));
    const note = doc.context.nextRef();
    const popup = doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Popup', Rect: [30, 30, 180, 120], Parent: note, Open: true }));
    doc.context.assign(note, doc.context.obj({ Type: 'Annot', Subtype: 'Text', Rect: [10, 10, 30, 30], Contents: PDFString.of('Note fictive'), Popup: popup, OC: ocg, AP: { N: ap } }));
    page.node.set(PDFName.of('Annots'), doc.context.obj([note, popup]));
    await expect(watermarkPdf(await doc.save(), settings)).resolves.toMatchObject({ pages: 1 });
  });
});
