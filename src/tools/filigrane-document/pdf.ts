import type * as PdfLib from '@cantoo/pdf-lib';
import * as pdfLib from '@cantoo/pdf-lib';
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
  tooComplex: 'PDF trop complexe pour être traité dans le navigateur.',
  attachment: 'Ce PDF contient des pièces jointes ; retirez-les avant d’ajouter un filigrane.',
  xfa: 'Ce PDF contient un formulaire XFA ; imprimez-le en PDF avant d’ajouter un filigrane.',
  openPopup:
    'Ce PDF contient une note ouverte dont le texte ne peut pas être placé sous le filigrane ; fermez-la, ou imprimez le PDF en PDF, avant d’ajouter un filigrane.',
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
function flattenAnnotations(lib: Lib, doc: Doc, page: Page, rotation: number, budget: OpsBudget): void {
  const { PDFName, PDFDict, PDFRef, PDFNumber } = lib;
  const annots = page.node.lookupMaybe(PDFName.of('Annots'), lib.PDFArray);
  if (!annots) return;
  const kept: PdfLib.PDFObject[] = [];
  const ops: PdfLib.PDFOperator[] = [];
  for (const entry of annots.asArray()) {
    const annot = doc.context.lookup(entry);
    if (!(annot instanceof PDFDict)) continue;
    const subtype = annot.lookupMaybe(PDFName.of('Subtype'), PDFName);
    const isLink = subtype === PDFName.of('Link');
    // Bulles d'une note : fermées, leur contenu n'est pas dessiné sur la page et la note elle-même est aplatie.
    // Ouvertes sur une note affichée, le lecteur affiche leur texte, qui ne peut pas être aplati : refus.
    if (subtype === PDFName.of('Popup')) {
      const open = annot.lookupMaybe(PDFName.of('Open'), lib.PDFBool)?.asBoolean() ?? false;
      const parent = annot.lookupMaybe(PDFName.of('Parent'), PDFDict);
      const parentFlags = parent?.lookupMaybe(PDFName.of('F'), PDFNumber)?.asNumber() ?? 0;
      const parentShown = parent && !(parentFlags & INVISIBLE_FLAGS) && !layerOff(lib, doc, parent.get(PDFName.of('OC')));
      if (open && parentShown) throw new Error(PDF_ERRORS.openPopup);
      continue;
    }
    const flags = annot.lookupMaybe(PDFName.of('F'), PDFNumber)?.asNumber() ?? 0;
    if (flags & INVISIBLE_FLAGS) continue;

    // Contrôle de rotation avant tout traitement, liens compris.
    if (flags & NO_ROTATE && rotation !== 0) throw new Error(PDF_ERRORS.noRotate);
    const appearance = normalAppearance(lib, doc, annot);
    if (appearance === undefined) {
      // Lien sans apparence : laissé intact, sa bordure éventuelle reste dessinée par le lecteur (un simple cadre).
      if (isLink) kept.push(entry);
      else throw new Error(PDF_ERRORS.annotation);
      continue;
    }
    if (isLink) {
      // Apparence enregistrée : elle remplace la bordure, et elle est dessinée ci-dessous.
      clearLinkBorder(lib, doc, annot);
      kept.push(keepLink(lib, annot, entry));
    }
    if (appearance === null) continue;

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
    ops.push(...withOptionalContent(lib, doc, page, annot, draw));
  }
  if (ops.length > 0) pushOps(page, ops, budget);
  if (kept.length > 0) page.node.set(PDFName.of('Annots'), doc.context.obj(kept));
  else page.node.delete(PDFName.of('Annots'));
}

/**
 * Calque désactivé dans la configuration par défaut (`/OCProperties /D`) : groupe `/OCG` listé dans `/OFF`, ou
 * `/BaseState /OFF` sans figurer dans `/ON`. Les règles composées (`/OCMD`) sont considérées comme affichées.
 */
