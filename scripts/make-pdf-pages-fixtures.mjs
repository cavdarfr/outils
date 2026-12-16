// Génère les PDF d'exemple synthétiques de l'outil pdf-pages (formes, lettres, aucune donnée réelle).
// Usage : node scripts/make-pdf-pages-fixtures.mjs   (après make-fixtures.mjs ; macOS requis pour le JPEG 2000 via `sips`)
//
// Chaque fichier déclenche un cas que l'outil doit gérer, et que les tests e2e vérifient. Les formats diffèrent
// (A4, A5, Letter, paysage) pour que les tests reconnaissent chaque page du PDF produit.
//   pdf-pages-a.pdf : 3 pages (A4, A5, A4), police standard non incorporée (Helvetica : polices de pdf.js servies par le site)
//                    et couleurs CMJN (profil ICC et module wasm qcms de pdf.js) ;
//   pdf-pages-b.pdf : 2 pages (A4 paysage, Letter), la première avec une rotation d'origine de 90°, la seconde avec une image
//                    JPEG 2000 (module wasm OpenJPEG) et du texte en CMap prédéfinie (fichiers CMap de pdf.js) ;
//   pdf-pages-liens.pdf : 3 pages, liens internes (directs, GoTo, destination nommée), note et signets ;
//   pdf-pages-pieges.pdf : chaîne /Next, action partagée, JavaScript, formulaire sur deux pages, pièce jointe ;
//   pdf-pages-calques.pdf : un calque caché par défaut ;
//   pdf-pages-corrompu.pdf : en-tête PDF suivi de données sans structure ;
//   pdf-pages-protege.pdf  : chiffré, mot de passe d'ouverture « secret ».
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFOperator,
  PDFOperatorNames,
  PDFString,
  StandardFonts,
  beginText,
  cmyk,
  concatTransformationMatrix,
  degrees,
  drawObject,
  endText,
  moveText,
  popGraphicsState,
  pushGraphicsState,
  rgb,
  setFontAndSize,
  showText,
} from '@cantoo/pdf-lib';

// Dates fixes : le même script produit les mêmes fichiers.
const DATE = new Date('2026-01-01T00:00:00Z');
const A4 = [595.28, 841.89];
const A5 = [419.53, 595.28];
const LETTER = [612, 792];

function fixed(doc, title) {
  doc.setTitle(title);
  doc.setProducer('scripts/make-pdf-pages-fixtures.mjs');
  doc.setCreator('scripts/make-pdf-pages-fixtures.mjs');
  doc.setCreationDate(DATE);
  doc.setModificationDate(DATE);
}

async function save(doc, path) {
  writeFileSync(path, await doc.save({ useObjectStreams: false }));
  console.log(`${path} généré`);
}

async function documentA() {
  const doc = await PDFDocument.create();
  fixed(doc, 'Document A');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= 3; i++) {
    const page = doc.addPage(i === 2 ? A5 : A4);
    page.drawRectangle({ x: 40, y: page.getHeight() - 260, width: page.getWidth() - 80, height: 220, color: cmyk(i === 1 ? 1 : 0, i === 2 ? 1 : 0, i === 3 ? 1 : 0, 0) });
    page.drawText(`A${i}`, { x: page.getWidth() / 2 - 90, y: 120, size: 140, font, color: rgb(0.1, 0.1, 0.1) });
  }
  return doc;
}

