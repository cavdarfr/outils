/// <reference lib="webworker" />
import { serveJobs } from '../../lib/job-host';
import { drawWatermark } from './draw';
import {
  ANIMATED,
  HEADER_BYTES,
  IMAGE_MIME,
  assertInputSize,
  assertWithinBudget,
  detectKind,
  fitPixels,
  outputFormat,
  readMetadata,
  scanImageChunks,
  tooLargeMessage,
  type ImageFormat,
  type ImageMetadata,
  type PixelBudget,
  type WatermarkSettings,
} from './logic';

export interface Payload {
  file: File;
  settings: WatermarkSettings;
  pixelBudget: PixelBudget;
}

export type Result =
  | { kind: 'pdf'; blob: Blob; pages: number }
  | {
      kind: 'image';
      blob: Blob;
      format: ImageFormat;
      width: number;
      height: number;
      /** Vrai si l'image a été réduite pour tenir dans la surface de canvas autorisée. */
      reduced: boolean;
      metadata: ImageMetadata;
      /** Faux pour un HEIC : métadonnées non lues (mais non conservées, l'image étant réencodée). */
      analyzed: boolean;
      fallback: boolean;
    };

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

async function processPdf(file: File, settings: WatermarkSettings): Promise<Result> {
  // pdf-lib (environ 1 Mo) n'est chargé qu'au premier PDF.
  const { watermarkPdf } = await import('./pdf');
  const out = await watermarkPdf(new Uint8Array(await file.arrayBuffer()), settings);
  return {
    kind: 'pdf',
    blob: new Blob([out.bytes as Uint8Array<ArrayBuffer>], { type: 'application/pdf' }),
    pages: out.pages,
  };
}

async function processImage(file: File, header: Uint8Array, kind: 'jpeg' | 'png' | 'webp' | 'heif', req: Payload): Promise<Result> {
  // Dimensions lues dans l'en-tête et refus avant décodage : une image géante ne doit pas faire tomber l'onglet.
  assertWithinBudget(header, req.pixelBudget);
  // Métadonnées : l'EXIF d'un JPEG est en tête ; celles d'un PNG ou WebP peuvent être en fin de fichier.
  // Leurs blocs sont parcourus par tranches, sans lire les données d'image (même parcours que l'aperçu).
  let metadata: ImageMetadata;
  if (kind === 'jpeg' || kind === 'heif') metadata = readMetadata(header);
  else {
    const scan = await scanImageChunks(kind, file.size, async (start, end) => new Uint8Array(await file.slice(start, end).arrayBuffer()));
    if (scan.animated) throw new Error(ANIMATED);
    metadata = scan.metadata;
  }

  let bitmap: ImageBitmap;
  try {
    // Orientation EXIF appliquée : la photo est enregistrée telle qu'elle s'affiche.
    bitmap = await decodeOriented(file);
  } catch {
    throw new Error(kind === 'heif' ? ERRORS.heic : ERRORS.image);
  }
  try {
    // Contrôle de secours si l'en-tête sous-estimait la taille réelle.
    if (bitmap.width * bitmap.height > req.pixelBudget.decode || Math.max(bitmap.width, bitmap.height) > req.pixelBudget.maxSide) {
      throw new Error(tooLargeMessage(bitmap.width, bitmap.height));
    }
    // Canvas de sortie borné (limite de surface de Safari iOS) : l'image est réduite si besoin.
    const { width, height } = fitPixels(bitmap.width, bitmap.height, req.pixelBudget.output);
    const format = outputFormat(kind) as ImageFormat;
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas indisponible dans ce navigateur.');
    if (format === 'jpeg') {
      // Le JPG ne gère pas la transparence : fond blanc plutôt que noir.
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, width, height);
    }
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, width, height);
    const reduced = width !== bitmap.width || height !== bitmap.height;
    bitmap.close();
    drawWatermark(ctx, width, height, req.settings);
    // Réencodage : les métadonnées (EXIF, GPS, XMP) de l'original ne sont pas recopiées.
    let blob = await canvas.convertToBlob({ type: IMAGE_MIME[format], quality: 0.92 });
    // Safari n'encode pas le WebP et renvoie un PNG à la place : le nom suit le format réel.
    const actual = (Object.entries(IMAGE_MIME).find(([, mime]) => mime === blob.type)?.[0] ?? 'png') as ImageFormat;
    if (blob.type !== IMAGE_MIME[actual]) blob = new Blob([blob], { type: IMAGE_MIME[actual] });
    return { kind: 'image', blob, format: actual, width, height, reduced, metadata, analyzed: kind !== 'heif', fallback: actual !== format };
  } finally {
    bitmap.close();
  }
}

/** Traitement d'un fichier (exporté pour les tests). */
export async function watermarkFile(req: Payload): Promise<Result> {
  // Taille contrôlée avant toute lecture, comme dans l'aperçu.
  assertInputSize(req.file.size, req.pixelBudget);
  // Seule la tranche d'en-tête est lue pour reconnaître le fichier et contrôler ses dimensions.
  const header = new Uint8Array(await req.file.slice(0, HEADER_BYTES).arrayBuffer());
  const kind = detectKind(header);
  if (kind === 'pdf') return processPdf(req.file, req.settings);
  if (kind) return processImage(req.file, header, kind, req);
  throw new Error(ERRORS.format);
}

serveJobs(watermarkFile);
