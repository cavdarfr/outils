// Génère les fixtures synthétiques de l'outil filigrane-document (aucune donnée réelle).
// Usage : node scripts/make-filigrane-fixtures.mjs   (macOS requis : `sips` pour le JPEG ;
// fixtures/exemple.png doit exister, voir scripts/make-fixtures.mjs)
//
// - fixtures/document-exemple.pdf : 3 pages synthétiques (A4 portrait, page tournée de 90°, paysage avec CropBox décalée) ;
// - fixtures/photo-exif-gps.jpg : 640 × 480, EXIF fictif (marque « Fictif », orientation 6 = tournée de 90°,
//   position GPS 0° N 0° E, point fictif au large du golfe de Guinée) ;
// - fixtures/corrompu.pdf : en-tête PDF suivi d'octets sans structure ;
// - fixtures/exemple.webp : WebP sans perte de 1 × 1 pixel (pour le repli WebP → PNG de Safari) ;
// - fixtures/formulaire-exemple.pdf : champ texte rempli, case cochée, annotation FreeText opaque et lien sans apparence.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFDocument, PDFName, PDFString, StandardFonts, degrees, rgb } from '@cantoo/pdf-lib';

// PDF ------------------------------------------------------------------

const doc = await PDFDocument.create();
doc.setTitle('Document d’exemple synthétique');
doc.setProducer('scripts/make-filigrane-fixtures.mjs');
doc.setCreationDate(new Date('2026-01-01T00:00:00Z'));
doc.setModificationDate(new Date('2026-01-01T00:00:00Z'));
const font = await doc.embedFont(StandardFonts.Helvetica);
const sizes = [
  [595, 842],
  [595, 842],
  [842, 595],
];
sizes.forEach(([w, h], i) => {
  const page = doc.addPage([w, h]);
  page.drawText(`Document d’exemple synthétique, page ${i + 1}`, { x: 50, y: h - 80, size: 20, font, color: rgb(0.1, 0.1, 0.1) });
  page.drawRectangle({ x: 50, y: 50, width: w - 100, height: h - 160, borderColor: rgb(0.2, 0.4, 0.8), borderWidth: 2 });
  if (i === 1) page.setRotation(degrees(90));
  if (i === 2) page.setCropBox(40, 30, w - 80, h - 60);
});
writeFileSync('fixtures/document-exemple.pdf', await doc.save({ useObjectStreams: false }));

// PDF avec formulaire et annotations --------------------------------------

{
  const form = await PDFDocument.create();
  form.setProducer('scripts/make-filigrane-fixtures.mjs');
  form.setCreationDate(new Date('2026-01-01T00:00:00Z'));
  form.setModificationDate(new Date('2026-01-01T00:00:00Z'));
  const helv = await form.embedFont(StandardFonts.Helvetica);
  const page = form.addPage([595, 842]);
  page.drawText('Formulaire d’exemple synthétique', { x: 50, y: 780, size: 20, font: helv });
  const field = form.getForm().createTextField('nom');
  field.setText('Valeur fictive du champ');
  field.addToPage(page, { x: 50, y: 680, width: 300, height: 30, font: helv, backgroundColor: rgb(1, 1, 1) });
  const box = form.getForm().createCheckBox('accord');
  box.addToPage(page, { x: 50, y: 630, width: 20, height: 20 });
  box.check();

  // Annotation FreeText opaque, avec son apparence enregistrée.
  const ap = form.context.register(
    form.context.stream('1 1 0 rg 0 0 200 60 re f BT /F1 14 Tf 0 0 0 rg 10 25 Td (Mention fictive) Tj ET', {
      Type: 'XObject',
      Subtype: 'Form',
      BBox: [0, 0, 200, 60],
      Resources: { Font: { F1: helv.ref } },
    }),
  );
  const freeText = form.context.register(
    form.context.obj({
      Type: 'Annot',
      Subtype: 'FreeText',
      Rect: [300, 500, 500, 560],
      Contents: PDFString.of('Mention fictive'),
      DA: PDFString.of('/Helv 14 Tf 0 g'),
      F: 4,
      AP: { N: ap },
    }),
  );
  const link = form.context.register(
    form.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [50, 400, 250, 420], Border: [0, 0, 0], A: { S: 'URI', URI: PDFString.of('https://example.invalid/') } }),
  );
  const annots = page.node.lookup(PDFName.of('Annots'));
  annots.push(freeText);
  annots.push(link);
  writeFileSync('fixtures/formulaire-exemple.pdf', await form.save({ useObjectStreams: false }));
}