async function documentB() {
  const doc = await PDFDocument.create();
  fixed(doc, 'Document B');
  const font = await doc.embedFont(StandardFonts.Helvetica);

  // Page paysage tournée de 90° dans le fichier : elle s'affiche en portrait.
  const first = doc.addPage([A4[1], A4[0]]);
  first.drawRectangle({ x: 60, y: 60, width: 300, height: 200, color: rgb(0.85, 0.3, 0.2) });
  first.drawText('B1', { x: 420, y: 200, size: 140, font });
  first.setRotation(degrees(90));

  const second = doc.addPage(LETTER);
  second.drawText('B2', { x: 220, y: 100, size: 140, font });

  // Image JPEG 2000 (JPXDecode) tirée de l'image synthétique fixtures/exemple.png.
  const dir = mkdtempSync(join(tmpdir(), 'pdf-fixtures-'));
  try {
    const jp2Path = join(dir, 'exemple.jp2');
    execFileSync('sips', ['-s', 'format', 'jp2', '-Z', '160', 'fixtures/exemple.png', '--out', jp2Path], { stdio: 'ignore' });
    const jp2 = readFileSync(jp2Path);
    const image = doc.context.stream(jp2, {
      Type: 'XObject',
      Subtype: 'Image',
      Width: 160,
      Height: 120,
      BitsPerComponent: 8,
      Filter: 'JPXDecode',
    });
    const name = second.node.newXObject('Jpx', doc.context.register(image));
    second.pushOperators(pushGraphicsState(), concatTransformationMatrix(320, 0, 0, 240, 137, 450), drawObject(name), popGraphicsState());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Police CID non incorporée avec CMap prédéfinie : pdf.js doit charger UniGB-UCS2-H.bcmap.
  const cidFont = doc.context.register(
    doc.context.obj({
      Type: 'Font',
      Subtype: 'CIDFontType0',
      BaseFont: 'STSong-Light',
      CIDSystemInfo: { Registry: doc.context.obj('Adobe'), Ordering: doc.context.obj('GB1'), Supplement: 4 },
      FontDescriptor: doc.context.register(
        doc.context.obj({ Type: 'FontDescriptor', FontName: 'STSong-Light', Flags: 6, FontBBox: [0, -200, 1000, 900], ItalicAngle: 0, Ascent: 880, Descent: -120, CapHeight: 880, StemV: 80 }),
      ),
    }),
  );
  const type0 = doc.context.register(
    doc.context.obj({ Type: 'Font', Subtype: 'Type0', BaseFont: 'STSong-Light-UniGB-UCS2-H', Encoding: 'UniGB-UCS2-H', DescendantFonts: [cidFont] }),
  );
  const cjk = second.node.newFontDictionary('Cjk', type0);
  second.pushOperators(beginText(), setFontAndSize(cjk, 36), moveText(60, 380), showText(PDFHexString.of('4E2D6587')), endText());
  return doc;
}

/**
 * Liens internes, signets et annotation : sert à vérifier ce que l'export conserve.
 * Page 1 : lien direct vers la page 3, lien GoTo vers la page 2, lien vers une destination nommée.
 * Page 2 : note (annotation Text) rattachée à sa page par /P. Signets vers les trois pages.
 */
async function liens() {
  const doc = await PDFDocument.create();
  fixed(doc, 'Document avec liens');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const pages = [1, 2, 3].map((i) => {
    const page = doc.addPage(A4);
    page.drawText(`L${i}`, { x: 220, y: 400, size: 140, font });
    return page;
  });
  const [p1, p2, p3] = pages.map((p) => p.ref);
  const ctx = doc.context;
  const link = (rect, entries) => ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: rect, Border: [0, 0, 0], ...entries }));
  pages[0].node.set(
    PDFName.of('Annots'),
    ctx.obj([
      link([50, 700, 250, 750], { Dest: [p3, 'Fit'] }),
      link([50, 600, 250, 650], { A: { S: 'GoTo', D: [p2, 'XYZ', 0, 800, 0] } }),
      link([50, 500, 250, 550], { Dest: PDFString.of('chapitre3') }),
    ]),
  );
  pages[1].node.set(
    PDFName.of('Annots'),
    ctx.obj([ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Text', Rect: [300, 700, 320, 720], Contents: PDFString.of('Note de la page 2'), P: p2 }))]),
  );
  // Destination nommée (dictionnaire /Dests du catalogue) et signets.
  doc.catalog.set(PDFName.of('Dests'), ctx.obj({ chapitre3: [p3, 'Fit'] }));
  const outlines = ctx.nextRef();
  const items = [p1, p2, p3].map(() => ctx.nextRef());
  items.forEach((ref, i) => {
    const entries = { Title: PDFString.of(`Page ${i + 1}`), Parent: outlines, Dest: [[p1, p2, p3][i], 'Fit'] };
    if (i > 0) entries.Prev = items[i - 1];
    if (i < items.length - 1) entries.Next = items[i + 1];
    ctx.assign(ref, ctx.obj(entries));
  });
  ctx.assign(outlines, ctx.obj({ Type: 'Outlines', First: items[0], Last: items[2], Count: 3 }));
  doc.catalog.set(PDFName.of('Outlines'), outlines);
  return doc;
}

/**
 * Cas limites de la copie de pages (revue) :
 * page 1 : lien GoTo vers la page 2 suivi (/Next) d'un GoTo vers la page 3 ; deux liens partageant la même
 *          action GoTo indirecte vers la page 2 ; un lien à action JavaScript ; un lien dont la chaîne /Next
 *          contient deux fois le même GoTo vers la page 3 ; /PieceInfo qui cite la page 3 ; une propriété de
 *          contenu marqué (/Resources) qui cite la page 2 ; un fichier associé (/AF) ; un lien GoToR dont la
 *          spécification de fichier embarque le fichier ;
 * page 2 : widget d'un champ de formulaire dont l'autre widget est en page 4 (/Parent → /Kids), avec son
 *          apparence enregistrée et une action automatique JavaScript (/AA), une pièce jointe (annotation FileAttachment), des annotations
 *          3D (script dans son flux), RichMedia, Movie, Sound et Screen, une fenêtre /Popup rattachée à la
 *          pièce jointe, une seconde annotation Sound dont le /Subtype est une référence indirecte ;
 * page 3 : ressources héritées de l'arbre des pages, dont une propriété qui cite la page 4, une forme
 *          graphique avec un fichier associé (/AF) et une forme dessinée dont le nom de ressource est /AF ;
 *          un champ de signature dont la valeur est un dictionnaire /Sig ;
 * page 4 : second widget du champ. Les pages 3 et 4 sont celles que les tests écartent ;
 * catalogue : un calque dont le dictionnaire cite la page 4.
 */
async function pieges() {
  const doc = await PDFDocument.create();
  fixed(doc, 'Cas limites');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const pages = [1, 2, 3, 4].map((i) => {
    const page = doc.addPage(A4);
    page.drawText(`P${i}`, { x: 220, y: 400, size: 140, font });
    return page;
  });
  const [, p2, p3, p4] = pages.map((p) => p.ref);
  const ctx = doc.context;
  const js = () => ctx.obj({ S: 'JavaScript', JS: PDFString.of('app.alert("synthétique")') });
  const shared = ctx.register(ctx.obj({ S: 'GoTo', D: [p2, 'Fit'] }));
  const goToP3 = ctx.register(ctx.obj({ S: 'GoTo', D: [p3, 'Fit'] }));
  const link = (y, entries) => ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [50, y, 250, y + 40], Border: [0, 0, 0], ...entries }));
  pages[0].node.set(
    PDFName.of('Annots'),
    ctx.obj([
      link(700, { A: { S: 'GoTo', D: [p2, 'Fit'], Next: { S: 'GoTo', D: [p3, 'Fit'] } } }),
      link(640, { A: shared }),
      link(580, { A: shared }),
      link(520, { A: js() }),
      // Chaîne dont deux entrées sont le même GoTo indirect vers la page 3.
      link(460, { A: { S: 'GoTo', D: [p2, 'Fit'], Next: [goToP3, goToP3] } }),
      // Lien vers un autre fichier, dont la spécification embarque le fichier.
      link(400, { A: { S: 'GoToR', D: [0, 'Fit'], F: { Type: 'Filespec', F: PDFString.of('autre.pdf'), EF: { F: ctx.register(ctx.stream('fichier lié synthétique', { Type: 'EmbeddedFile' })) } } } }),
    ]),
  );
  // Champ texte à deux widgets (pages 2 et 4), action JavaScript à la frappe, apparence enregistrée.
  const helv = ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: 'WinAnsiEncoding' }));
  const appearance = (content) => ctx.register(ctx.stream(content, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 250, 30], Resources: { Font: { Helv: helv } } }));
  const field = ctx.nextRef();
  const widget = (ref) =>
    ctx.register(
      ctx.obj({ Type: 'Annot', Subtype: 'Widget', Rect: [50, 700, 300, 730], P: ref, Parent: field, AA: { K: js() }, AP: { N: appearance('BT /Helv 12 Tf 2 10 Td (valeur) Tj ET') } }),
    );
  const w2 = widget(p2);
  const w4 = widget(p4);
  ctx.assign(field, ctx.obj({ FT: 'Tx', T: PDFString.of('champ'), V: PDFString.of('valeur synthétique'), Kids: [w2, w4], AA: { F: js() } }));
  // Champ de signature (page 3), dont la valeur est un dictionnaire /Sig synthétique.
  const signature = ctx.register(
    ctx.obj({
      Type: 'Annot',
      Subtype: 'Widget',
      FT: 'Sig',
      T: PDFString.of('signature'),
      Rect: [50, 100, 250, 150],
      P: pages[2].ref,
      AP: { N: appearance('0 0 1 rg 0 0 200 2 re f') },
      V: ctx.register(ctx.obj({ Type: 'Sig', Filter: 'Adobe.PPKLite', SubFilter: 'adbe.pkcs7.detached', Contents: PDFHexString.of('00112233'), Name: PDFString.of('Signataire synthétique') })),
    }),
  );
  pages[2].node.set(PDFName.of('Annots'), ctx.obj([signature]));
  doc.catalog.set(PDFName.of('AcroForm'), ctx.obj({ Fields: [field, signature], DA: PDFString.of('/Helv 12 Tf 0 g'), Q: 0, DR: { Font: { Helv: helv } } }));
  const embedded = ctx.register(ctx.stream('pièce jointe synthétique', { Type: 'EmbeddedFile' }));
  const attachment = ctx.register(
    ctx.obj({ Type: 'Annot', Subtype: 'FileAttachment', Rect: [400, 700, 420, 720], FS: { Type: 'Filespec', F: PDFString.of('jointe.txt'), EF: { F: embedded } } }),
  );
  // Annotations 3D (script dans le flux /3DD) et multimédias.
  const script3d = ctx.register(ctx.stream('// script 3D synthétique', {}));
  const u3d = ctx.register(ctx.stream('U3D synthétique', { Type: '3D', Subtype: 'U3D', OnInstantiate: script3d }));
  const media = (subtype, y, entries = {}) => ctx.register(ctx.obj({ Type: 'Annot', Subtype: subtype, Rect: [400, y, 440, y + 30], ...entries }));
  // Fenêtre de la pièce jointe : elle cite l'annotation FileAttachment par /Parent.
  const popup = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Popup', Rect: [420, 600, 560, 700], Parent: attachment }));
  ctx.lookup(attachment).set(PDFName.of('Popup'), popup);
  pages[1].node.set(
    PDFName.of('Annots'),
    ctx.obj([
      w2,
      attachment,
      popup,
      // Sous-type écrit en référence indirecte.
      media(ctx.register(PDFName.of('Sound')), 400, { Sound: ctx.register(ctx.stream('son synthétique 2', { Type: 'Sound', R: 8000 })) }),
      media('3D', 600, { '3DD': u3d }),
      media('RichMedia', 560),
      media('Movie', 520, { Movie: { F: PDFString.of('film.mov') } }),
      media('Sound', 480, { Sound: ctx.register(ctx.stream('son synthétique', { Type: 'Sound', R: 8000 })) }),
      media('Screen', 440),
    ]),
  );
  pages[3].node.set(PDFName.of('Annots'), ctx.obj([w4]));
  // Données privées d'application qui citent la page 3.
  pages[0].node.set(PDFName.of('PieceInfo'), ctx.obj({ Synthetique: { LastModified: PDFString.of('D:20000101000000Z'), Private: { Voir: p3 } } }));
  // Propriété de contenu marqué de la page 1 qui cite la page 2.
  pages[0].node.Resources().set(PDFName.of('Properties'), ctx.obj({ Marque: { Voir: p2 } }));
  // Ressources de la page 3 héritées de l'arbre des pages, avec une propriété qui cite la page 4.
  const inherited = pages[2].node.Resources();
  pages[2].node.delete(PDFName.of('Resources'));
  inherited.set(PDFName.of('Properties'), ctx.obj({ Marque: { Voir: p4 } }));
  // Forme graphique héritée avec un fichier associé.
  const formAf = ctx.register(ctx.stream('fichier associé à une forme', { Type: 'EmbeddedFile' }));
  const form = ctx.register(
    ctx.stream('', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 10, 10], AF: [ctx.obj({ Type: 'Filespec', F: PDFString.of('forme.txt'), EF: { F: formAf } })] }),
  );
  // Forme graphique héritée dont le nom de ressource est /AF, dessinée par la page 3.
  const formNamedAf = ctx.register(ctx.stream('q 0 0 1 rg 0 0 10 10 re f Q', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 10, 10] }));
  inherited.set(PDFName.of('XObject'), ctx.obj({ Forme: form, AF: formNamedAf }));
  pages[2].pushOperators(pushGraphicsState(), concatTransformationMatrix(20, 0, 0, 20, 60, 60), drawObject('AF'), popGraphicsState());
  doc.catalog.Pages().set(PDFName.of('Resources'), inherited);
  // Calque qui cite la page 4.
  const ocg = ctx.register(ctx.obj({ Type: 'OCG', Name: PDFString.of('Note'), Voir: p4 }));
  doc.catalog.set(PDFName.of('OCProperties'), ctx.obj({ OCGs: [ocg], D: { BaseState: 'ON' } }));
  // Fichier associé (/AF) à la page 1.
  const associated = ctx.register(ctx.stream('fichier associé synthétique', { Type: 'EmbeddedFile' }));
  pages[0].node.set(PDFName.of('AF'), ctx.obj([ctx.obj({ Type: 'Filespec', F: PDFString.of('associe.txt'), AFRelationship: 'Supplement', EF: { F: associated } })]));
  return doc;
}

