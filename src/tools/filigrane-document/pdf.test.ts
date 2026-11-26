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
    expect(result.attachmentsRemoved).toBeGreaterThanOrEqual(3);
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
