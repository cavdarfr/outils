import type * as PdfLib from '@cantoo/pdf-lib';
import {
  LINE_HEIGHT,
  appearanceMatrix,
  intersectBoxes,
  displaySize,
  displayToPage,
  fontSizeFor,
  hexToRgb,
  lineOrigins,
  mosaic,
  normalizeRotation,
  textLines,
  unencodableChars,
  type Matrix,
  type WatermarkSettings,
} from './logic';

export const PDF_ERRORS = {
  encrypted: 'PDF protégé par mot de passe ou chiffré : retirez la protection (en l’enregistrant à nouveau sans mot de passe) puis réessayez.',
  unreadable: 'PDF illisible ou endommagé.',
  empty: 'Ce PDF ne contient aucune page.',
  text: 'Texte du filigrane vide.',
  annotation:
    'Ce PDF contient des annotations ou des champs de formulaire sans apparence enregistrée : impossible de les placer sous le filigrane. Enregistrez-le d’abord en PDF depuis votre lecteur (Imprimer, puis « Enregistrer en PDF ») et réessayez.',
  needAppearances:
    'Ce PDF demande au lecteur de redessiner ses champs de formulaire : leur affichage ne peut pas être reproduit fidèlement sous le filigrane. Enregistrez-le d’abord en PDF depuis votre lecteur (Imprimer, puis « Enregistrer en PDF ») et réessayez.',
  noRotate:
    'Ce PDF contient, sur une page tournée, des annotations qui ne tournent pas avec la page : impossible de les placer fidèlement sous le filigrane. Enregistrez-le d’abord en PDF depuis votre lecteur (Imprimer, puis « Enregistrer en PDF ») et réessayez.',
  attachment:
    'Ce PDF contient des fichiers joints qui n’ont pas pu être supprimés de façon vérifiable : ils resteraient extractibles sans filigrane. Enregistrez-le d’abord en PDF depuis votre lecteur (Imprimer, puis « Enregistrer en PDF ») et réessayez.',
} as const;

type Lib = typeof PdfLib;
type Doc = PdfLib.PDFDocument;
type Page = PdfLib.PDFPage;

/**
 * Règle d'aplatissement, fondée sur l'affichage à l'écran :
 * - Hidden (2) ou NoView (32) : annotation invisible à l'écran, retirée (elle n'est donc pas imprimée non plus) ;
 * - sinon l'apparence est dessinée dans la page, que l'indicateur Print soit présent ou non (la copie produite
 *   s'imprime comme elle s'affiche) ;
 * - NoRotate (16) sur une page tournée : refus (l'annotation ne suit pas la rotation de la page) ;
 * - NoZoom (8) : dessinée à sa taille nominale, celle de l'affichage à 100 %.
 */
const INVISIBLE_FLAGS = 2 | 32;
const NO_ROTATE = 16;

function numbers(lib: Lib, doc: Doc, value: PdfLib.PDFObject | undefined): number[] | null {
  const arr = value && doc.context.lookup(value);
  if (!(arr instanceof lib.PDFArray)) return null;
  const out = arr.asArray().map((v) => doc.context.lookup(v));
  return out.every((v) => v instanceof lib.PDFNumber) ? out.map((v) => (v as PdfLib.PDFNumber).asNumber()) : null;
}

/**
 * Apparence normale (/AP /N) affichée pour une annotation : flux unique, ou flux de l'état courant /AS.
 * `undefined` : pas d'apparence du tout ; `null` : état sans apparence (rien n'est affiché).
 */
function normalAppearance(lib: Lib, doc: Doc, annot: PdfLib.PDFDict): { ref: PdfLib.PDFObject; stream: PdfLib.PDFStream } | null | undefined {
  const { PDFName, PDFDict, PDFStream } = lib;
  const ap = annot.lookupMaybe(PDFName.of('AP'), PDFDict);
  const normal = ap?.get(PDFName.of('N'));
  if (!normal) return undefined;
  const value = doc.context.lookup(normal);
  if (value instanceof PDFStream) return { ref: normal, stream: value };
  if (value instanceof PDFDict) {
    // Apparences par état (case à cocher, bouton radio) : celle de l'état courant /AS.
    const state = annot.lookupMaybe(PDFName.of('AS'), PDFName);
    if (!state) throw new Error(PDF_ERRORS.annotation);
    const ref = value.get(state);
    const stream = ref && doc.context.lookup(ref);
    if (!ref || !stream) return null;
    if (stream instanceof PDFStream) return { ref, stream };
  }
  throw new Error(PDF_ERRORS.annotation);
}

