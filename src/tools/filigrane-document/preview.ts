import { ANIMATED, HEADER_BYTES, assertInputSize, assertWithinBudget, detectKind, scanImageChunks, tooLargeMessage, type InputKind, type PixelBudget } from './logic';

/** Plus grand côté de l'aperçu, en pixels. */
const PREVIEW_SIDE = 900;

export const PREVIEW_ERRORS = {
  heic: 'Ce navigateur ne lit pas le HEIC. Convertissez d’abord la photo en JPG.',
  format: 'Format non pris en charge : PDF, JPG, PNG ou WebP.',
  unreadable: 'Aperçu impossible : fichier illisible, endommagé ou protégé par mot de passe.',
} as const;

function scaledCanvas(width: number, height: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D; scale: number } {
  const scale = Math.min(1, PREVIEW_SIDE / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error(PREVIEW_ERRORS.unreadable);
  return { canvas, ctx, scale };
}

/**
 * Décodage réduit pour l'aperçu, orientation EXIF appliquée. Seule la largeur est imposée (proportions gardées
 * quelle que soit l'orientation) : elle vaut la taille du petit côté ramené à PREVIEW_SIDE pour le grand côté.
 * Sans prise en charge de ces options (anciens Safari), nouvel essai sans réduction puis sans option.
 */
function decodeForPreview(file: File, width: number, height: number): Promise<ImageBitmap> {
  const long = Math.max(width, height);
  const resize = long > PREVIEW_SIDE ? { resizeWidth: Math.max(1, Math.round((PREVIEW_SIDE * Math.min(width, height)) / long)), resizeQuality: 'medium' as const } : {};
  return createImageBitmap(file, { imageOrientation: 'from-image', ...resize })
    .catch(() => createImageBitmap(file, { imageOrientation: 'from-image' }))
    .catch(() => createImageBitmap(file));
}

function hasTransparentPixel(ctx: CanvasRenderingContext2D, width: number, height: number): boolean {
  const data = ctx.getImageData(0, 0, width, height).data;
  for (let i = 3; i < data.length; i += 4) if (data[i]! < 255) return true;
  return false;
}

/** Damier sous une image PNG ou WebP : la transparence est conservée dans le fichier produit. */
function checkerboard(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  const cell = 12;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#d6d6d6';
  for (let y = 0; y < height; y += cell) {
    for (let x = (y / cell) % 2 === 0 ? 0 : cell; x < width; x += cell * 2) ctx.fillRect(x, y, cell, cell);
  }
}

function checkAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException('Aperçu annulé', 'AbortError');
}

