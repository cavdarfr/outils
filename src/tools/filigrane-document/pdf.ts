import type * as PdfLib from '@cantoo/pdf-lib';
import {
  LINE_HEIGHT,
  appearanceMatrix,
  displaySize,
  displayToPage,
  fontSizeFor,
  hexToRgb,
  lineOrigins,
  mosaic,
  normalizeRotation,
  textLines,
  unencodableChars,
  type WatermarkSettings,
} from './logic';

export const PDF_ERRORS = {
  encrypted: 'PDF protégé par mot de passe ou chiffré : retirez la protection (en l’enregistrant à nouveau sans mot de passe) puis réessayez.',
  unreadable: 'PDF illisible ou endommagé.',
  empty: 'Ce PDF ne contient aucune page.',
  text: 'Texte du filigrane vide.',
  annotation:
    'Ce PDF contient des annotations ou des champs de formulaire sans apparence enregistrée : impossible de les placer sous le filigrane. Enregistrez-le d’abord en PDF depuis votre lecteur (Imprimer, puis « Enregistrer en PDF ») et réessayez.',
} as const;

type Lib = typeof PdfLib;
type Doc = PdfLib.PDFDocument;
type Page = PdfLib.PDFPage;

/** Annotation qui n'affiche rien sur la page (indicateurs Hidden ou NoView). */
const INVISIBLE_FLAGS = 2 | 32;

function numbers(lib: Lib, doc: Doc, value: PdfLib.PDFObject | undefined): number[] | null {
  const arr = value && doc.context.lookup(value);
  if (!(arr instanceof lib.PDFArray)) return null;
  const out = arr.asArray().map((v) => doc.context.lookup(v));
  return out.every((v) => v instanceof lib.PDFNumber) ? out.map((v) => (v as PdfLib.PDFNumber).asNumber()) : null;
}

/**
 * Aplatit les annotations visibles d'une page (champs de formulaire compris) : leur apparence /AP /N est dessinée
 * dans le contenu de la page, puis l'annotation est retirée. Le filigrane, ajouté ensuite, passe ainsi au-dessus.
 * Les liens sont gardés tels quels. Une annotation visible sans apparence enregistrée (le lecteur la dessinerait
 * lui-même, par-dessus le filigrane) fait refuser le fichier.
 */
