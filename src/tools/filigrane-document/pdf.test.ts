import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { PDFDocument, PDFName, PDFRawStream } from '@cantoo/pdf-lib';
import { describe, expect, it } from 'vitest';
import { readMetadata, type WatermarkSettings } from './logic';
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

describe('fixture JPEG', () => {
  it('porte un EXIF fictif avec GPS', () => {
    expect(readMetadata(new Uint8Array(readFileSync('fixtures/photo-exif-gps.jpg')))).toMatchObject({ exif: true, gps: true });
  });
});