/** Calques : « Visible » affiché, « Masqué » caché par défaut, avec un rectangle rouge dans le calque caché. */
async function calques() {
  const doc = await PDFDocument.create();
  fixed(doc, 'Calques');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage(A4);
  const ctx = doc.context;
  const visible = ctx.register(ctx.obj({ Type: 'OCG', Name: PDFString.of('Visible') }));
  const masque = ctx.register(ctx.obj({ Type: 'OCG', Name: PDFString.of('Masqué') }));
  doc.catalog.set(PDFName.of('OCProperties'), ctx.obj({ OCGs: [visible, masque], D: { BaseState: 'ON', OFF: [masque], Order: [visible, masque] } }));
  page.node.Resources().set(PDFName.of('Properties'), ctx.obj({ Vis: visible, Cache: masque }));
  const oc = (tag) => PDFOperator.of(PDFOperatorNames.BeginMarkedContentSequence, [PDFName.of('OC'), PDFName.of(tag)]);
  const end = () => PDFOperator.of(PDFOperatorNames.EndMarkedContent);
  page.pushOperators(oc('Vis'));
  page.drawText('C1', { x: 220, y: 600, size: 140, font });
  page.pushOperators(end(), oc('Cache'));
  page.drawRectangle({ x: 60, y: 100, width: 475, height: 300, color: rgb(0.9, 0.1, 0.1) });
  page.pushOperators(end());
  return doc;
}