function layerOff(lib: Lib, doc: Doc, oc: PdfLib.PDFObject | undefined): boolean {
  const { PDFName, PDFDict, PDFArray } = lib;
  if (!oc) return false;
  const group = doc.context.lookup(oc);
  if (!(group instanceof PDFDict) || group.get(PDFName.of('Type')) !== PDFName.of('OCG')) return false;
  const config = doc.catalog.lookupMaybe(PDFName.of('OCProperties'), PDFDict)?.lookupMaybe(PDFName.of('D'), PDFDict);
  if (!config) return false;
  const listed = (key: string) => (config.lookupMaybe(PDFName.of(key), PDFArray)?.asArray() ?? []).some((v) => doc.context.lookup(v) === group);
  if (listed('OFF')) return true;
  return config.get(PDFName.of('BaseState')) === PDFName.of('OFF') && !listed('ON');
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

/** Visibilité conditionnelle (/OC, calque) gardée autour d'un dessin, sinon un calque masqué deviendrait visible. */
function withOptionalContent(lib: Lib, doc: Doc, page: Page, annot: PdfLib.PDFDict, draw: PdfLib.PDFOperator[]): PdfLib.PDFOperator[] {
  const oc = annot.get(lib.PDFName.of('OC'));
  if (!oc) return draw;
  const key = optionalContentKey(lib, doc, page, oc);
  return [lib.PDFOperator.of(lib.PDFOperatorNames.BeginMarkedContentSequence, [lib.PDFName.of('OC'), key]), ...draw, lib.PDFOperator.of(lib.PDFOperatorNames.EndMarkedContent)];
}

/** Bordure d'un lien dont l'apparence est aplatie retirée : sinon, sans /AP, le lecteur la redessinerait. */
function clearLinkBorder(lib: Lib, doc: Doc, annot: PdfLib.PDFDict): void {
  annot.set(lib.PDFName.of('Border'), doc.context.obj([0, 0, 0]));
  annot.delete(lib.PDFName.of('BS'));
  annot.delete(lib.PDFName.of('C'));
}

/** Lien gardé cliquable : apparence retirée (déjà dessinée dans la page). */
function keepLink(lib: Lib, annot: PdfLib.PDFDict, entry: PdfLib.PDFObject): PdfLib.PDFObject {
  annot.delete(lib.PDFName.of('AP'));
  annot.delete(lib.PDFName.of('AS'));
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

/** Objets et entrées examinés au plus par la détection des pièces jointes (coût borné). */
const MAX_DETECTION_VISITS = 5_000_000;

/**
 * Détection large des pièces jointes, sans rien modifier : `/Names /EmbeddedFiles`, annotation `FileAttachment`,
 * `/AF` dans le catalogue ou une page, ou tout dictionnaire dont `/EF` ou `/RF` désigne un dictionnaire ayant au
 * moins une entrée non nulle qui, résolue, est un flux ou un dictionnaire (ou, pour `/RF`, un tableau contenant un
 * flux). Un faux positif (ressource nommée `/EF` de même forme) fait seulement refuser le PDF.
 */
function hasAttachments(lib: Lib, doc: Doc, budget = MAX_DETECTION_VISITS): boolean {
  const { PDFName, PDFDict, PDFArray, PDFStream, PDFRef } = lib;
  const { context } = doc;
  let visits = 0;
  /** Budget partagé ; dépassé, la détection conclut à la présence d'une pièce jointe (refus). */
  const spend = (n = 1) => {
    visits += n;
    if (visits > budget) throw OVER;
  };
  /** Suit toute la chaîne de références ; un cycle conclut aussi à la présence d'une pièce jointe. */
  const resolve = (v: PdfLib.PDFObject | undefined): PdfLib.PDFObject | undefined => {
    const seen = new Set<string>();
    while (v instanceof PDFRef) {
      spend();
      const key = v.toString();
      if (seen.has(key)) throw OVER;
      seen.add(key);
      v = context.lookup(v);
    }
    return v;
  };
  const scannedArrays = new Set<PdfLib.PDFArray>();
  const fileEntries = (d: PdfLib.PDFDict, key: 'EF' | 'RF') => {
    const value = resolve(d.get(PDFName.of(key)));
    if (!(value instanceof PDFDict)) return false;
    for (const [, v] of value.entries()) {
      spend();
      const target = resolve(v);
      if (target instanceof PDFStream || target instanceof PDFDict) return true;
      // Tableau de /RF : examiné une seule fois même s'il est partagé, chaque élément décompté.
      if (key === 'RF' && target instanceof PDFArray && !scannedArrays.has(target)) {
        scannedArrays.add(target);
        for (const item of target.asArray()) {
          spend();
          if (resolve(item) instanceof PDFStream) return true;
        }
      }
    }
    return false;
  };
  try {
    if (resolve(doc.catalog.get(PDFName.of('Names'))) instanceof PDFDict) {
      const names = resolve(doc.catalog.get(PDFName.of('Names'))) as PdfLib.PDFDict;
      if (names.get(PDFName.of('EmbeddedFiles'))) return true;
    }
    if (doc.catalog.get(PDFName.of('AF'))) return true;
    for (const page of doc.getPages()) {
      if (page.node.get(PDFName.of('AF'))) return true;
      const annots = resolve(page.node.get(PDFName.of('Annots')));
      for (const entry of annots instanceof PDFArray ? annots.asArray() : []) {
        const annot = resolve(entry);
        if (annot instanceof PDFDict && resolve(annot.get(PDFName.of('Subtype'))) === PDFName.of('FileAttachment')) return true;
      }
    }
    for (const [, obj] of context.enumerateIndirectObjects()) {
      // Dictionnaires directs imbriqués dans l'objet, sans suivre les références (chaque objet indirect est vu ici).
      const stack: PdfLib.PDFObject[] = [obj];
      while (stack.length > 0) {
        spend();
        const o = stack.pop()!;
        if (o instanceof PDFStream) stack.push(o.dict);
        else if (o instanceof PDFDict) {
          if (fileEntries(o, 'EF') || fileEntries(o, 'RF')) return true;
          for (const [, v] of o.entries()) if (!(v instanceof PDFRef)) stack.push(v);
        } else if (o instanceof PDFArray) {
          spend(o.size());
          for (const v of o.asArray()) if (!(v instanceof PDFRef)) stack.push(v);
        }
      }
    }
    return false;
  } catch (error) {
    if (error === OVER) return true;
    throw error;
  }
}

const OVER = Symbol('budget de détection dépassé');

/** Détection des pièces jointes sur un document déjà chargé (exportée pour les tests, budget réglable). */
export function attachmentScan(doc: Doc, budget = MAX_DETECTION_VISITS): boolean {
  return hasAttachments(pdfLib, doc, budget);
}

/** Opérateurs au plus ajoutés à tout le document (aplatissement et mosaïque, toutes pages confondues). */
const MAX_OPS_DOCUMENT = 1_000_000;
const OPS_BATCH = 10_000;

/** Compteur unique pour tout le document, décompté avant chaque ajout. */
interface OpsBudget {
  left: number;
}

/** Ajoute des opérateurs par lots : un très grand tableau passé en arguments dépasserait la pile. */
function pushOps(page: Page, ops: PdfLib.PDFOperator[], budget: OpsBudget): void {
  budget.left -= ops.length;
  if (budget.left < 0) throw new Error(PDF_ERRORS.tooComplex);
  for (let i = 0; i < ops.length; i += OPS_BATCH) page.pushOperators(...ops.slice(i, i + OPS_BATCH));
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
): Promise<{ bytes: Uint8Array; pages: number }> {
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

  // Pièces jointes : elles resteraient extractibles sans filigrane. Refus plutôt que réécriture du document.
  if (hasAttachments(lib, doc)) throw new Error(PDF_ERRORS.attachment);
  // Formulaire XFA : son affichage est calculé par le lecteur, il ne peut pas être aplati.
  if (doc.catalog.lookupMaybe(lib.PDFName.of('AcroForm'), lib.PDFDict)?.get(lib.PDFName.of('XFA'))) throw new Error(PDF_ERRORS.xfa);

  // Annotations et champs aplatis d'abord : le filigrane est tracé en dernier, au-dessus de tout.
  // Chaque page reçoit ses propres /Contents et /Resources avant toute modification.
  for (const page of pages) isolatePage(lib, doc, page);
  checkForm(lib, doc);
  const opsBudget: OpsBudget = { left: MAX_OPS_DOCUMENT };
  for (const page of pages) flattenAnnotations(lib, doc, page, normalizeRotation(page.getRotation().angle), opsBudget);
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
    pushOps(page, ops, opsBudget);
  }
  return { bytes: await doc.save(), pages: pages.length };
}