/**
 * Aplatit les annotations visibles d'une page (champs de formulaire compris) : leur apparence /AP /N est dessinée
 * dans le contenu de la page, puis l'annotation est retirée. Le filigrane, ajouté ensuite, passe ainsi au-dessus.
 * Les liens restent cliquables, sans apparence ni bordure (le lecteur ne dessine plus rien par-dessus).
 * Une annotation visible sans apparence enregistrée (le lecteur la dessinerait lui-même, par-dessus le filigrane)
 * fait refuser le fichier ; une pièce jointe sans apparence est simplement retirée.
 * Renvoie le nombre de pièces jointes (annotations FileAttachment) retirées.
 */
function flattenAnnotations(lib: Lib, doc: Doc, page: Page, rotation: number): number {
  const { PDFName, PDFDict, PDFRef, PDFNumber } = lib;
  const annots = page.node.lookupMaybe(PDFName.of('Annots'), lib.PDFArray);
  if (!annots) return 0;
  const kept: PdfLib.PDFObject[] = [];
  const ops: PdfLib.PDFOperator[] = [];
  let attachments = 0;
  for (const entry of annots.asArray()) {
    const annot = doc.context.lookup(entry);
    if (!(annot instanceof PDFDict)) continue;
    const subtype = annot.lookupMaybe(PDFName.of('Subtype'), PDFName);
    const isLink = subtype === PDFName.of('Link');
    if (subtype === PDFName.of('FileAttachment')) attachments++;
    // Bulles d'une note : leur contenu n'est pas dessiné sur la page ; la note elle-même est aplatie.
    if (subtype === PDFName.of('Popup')) continue;
    const flags = annot.lookupMaybe(PDFName.of('F'), PDFNumber)?.asNumber() ?? 0;
    if (flags & INVISIBLE_FLAGS) continue;

    const appearance = normalAppearance(lib, doc, annot);
    if (appearance === undefined) {
      if (isLink) kept.push(keepLink(lib, doc, annot, entry));
      else if (subtype !== PDFName.of('FileAttachment')) throw new Error(PDF_ERRORS.annotation);
      continue;
    }
    if (isLink) kept.push(keepLink(lib, doc, annot, entry));
    if (appearance === null) continue;
    if (flags & NO_ROTATE && rotation !== 0) throw new Error(PDF_ERRORS.noRotate);

    const { stream } = appearance;
    const rect = numbers(lib, doc, annot.get(PDFName.of('Rect')));
    const bbox = numbers(lib, doc, stream.dict.get(PDFName.of('BBox')));
    const matrix = numbers(lib, doc, stream.dict.get(PDFName.of('Matrix')));
    if (!rect || rect.length !== 4 || !bbox || bbox.length !== 4) throw new Error(PDF_ERRORS.annotation);
    const cm = appearanceMatrix(rect, bbox, matrix?.length === 6 ? (matrix as Matrix) : undefined);
    if (!cm) continue; // surface nulle : rien d'affiché
    stream.dict.set(PDFName.of('Type'), PDFName.of('XObject'));
    stream.dict.set(PDFName.of('Subtype'), PDFName.of('Form'));
    const ref = appearance.ref instanceof PDFRef ? appearance.ref : doc.context.register(stream);
    const name = page.node.newXObject('Annot', ref);
    const draw = [lib.pushGraphicsState(), lib.concatTransformationMatrix(...cm), lib.drawObject(name), lib.popGraphicsState()];
    // Visibilité conditionnelle (/OC, calque) : gardée autour du dessin, sinon un calque masqué deviendrait visible.
    const oc = annot.get(PDFName.of('OC'));
    if (oc) {
      const key = optionalContentKey(lib, doc, page, oc);
      ops.push(lib.PDFOperator.of(lib.PDFOperatorNames.BeginMarkedContentSequence, [PDFName.of('OC'), key]), ...draw, lib.PDFOperator.of(lib.PDFOperatorNames.EndMarkedContent));
    } else ops.push(...draw);
  }
  if (ops.length > 0) page.pushOperators(...ops);
  if (kept.length > 0) page.node.set(PDFName.of('Annots'), doc.context.obj(kept));
  else page.node.delete(PDFName.of('Annots'));
  return attachments;
}

/** Entrée de /Resources /Properties désignant le groupe ou la règle de contenu optionnel `oc` de l'annotation. */
function optionalContentKey(lib: Lib, doc: Doc, page: Page, oc: PdfLib.PDFObject): PdfLib.PDFName {
  page.node.normalize();
  const resources = page.node.Resources()!;
  let props = resources.lookupMaybe(lib.PDFName.of('Properties'), lib.PDFDict);
  if (!props) {
    props = doc.context.obj({});
    resources.set(lib.PDFName.of('Properties'), props);
  }
  const key = props.uniqueKey('OC');
  props.set(key, oc);
  return key;
}

