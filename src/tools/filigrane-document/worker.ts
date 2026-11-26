/// <reference lib="webworker" />
import { serveJobs } from '../../lib/job-host';
import { drawWatermark } from './draw';
import { HEADER_BYTES, IMAGE_MIME, assertWithinBudget, detectKind, tooLargeMessage, outputFormat, readMetadata, type ImageFormat, type ImageMetadata, type WatermarkSettings } from './logic';

export interface Payload {
  file: File;
  settings: WatermarkSettings;
  pixelBudget: number;
}

export type Result =
  | { kind: 'pdf'; blob: Blob; pages: number }
  | { kind: 'image'; blob: Blob; format: ImageFormat; width: number; height: number; metadata: ImageMetadata; fallback: boolean };

export const ERRORS = {
  format: 'Format non pris en charge. Formats acceptés : PDF, JPG, PNG, WebP (HEIC si votre navigateur le lit).',
  heic: 'Ce navigateur ne lit pas le HEIC : convertissez d’abord la photo en JPG avec l’outil « Convertir HEIC » (/heic-en-jpg).',
  image: 'Image illisible ou endommagée.',
} as const;

/**
 * Décode en appliquant l'orientation EXIF (comportement par défaut des navigateurs actuels).
 * Un navigateur qui ne connaît pas l'option `from-image` la refuse : nouvel essai sans option.
 */
function decodeOriented(file: File): Promise<ImageBitmap> {
  return createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => createImageBitmap(file));
}

async function processPdf(bytes: Uint8Array, settings: WatermarkSettings): Promise<Result> {
  // pdf-lib (environ 1 Mo) n'est chargé qu'au premier PDF.
  const { watermarkPdf } = await import('./pdf');
  const out = await watermarkPdf(bytes, settings);
  return { kind: 'pdf', blob: new Blob([out.bytes as Uint8Array<ArrayBuffer>], { type: 'application/pdf' }), pages: out.pages };
}

async function processImage(file: File, bytes: Uint8Array, kind: 'jpeg' | 'png' | 'webp' | 'heif', req: Payload): Promise<Result> {
  // Dimensions lues dans l'en-tête et refus avant décodage : une image géante ne doit pas faire tomber l'onglet.
  assertWithinBudget(bytes.subarray(0, HEADER_BYTES), req.pixelBudget);
  let bitmap: ImageBitmap;
  try {
    // Orientation EXIF appliquée : la photo est enregistrée telle qu'elle s'affiche.
    bitmap = await decodeOriented(file);
  } catch {
    throw new Error(kind === 'heif' ? ERRORS.heic : ERRORS.image);
  }
  try {
    const { width, height } = bitmap;
    // Contrôle de secours si l'en-tête sous-estimait la taille réelle.
    if (width * height > req.pixelBudget) throw new Error(tooLargeMessage(width, height));
    const format = outputFormat(kind) as ImageFormat;
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas indisponible dans ce navigateur.');
    if (format === 'jpeg') {
      // Le JPG ne gère pas la transparence : fond blanc plutôt que noir.
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, width, height);
    }
    ctx.drawImage(bitmap, 0, 0);
    drawWatermark(ctx, width, height, req.settings);
    // Réencodage : les métadonnées (EXIF, GPS, XMP) de l'original ne sont pas recopiées.
    let blob = await canvas.convertToBlob({ type: IMAGE_MIME[format], quality: 0.92 });
    // Safari n'encode pas le WebP et renvoie un PNG à la place : le nom suit le format réel.
    const actual = (Object.entries(IMAGE_MIME).find(([, mime]) => mime === blob.type)?.[0] ?? 'png') as ImageFormat;
    if (blob.type !== IMAGE_MIME[actual]) blob = new Blob([blob], { type: IMAGE_MIME[actual] });
    return { kind: 'image', blob, format: actual, width, height, metadata: readMetadata(bytes), fallback: actual !== format };
  } finally {
    bitmap.close();
  }
}

async function process(req: Payload): Promise<Result> {
  const bytes = new Uint8Array(await req.file.arrayBuffer());
  const kind = detectKind(bytes);
  if (kind === 'pdf') return processPdf(bytes, req.settings);
  if (kind) return processImage(req.file, bytes, kind, req);
  throw new Error(ERRORS.format);
}

serveJobs(process);