async function protege() {
  const doc = await PDFDocument.create();
  fixed(doc, 'Document protégé');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  doc.addPage(A4).drawText('Protégé', { x: 150, y: 400, size: 60, font });
  doc.encrypt({ userPassword: 'secret', ownerPassword: 'proprietaire' });
  return doc;
}

function corrompu() {
  // En-tête valide, puis octets pseudo-aléatoires déterministes : ni objets, ni table xref, ni trailer.
  const bytes = Buffer.alloc(4096);
  let x = 12345;
  for (let i = 0; i < bytes.length; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    bytes[i] = x >> 16;
  }
  return Buffer.concat([Buffer.from('%PDF-1.7\n'), bytes]);
}

await save(await documentA(), 'fixtures/pdf-pages-a.pdf');
await save(await documentB(), 'fixtures/pdf-pages-b.pdf');
await save(await liens(), 'fixtures/pdf-pages-liens.pdf');
await save(await pieges(), 'fixtures/pdf-pages-pieges.pdf');
await save(await calques(), 'fixtures/pdf-pages-calques.pdf');
// Chiffrement aléatoire : le fichier change à chaque génération, il n'est donc réécrit que s'il manque.
if (!existsSync('fixtures/pdf-pages-protege.pdf')) await save(await protege(), 'fixtures/pdf-pages-protege.pdf');
writeFileSync('fixtures/pdf-pages-corrompu.pdf', corrompu());
console.log('fixtures/pdf-pages-corrompu.pdf généré');