/**
 * Isole une page avant toute modification : tableau /Contents et dictionnaire /Resources propres (copies
 * superficielles, mêmes flux et mêmes objets d'origine). Deux pages qui partageaient ces objets ne reçoivent ainsi
 * que leurs propres ajouts (mosaïque, apparences aplaties).
 */
function isolatePage(lib: Lib, doc: Doc, page: Page): void {
  const { PDFName, PDFArray, PDFDict } = lib;
  const node = page.node;
  const contents = node.get(PDFName.of('Contents'));
  const resolved = contents && doc.context.lookup(contents);
  if (resolved instanceof PDFArray) node.set(PDFName.of('Contents'), doc.context.obj(resolved.asArray().slice()));
  const inherited = node.getInheritableAttribute(PDFName.of('Resources'));
  const resources = inherited && doc.context.lookupMaybe(inherited, PDFDict);
  const copy = doc.context.obj({});
  for (const [key, value] of resources?.entries() ?? []) {
    const sub = doc.context.lookup(value);
    // Sous-dictionnaires (Font, XObject, ExtGState, Properties…) copiés : les ajouts restent propres à la page.
    copy.set(key, sub instanceof PDFDict ? sub.clone(doc.context) : value);
  }
  node.set(PDFName.of('Resources'), copy);
}

/** Lien gardé cliquable : apparence retirée (déjà dessinée dans la page) et bordure nulle. */
function keepLink(lib: Lib, doc: Doc, annot: PdfLib.PDFDict, entry: PdfLib.PDFObject): PdfLib.PDFObject {
  annot.delete(lib.PDFName.of('AP'));
  annot.delete(lib.PDFName.of('AS'));
  annot.set(lib.PDFName.of('Border'), doc.context.obj([0, 0, 0]));
  annot.delete(lib.PDFName.of('BS'));
  annot.delete(lib.PDFName.of('C'));
  // Pas de mise en évidence au clic (l'inversion par défaut redessinerait le rectangle par-dessus le filigrane).
  annot.set(lib.PDFName.of('H'), lib.PDFName.of('N'));
  return entry;
}

/**
 * Formulaire : avec /NeedAppearances, le lecteur redessine les champs à partir de leurs valeurs, d'une manière
 * qui ne peut pas être reproduite fidèlement (polices, mise en page, valeurs héritées). Un tel PDF qui affiche
 * des champs est refusé plutôt que de produire une copie dont les valeurs visibles différeraient.
 */
function checkForm(lib: Lib, doc: Doc): void {
  const acro = doc.catalog.lookupMaybe(lib.PDFName.of('AcroForm'), lib.PDFDict);
  const need = acro?.lookupMaybe(lib.PDFName.of('NeedAppearances'), lib.PDFBool);
  if (!need?.asBoolean()) return;
  for (const page of doc.getPages()) {
    const annots = page.node.lookupMaybe(lib.PDFName.of('Annots'), lib.PDFArray);
    for (const entry of annots?.asArray() ?? []) {
      const annot = doc.context.lookup(entry);
      if (!(annot instanceof lib.PDFDict) || annot.lookupMaybe(lib.PDFName.of('Subtype'), lib.PDFName) !== lib.PDFName.of('Widget')) continue;
      // Même règle que l'aplatissement : un widget masqué à l'écran n'affiche rien et sera retiré.
      const flags = annot.lookupMaybe(lib.PDFName.of('F'), lib.PDFNumber)?.asNumber() ?? 0;
      if (!(flags & INVISIBLE_FLAGS)) throw new Error(PDF_ERRORS.needAppearances);
    }
  }
}

/**
 * Fichiers joints : leurs flux de données sont remplacés par `null` (flux `/Type /EmbeddedFile`, et flux désignés
 * par `/EF` ou `/RF` d'un `/Filespec`), et `/EF`, `/RF` retirés de ces `/Filespec`. Rien d'autre n'est réécrit :
 * une clé nommée `/AF` ailleurs (forme graphique, glyphe Type 3…) reste intacte. Les associations du catalogue et des
 * pages (`/AF`, `/Names /EmbeddedFiles`, `/Collection`) sont retirées. Renvoie le nombre de flux neutralisés.
 * Lève une erreur si un fichier joint subsiste après coup.
 */