function flattenAnnotations(lib: Lib, doc: Doc, page: Page): void {
  const { PDFName, PDFDict, PDFStream, PDFRef, PDFNumber } = lib;
  const annots = page.node.lookupMaybe(PDFName.of('Annots'), lib.PDFArray);
  if (!annots) return;
  const kept: PdfLib.PDFObject[] = [];
  const ops: PdfLib.PDFOperator[] = [];
  for (const entry of annots.asArray()) {
    const annot = doc.context.lookup(entry);
    if (!(annot instanceof PDFDict)) continue;
    const subtype = annot.lookupMaybe(PDFName.of('Subtype'), PDFName);
    if (subtype === PDFName.of('Link')) {
      kept.push(entry);
      continue;
    }
    // Bulles d'une note : leur contenu n'est pas dessiné sur la page ; la note elle-même est aplatie.
    if (subtype === PDFName.of('Popup')) continue;
    const flags = annot.lookupMaybe(PDFName.of('F'), PDFNumber)?.asNumber() ?? 0;
    if (flags & INVISIBLE_FLAGS) continue;

    const ap = annot.lookupMaybe(PDFName.of('AP'), PDFDict);
    const normal = ap?.get(PDFName.of('N'));
    let streamRef: PdfLib.PDFObject | undefined = normal;
    let stream = normal && doc.context.lookup(normal);
    if (stream instanceof PDFDict && !(stream instanceof PDFStream)) {
      // Apparences par état (case à cocher, bouton radio) : celle de l'état courant /AS.
      const state = annot.lookupMaybe(PDFName.of('AS'), PDFName);
      if (!state) throw new Error(PDF_ERRORS.annotation);
      streamRef = stream.get(state);
      stream = streamRef && doc.context.lookup(streamRef);
      if (!stream) continue; // état sans apparence (case décochée) : rien n'est affiché
    }
    if (!(stream instanceof PDFStream)) throw new Error(PDF_ERRORS.annotation);

    const rect = numbers(lib, doc, annot.get(PDFName.of('Rect')));
    const bbox = numbers(lib, doc, stream.dict.get(PDFName.of('BBox')));
    const matrix = numbers(lib, doc, stream.dict.get(PDFName.of('Matrix')));
    if (!rect || rect.length !== 4 || !bbox || bbox.length !== 4) throw new Error(PDF_ERRORS.annotation);
    const cm = appearanceMatrix(rect, bbox, matrix?.length === 6 ? (matrix as [number, number, number, number, number, number]) : undefined);
    if (!cm) continue; // surface nulle : rien d'affiché
    stream.dict.set(PDFName.of('Type'), PDFName.of('XObject'));
    stream.dict.set(PDFName.of('Subtype'), PDFName.of('Form'));
    const ref = streamRef instanceof PDFRef ? streamRef : doc.context.register(stream);
    const name = page.node.newXObject('Annot', ref);
    ops.push(lib.pushGraphicsState(), lib.concatTransformationMatrix(...cm), lib.drawObject(name), lib.popGraphicsState());
  }
  if (ops.length > 0) page.pushOperators(...ops);
  if (kept.length > 0) page.node.set(PDFName.of('Annots'), doc.context.obj(kept));
  else page.node.delete(PDFName.of('Annots'));
}

/**
 * Formulaire : si le PDF demande au lecteur de régénérer l'affichage des champs (/NeedAppearances), les apparences
 * sont d'abord recalculées. Le dictionnaire /AcroForm est retiré après aplatissement : plus aucun champ remplissable.
 */
function prepareForm(lib: Lib, doc: Doc): void {
  const acro = doc.catalog.lookupMaybe(lib.PDFName.of('AcroForm'), lib.PDFDict);
  if (!acro) return;
  const need = acro.lookupMaybe(lib.PDFName.of('NeedAppearances'), lib.PDFBool);
  if (need?.asBoolean()) {
    try {
      doc.getForm().updateFieldAppearances();
    } catch {
      throw new Error(PDF_ERRORS.annotation);
    }
  }
}

export function unencodableMessage(chars: string[]): string {
  return `Caractère${chars.length > 1 ? 's' : ''} impossible${chars.length > 1 ? 's' : ''} à écrire dans un PDF avec la police standard : ${chars.join(' ')}. Retirez-${chars.length > 1 ? 'les' : 'le'} du texte.`;
}

/**
 * Ajoute le filigrane par-dessus chaque page d'un PDF, sans toucher à son contenu.
 * La mosaïque est calculée dans le repère de la page affichée (rotation /Rotate et CropBox pris en compte).
 * pdf-lib est chargé à la demande : ce module n'est importé que par le worker et les tests.
 */
export async function watermarkPdf(bytes: Uint8Array, settings: WatermarkSettings): Promise<{ bytes: Uint8Array; pages: number }> {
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
  prepareForm(lib, doc);
  for (const page of pages) flattenAnnotations(lib, doc, page);
  doc.catalog.delete(lib.PDFName.of('AcroForm'));

  const font = await doc.embedFont(StandardFonts.HelveticaBold);
  const encoded = lines.map((l) => font.encodeText(l));
  const { r, g, b } = hexToRgb(settings.color);
  // Un seul état graphique (opacité) partagé par toutes les pages.
  const gsRef = doc.context.register(doc.context.obj({ Type: 'ExtGState', ca: settings.opacity, CA: settings.opacity }));

  for (const page of pages) {
    const box = page.getCropBox();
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
  return { bytes: await doc.save(), pages: pages.length };
}