// WebP minimal --------------------------------------------------------------

// En-tête RIFF/WEBP + bloc VP8L d'un pixel ; aucune donnée d'origine extérieure.
writeFileSync('fixtures/exemple.webp', Buffer.from('UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==', 'base64'));

// PDF corrompu ----------------------------------------------------------

const junk = Buffer.alloc(2048);
for (let i = 0; i < junk.length; i++) junk[i] = (i * 37 + 11) & 0xff;
writeFileSync('fixtures/corrompu.pdf', Buffer.concat([Buffer.from('%PDF-1.7\n'), junk]));

// JPEG avec EXIF et GPS fictifs -----------------------------------------

/** Bloc TIFF gros-boutiste : IFD0 (marque, modèle, orientation, pointeur GPS) puis IFD GPS. */
function exifTiff() {
  const entries0 = [];
  const entriesGps = [];
  const data = [];
  // Les décalages sont relatifs au début du TIFF ; les valeurs longues vont après les deux IFD.
  const ifd0Offset = 8;
  const ifd0Size = 2 + 4 * 12 + 4;
  const gpsOffset = ifd0Offset + ifd0Size;
  const gpsSize = 2 + 5 * 12 + 4;
  let dataOffset = gpsOffset + gpsSize;
  const addData = (bytes) => {
    const at = dataOffset;
    data.push(...bytes);
    dataOffset += bytes.length;
    return at;
  };
  const ascii = (s) => [...Buffer.from(`${s}\0`, 'latin1')];
  const u32 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  const entry = (tag, type, count, valueBytes) => [tag >> 8, tag & 255, type >> 8, type & 255, ...u32(count), ...valueBytes];
  const inline = (bytes) => [...bytes, 0, 0, 0, 0].slice(0, 4);
  const rationalZero = [...u32(0), ...u32(1), ...u32(0), ...u32(1), ...u32(0), ...u32(1)];

  const make = ascii('Fictif');
  const model = ascii('Appareil de test');
  entries0.push(entry(0x010f, 2, make.length, u32(addData(make))));
  entries0.push(entry(0x0110, 2, model.length, u32(addData(model))));
  entries0.push(entry(0x0112, 3, 1, inline([0, 6])));
  entries0.push(entry(0x8825, 4, 1, u32(gpsOffset)));

  entriesGps.push(entry(0x0000, 1, 4, inline([2, 3, 0, 0])));
  entriesGps.push(entry(0x0001, 2, 2, inline(ascii('N'))));
  entriesGps.push(entry(0x0002, 5, 3, u32(addData(rationalZero))));
  entriesGps.push(entry(0x0003, 2, 2, inline(ascii('E'))));
  entriesGps.push(entry(0x0004, 5, 3, u32(addData(rationalZero))));

  return Buffer.from([
    ...Buffer.from('MM'), 0, 42, ...u32(ifd0Offset),
    0, entries0.length, ...entries0.flat(), ...u32(0),
    0, entriesGps.length, ...entriesGps.flat(), ...u32(0),
    ...data,
  ]);
}

const dir = mkdtempSync(join(tmpdir(), 'filigrane-'));
try {
  const jpgPath = join(dir, 'base.jpg');
  execFileSync('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '85', 'fixtures/exemple.png', '--out', jpgPath], { stdio: 'ignore' });
  const jpg = readFileSync(jpgPath);
  // Retire tous les segments APP1 écrits par sips, puis insère l'EXIF fictif juste après SOI.
  const kept = [];
  let i = 2;
  while (jpg[i] === 0xff && jpg[i + 1] !== 0xda) {
    const len = jpg.readUInt16BE(i + 2);
    if (jpg[i + 1] !== 0xe1) kept.push(jpg.subarray(i, i + 2 + len));
    i += 2 + len;
  }
  const payload = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), exifTiff()]);
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, (payload.length + 2) >> 8, (payload.length + 2) & 255]), payload]);
  writeFileSync('fixtures/photo-exif-gps.jpg', Buffer.concat([jpg.subarray(0, 2), app1, ...kept, jpg.subarray(i)]));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log('fixtures/document-exemple.pdf, formulaire-exemple.pdf, photo-exif-gps.jpg, exemple.webp et corrompu.pdf générés');