function neutralizeEmbeddedFiles(lib: Lib, doc: Doc): number {
  const { PDFName, PDFDict, PDFArray, PDFStream, PDFRef } = lib;
  const { context } = doc;
  const targets = new Set<string>();
  const refs = new Map<string, PdfLib.PDFRef>();
  const mark = (value: PdfLib.PDFObject | undefined) => {
    if (value instanceof PDFRef) {
      refs.set(value.toString(), value);
      targets.add(value.toString());
    }
  };
  const isFilespec = (d: PdfLib.PDFDict) => d.get(PDFName.of('Type')) === PDFName.of('Filespec');
  const filespecs: PdfLib.PDFDict[] = [];
  const visit = (obj: PdfLib.PDFObject, depth: number) => {
    if (depth > 64) return;
    if (obj instanceof PDFDict) {
      if (isFilespec(obj)) filespecs.push(obj);
      for (const [, v] of obj.entries()) if (!(v instanceof PDFRef)) visit(v, depth + 1);
    } else if (obj instanceof PDFArray) {
      for (const v of obj.asArray()) if (!(v instanceof PDFRef)) visit(v, depth + 1);
    }
  };
  for (const [ref, obj] of context.enumerateIndirectObjects()) {
    if (obj instanceof PDFStream && obj.dict.get(PDFName.of('Type')) === PDFName.of('EmbeddedFile')) mark(ref);
    visit(obj instanceof PDFStream ? obj.dict : obj, 0);
  }
  for (const spec of filespecs) {
    const ef = spec.lookupMaybe(PDFName.of('EF'), PDFDict);
    for (const [, v] of ef?.entries() ?? []) mark(v);
    const rf = spec.lookupMaybe(PDFName.of('RF'), PDFDict);
    for (const [, v] of rf?.entries() ?? []) {
      const arr = context.lookup(v);
      if (arr instanceof PDFArray) arr.asArray().forEach((item, i) => i % 2 === 1 && mark(item));
    }
    spec.delete(PDFName.of('EF'));
    spec.delete(PDFName.of('RF'));
  }
  for (const key of targets) context.assign(refs.get(key)!, lib.PDFNull);

  doc.catalog.lookupMaybe(PDFName.of('Names'), PDFDict)?.delete(PDFName.of('EmbeddedFiles'));
  doc.catalog.delete(PDFName.of('AF'));
  doc.catalog.delete(PDFName.of('Collection'));
  for (const page of doc.getPages()) page.node.delete(PDFName.of('AF'));

  // Vérification : plus aucun flux de fichier joint, plus aucun /Filespec avec /EF.
  for (const [, obj] of context.enumerateIndirectObjects()) {
    if (obj instanceof PDFStream && obj.dict.get(PDFName.of('Type')) === PDFName.of('EmbeddedFile')) throw new Error(PDF_ERRORS.attachment);
    if (obj instanceof PDFDict && isFilespec(obj) && obj.get(PDFName.of('EF'))) throw new Error(PDF_ERRORS.attachment);
  }
  return targets.size;
}

/**
 * Supprime les objets que plus rien ne référence (pièces jointes, apparences et champs retirés) : pdf-lib écrit
 * sinon tous les objets connus, et une pièce jointe retirée du catalogue resterait lisible dans le fichier.
 */
function pruneUnreferenced(lib: Lib, doc: Doc): void {
  const { context } = doc;
  const reached = new Set<string>();
  const stack: PdfLib.PDFObject[] = [];
  const { Root, Info } = context.trailerInfo;
  for (const start of [Root, Info]) if (start) stack.push(start);
  while (stack.length > 0) {
    const obj = stack.pop()!;
    if (obj instanceof lib.PDFRef) {
      const key = obj.toString();
      if (reached.has(key)) continue;
      reached.add(key);
      const target = context.lookup(obj);
      if (target) stack.push(target);
    } else if (obj instanceof lib.PDFDict) {
      for (const [, value] of obj.entries()) stack.push(value);
    } else if (obj instanceof lib.PDFArray) {
      stack.push(...obj.asArray());
    } else if (obj instanceof lib.PDFStream) {
      stack.push(obj.dict);
    }
  }
  for (const [ref] of context.enumerateIndirectObjects()) {
    if (!reached.has(ref.toString())) context.delete(ref);
  }
}

export function unencodableMessage(chars: string[]): string {
  return `Caractère${chars.length > 1 ? 's' : ''} impossible${chars.length > 1 ? 's' : ''} à écrire dans un PDF avec la police standard : ${chars.join(' ')}. Retirez-${chars.length > 1 ? 'les' : 'le'} du texte.`;
}