async function imageBase(
  file: File,
  kind: Exclude<InputKind, 'pdf'>,
  header: Uint8Array,
  budget: PixelBudget,
  signal: AbortSignal,
): Promise<{ canvas: HTMLCanvasElement; transparent: boolean }> {
  // Même contrôle que le traitement, avant tout décodage : une image géante ne doit pas faire tomber l'onglet.
  const size = assertWithinBudget(header, budget);
  let alphaPossible = false;
  if (kind === 'png' || kind === 'webp') {
    // Même parcours par tranches que le traitement ; l'annulation est vérifiée avant chaque lecture.
    const scan = await scanImageChunks(kind, file.size, async (start, end) => {
      checkAborted(signal);
      return new Uint8Array(await file.slice(start, end).arrayBuffer());
    });
    if (scan.animated) throw new Error(ANIMATED);
    alphaPossible = scan.transparent;
  }
  checkAborted(signal);
  let bitmap: ImageBitmap;
  try {
    bitmap = await decodeForPreview(file, size.width, size.height);
  } catch {
    throw new Error(kind === 'heif' ? PREVIEW_ERRORS.heic : PREVIEW_ERRORS.unreadable);
  }
  try {
    checkAborted(signal);
    // Contrôle des dimensions réelles (le repli sans réduction décode en pleine taille).
    if (bitmap.width * bitmap.height > budget.decode || Math.max(bitmap.width, bitmap.height) > budget.maxSide) {
      throw new Error(tooLargeMessage(bitmap.width, bitmap.height));
    }
    const { canvas, ctx } = scaledCanvas(bitmap.width, bitmap.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    // Transparence réelle : au moins un pixel décodé de l'aperçu avec un alpha inférieur à 255.
    const transparent = alphaPossible && hasTransparentPixel(ctx, canvas.width, canvas.height);
    // Fond identique à la sortie : blanc pour un JPG ou une image opaque, damier sous les zones transparentes.
    const background = document.createElement('canvas');
    background.width = canvas.width;
    background.height = canvas.height;
    const bg = background.getContext('2d')!;
    if (transparent) checkerboard(bg, canvas.width, canvas.height);
    else {
      bg.fillStyle = '#ffffff';
      bg.fillRect(0, 0, canvas.width, canvas.height);
    }
    ctx.globalCompositeOperation = 'destination-over';
    ctx.drawImage(background, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
    return { canvas, transparent };
  } finally {
    bitmap.close();
  }
}

async function pdfBase(file: File, budget: PixelBudget, signal: AbortSignal): Promise<{ canvas: HTMLCanvasElement; hiddenImages: boolean }> {
  // PDF.js (version « legacy », compatible avec les navigateurs moins récents) n'est chargé que pour un PDF.
  const [pdfjs, { default: workerUrl }] = await Promise.all([
    import('pdfjs-dist/legacy/build/pdf.mjs'),
    import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'),
  ]);
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
  checkAborted(signal);
  const data = new Uint8Array(await file.arrayBuffer());
  // Annulation pendant la lecture du fichier : PDF.js n'est pas lancé.
  checkAborted(signal);
  // Images trop grandes pour l'aperçu repérées avant le rendu (PDF.js les omet sans le signaler).
  const hiddenImages = await firstPageHasImageOver(data, budget.previewImage);
  checkAborted(signal);
  // Images au-delà de la limite non décodées (16 Mpx sur iPhone et iPad, 64 Mpx ailleurs), canvas internes bornés.
  const task = pdfjs.getDocument({ data, enableXfa: false, maxImageSize: budget.previewImage, canvasMaxAreaInBytes: budget.previewImage * 4 });
  // Annulation réelle : le chargement et le rendu de PDF.js (et son worker) sont arrêtés.
  const stop = () => void task.destroy();
  signal.addEventListener('abort', stop, { once: true });
  try {
    const doc = await task.promise.catch(() => {
      throw new Error(PREVIEW_ERRORS.unreadable);
    });
    const page = await doc.getPage(1);
    // La rotation de la page est appliquée : l'aperçu montre la page telle qu'affichée.
    const base = page.getViewport({ scale: 1 });
    const { canvas, ctx, scale } = scaledCanvas(base.width, base.height);
    const viewport = page.getViewport({ scale });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    // Annotations et champs dessinés sur la page, comme dans le PDF produit où ils sont aplatis.
    await page.render({ canvas, canvasContext: ctx, viewport, annotationMode: pdfjs.AnnotationMode.ENABLE }).promise;
    return { canvas, hiddenImages };
  } finally {
    signal.removeEventListener('abort', stop);
    void task.destroy();
  }
}

/**
 * Vrai si la première page dessine une image (`/XObject /Image`, y compris dans des formes imbriquées) plus grande
 * que `limit` pixels. Lecture par pdf-lib, sans décoder les images ; en cas d'échec, rien n'est signalé.
 */
async function firstPageHasImageOver(data: Uint8Array, limit: number): Promise<boolean> {
  try {
    const { PDFDocument, PDFName, PDFDict, PDFNumber, PDFRawStream } = await import('@cantoo/pdf-lib');
    const doc = await PDFDocument.load(data, { ignoreEncryption: true, updateMetadata: false });
    const seen = new Set<unknown>();
    const visit = (resources: import('@cantoo/pdf-lib').PDFDict | undefined, depth: number): boolean => {
      const xobjects = resources?.lookupMaybe(PDFName.of('XObject'), PDFDict);
      for (const [, ref] of xobjects?.entries() ?? []) {
        const obj = doc.context.lookup(ref);
        if (!(obj instanceof PDFRawStream) || seen.has(obj)) continue;
        seen.add(obj);
        const subtype = obj.dict.get(PDFName.of('Subtype'));
        if (subtype === PDFName.of('Image')) {
          const w = obj.dict.lookupMaybe(PDFName.of('Width'), PDFNumber)?.asNumber() ?? 0;
          const h = obj.dict.lookupMaybe(PDFName.of('Height'), PDFNumber)?.asNumber() ?? 0;
          if (w * h > limit) return true;
        } else if (subtype === PDFName.of('Form') && depth < 8) {
          if (visit(obj.dict.lookupMaybe(PDFName.of('Resources'), PDFDict), depth + 1)) return true;
        }
      }
      return false;
    };
    return visit(doc.getPage(0).node.Resources(), 0);
  } catch {
    return false;
  }
}

export interface PreviewBase {
  canvas: HTMLCanvasElement;
  /** Vrai si des images de la page, trop grandes pour l'aperçu, n'y sont pas montrées. */
  hiddenImages?: boolean;
  kind: InputKind;
  /** Vrai si l'image a réellement de la transparence (alpha, tRNS) : l'aperçu est posé sur un damier. */
  transparent: boolean;
}

/** Rendu sans filigrane du premier fichier (image ou première page d'un PDF), réduit pour l'aperçu. */
export async function previewBase(file: File, budget: PixelBudget, signal: AbortSignal): Promise<PreviewBase> {
  // Même limite de taille que le traitement, avant toute lecture.
  assertInputSize(file.size, budget);
  const head = new Uint8Array(await file.slice(0, HEADER_BYTES).arrayBuffer());
  checkAborted(signal);
  const kind = detectKind(head);
  if (kind === 'pdf') return { ...(await pdfBase(file, budget, signal)), kind, transparent: false };
  if (kind) return { ...(await imageBase(file, kind, head, budget, signal)), kind };
  throw new Error(PREVIEW_ERRORS.format);
}
