import { HEADER_BYTES, assertWithinBudget, detectKind, type InputKind } from './logic';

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

function decodeOriented(file: File): Promise<ImageBitmap> {
  // Orientation EXIF appliquée ; sans prise en charge de l'option `from-image`, nouvel essai sans option.
  return createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => createImageBitmap(file));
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

async function imageBase(file: File, kind: Exclude<InputKind, 'pdf'>, header: Uint8Array, budget: number): Promise<HTMLCanvasElement> {
  // Même contrôle que le traitement, avant tout décodage : une image géante ne doit pas faire tomber l'onglet.
  assertWithinBudget(header, budget);
  let bitmap: ImageBitmap;
  try {
    bitmap = await decodeOriented(file);
  } catch {
    throw new Error(kind === 'heif' ? PREVIEW_ERRORS.heic : PREVIEW_ERRORS.unreadable);
  }
  try {
    const { canvas, ctx } = scaledCanvas(bitmap.width, bitmap.height);
    // Fond identique à la sortie : blanc pour un JPG (HEIC compris), damier là où la sortie reste transparente.
    if (kind === 'png' || kind === 'webp') checkerboard(ctx, canvas.width, canvas.height);
    else {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally {
    bitmap.close();
  }
}

async function pdfBase(file: File): Promise<HTMLCanvasElement> {
  // PDF.js (version « legacy », compatible avec les navigateurs moins récents) n'est chargé que pour un PDF.
  const [pdfjs, { default: workerUrl }] = await Promise.all([
    import('pdfjs-dist/legacy/build/pdf.mjs'),
    import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'),
  ]);
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
  const task = pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()), enableXfa: false });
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
    return canvas;
  } finally {
    void task.destroy();
  }
}

/** Rendu sans filigrane du premier fichier (image ou première page d'un PDF), réduit pour l'aperçu. */
export async function previewBase(file: File, budget: number): Promise<HTMLCanvasElement> {
  const head = new Uint8Array(await file.slice(0, HEADER_BYTES).arrayBuffer());
  const kind = detectKind(head);
  if (kind === 'pdf') return pdfBase(file);
  if (kind) return imageBase(file, kind, head, budget);
  throw new Error(PREVIEW_ERRORS.format);
}