/**
 * Ajoute le filigrane par-dessus chaque page d'un PDF, sans toucher à son contenu.
 * La mosaïque est calculée dans le repère de la page affichée (rotation /Rotate, CropBox ∩ MediaBox).
 * pdf-lib est chargé à la demande : ce module n'est importé que par le worker et les tests.
 */
export async function watermarkPdf(
  bytes: Uint8Array,
  settings: WatermarkSettings,
): Promise<{ bytes: Uint8Array; pages: number; attachmentsRemoved: number }> {
  const lines = textLines(settings.text);
  if (lines.length === 0) throw new Error(PDF_ERRORS.text);
  const bad = unencodableChars(settings.text);
  if (bad.length > 0) throw new Error(unencodableMessage(bad));

  const lib = await import('@cantoo/pdf-lib');
  const { PDFDocument, StandardFonts } = lib;
  let doc: Awaited<ReturnType<typeof PDFDocument.load>>;
  try {
    doc = await PDFDocument.load(bytes, { updateMetadata: false });
  } catch (error) {
    if (error instanceof Error && (error.name === 'EncryptedPDFError' || /encrypt/i.test(error.message))) throw new Error(PDF_ERRORS.encrypted);
    throw new Error(PDF_ERRORS.unreadable);
  }
  const pages = doc.getPages();
  if (pages.length === 0) throw new Error(PDF_ERRORS.empty);

  // Annotations et champs aplatis d'abord : le filigrane est tracé en dernier, au-dessus de tout.
  // Chaque page reçoit ses propres /Contents et /Resources avant toute modification.
  for (const page of pages) isolatePage(lib, doc, page);
  checkForm(lib, doc);
  let attachmentAnnots = 0;
  for (const page of pages) attachmentAnnots += flattenAnnotations(lib, doc, page, normalizeRotation(page.getRotation().angle));
  doc.catalog.delete(lib.PDFName.of('AcroForm'));

  const font = await doc.embedFont(StandardFonts.HelveticaBold);
  const encoded = lines.map((l) => font.encodeText(l));
  const { r, g, b } = hexToRgb(settings.color);
  // Un seul état graphique (opacité) partagé par toutes les pages.
  const gsRef = doc.context.register(doc.context.obj({ Type: 'ExtGState', ca: settings.opacity, CA: settings.opacity }));

  for (const page of pages) {
    // Zone visible : CropBox limitée à la MediaBox (ISO 32000-1, 14.11.2).
    const box = intersectBoxes(page.getCropBox(), page.getMediaBox()) ?? page.getMediaBox();
    const rotation = normalizeRotation(page.getRotation().angle);
    const display = displaySize(box, rotation);
    const size = fontSizeFor(display.width, display.height, settings.sizePercent);
    const widths = lines.map((l) => font.widthOfTextAtSize(l, size));
    const blockWidth = Math.max(...widths);
    const blockHeight = size * LINE_HEIGHT * lines.length;
    // Vu à l'écran, un texte tourné de θ sur une page /Rotate R doit être dessiné à θ + R dans le repère PDF.
    const pdfAngle = settings.angle + rotation;
    // Clés de ressources propres à la page ; le contenu d'origine est isolé (q … Q) par pdf-lib à la normalisation.
    page.node.normalize();
    const fontKey = page.node.newFontDictionary(font.name, font.ref);
    const gsKey = page.node.newExtGState('GS', gsRef);
    const ops = [lib.pushGraphicsState(), lib.setGraphicsState(gsKey), lib.setFillingRgbColor(r, g, b), lib.beginText(), lib.setFontAndSize(fontKey, size)];
    for (const center of mosaic({ ...display, blockWidth, blockHeight, angle: settings.angle, density: settings.density })) {
      lineOrigins(center, widths, size, settings.angle).forEach((o, k) => {
        const at = displayToPage(o, box, rotation);
        ops.push(lib.rotateAndSkewTextDegreesAndTranslate(pdfAngle, 0, 0, at.x, at.y), lib.showText(encoded[k]!));
      });
    }
    ops.push(lib.endText(), lib.popGraphicsState());
    page.pushOperators(...ops);
  }
  // Pièces jointes : elles resteraient extractibles intactes, sans filigrane.
  const attachmentsRemoved = Math.max(neutralizeEmbeddedFiles(lib, doc), attachmentAnnots);
  pruneUnreferenced(lib, doc);
  return { bytes: await doc.save(), pages: pages.length, attachmentsRemoved };
}
