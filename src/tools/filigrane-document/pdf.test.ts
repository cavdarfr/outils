import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFString, StandardFonts } from '@cantoo/pdf-lib';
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
