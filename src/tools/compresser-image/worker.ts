/// <reference lib="webworker" />
import {
  HEADER_BYTES,
  assertInputSize,
  assertWithinBudget,
  decodeOriented,
  detectImageKind,
  drawOnCanvas,
  encodeCanvas,
  scanImageChunks,
  tooLargeMessage,
  type ImageFormat,
  type PixelBudget,
} from '../../lib/image';
import { serveJobs } from '../../lib/job-host';
import { MIN_SIDE, fitWeight, startSize, weightLabel, type Attempt } from './logic';

export interface Payload {
  file: File;
  format: ImageFormat;
  quality: number;
  maxSide: number | null;
  /** Poids maximal du fichier produit, en octets (null : sans limite). */
  maxBytes: number | null;
  pixelBudget: PixelBudget;
}

export interface Result {
  blob: Blob;
  width: number;
  height: number;
  /** Qualité finale (JPG, WebP). */
  quality: number;
  /** Qualité abaissée pour tenir le poids maximal. */
  qualityLowered: boolean;
  /** Taille réduite pour tenir le poids maximal. */
  sizeLowered: boolean;
  /** Image réduite au plafond de l'appareil (16 Mpx sur iPhone et iPad). */
  deviceLimited: boolean;
}

export const ERRORS = {
  format: 'Format non pris en charge. Formats acceptés : JPG, PNG, WebP (HEIC si votre navigateur le lit).',
  heic: 'Ce navigateur ne lit pas le HEIC : convertissez d’abord la photo en JPG avec l’outil « Convertir HEIC » (/heic-en-jpg).',
  image: 'Image illisible ou endommagée.',
  animated: 'Image animée non prise en charge : la compression ne garderait que la première image.',
  webp: 'Ce navigateur ne sait pas enregistrer en WebP : choisissez JPG ou PNG.',
} as const;

export function weightError(maxBytes: number, format: ImageFormat): string {
  const advice = format === 'jpeg' ? 'Choisissez un poids plus élevé.' : 'Choisissez un poids plus élevé, ou le JPG.';
  return `Impossible de passer sous ${weightLabel(maxBytes)}, même réduite à ${MIN_SIDE} px de côté : aucun fichier produit. ${advice}`;
}

/** Traitement d'une image (exporté pour les tests). */
export async function compress(req: Payload): Promise<Result> {
  // Taille contrôlée avant toute lecture ; seule la tranche d'en-tête est lue pour reconnaître le fichier.
  assertInputSize(req.file.size, req.pixelBudget);
  const header = new Uint8Array(await req.file.slice(0, HEADER_BYTES).arrayBuffer());
  const kind = detectImageKind(header);
  if (!kind) throw new Error(ERRORS.format);
  // Dimensions lues dans l'en-tête et refus avant décodage : une image géante ne doit pas faire tomber l'onglet.
  assertWithinBudget(header, req.pixelBudget);
  if (kind === 'png' || kind === 'webp') {
    // Blocs parcourus par tranches, sans lire les données d'image : une animation peut être déclarée loin.
    const scan = await scanImageChunks(kind, req.file.size, async (start, end) => new Uint8Array(await req.file.slice(start, end).arrayBuffer()));
    if (scan.animated) throw new Error(ERRORS.animated);
  }

  let bitmap: ImageBitmap;
  try {
    // Orientation EXIF appliquée : l'image est enregistrée telle qu'elle s'affiche.
    bitmap = await decodeOriented(req.file);
  } catch {
    throw new Error(kind === 'heif' ? ERRORS.heic : ERRORS.image);
  }
  let canvas: OffscreenCanvas | null = null;
  try {
    // Contrôle de secours si l'en-tête sous-estimait la taille réelle.
    if (bitmap.width * bitmap.height > req.pixelBudget.decode || Math.max(bitmap.width, bitmap.height) > req.pixelBudget.maxSide) {
      throw new Error(tooLargeMessage(bitmap.width, bitmap.height));
    }
    const start = startSize(bitmap.width, bitmap.height, req.maxSide, req.pixelBudget.output);
    const encode = async (a: Attempt): Promise<Blob> => {
      // Un seul canvas à la fois : l'ancien est vidé avant d'en dessiner un plus petit (mémoire des iPhone).
      if (!canvas || canvas.width !== a.width || canvas.height !== a.height) {
        if (canvas) canvas.width = canvas.height = 0;
        canvas = drawOnCanvas(bitmap, a.width, a.height, req.format).canvas;
      }
      // Réencodage : aucune métadonnée de l'original (EXIF, GPS, XMP) n'est recopiée.
      const out = await encodeCanvas(canvas, req.format, a.quality);
      // Safari rend un PNG quand on lui demande du WebP : refus plutôt qu'un fichier plus lourd sous un autre format.
      if (out.format !== req.format) throw new Error(ERRORS.webp);
      return out.blob;
    };
    const first: Attempt = { width: start.width, height: start.height, quality: req.quality };
    const found = req.maxBytes === null ? { blob: await encode(first), attempt: first } : await fitWeight(first, req.format !== 'png', req.maxBytes, encode);
    if (!found) throw new Error(weightError(req.maxBytes!, req.format));
    const { blob, attempt } = found;
    return {
      blob,
      width: attempt.width,
      height: attempt.height,
      quality: attempt.quality,
      qualityLowered: req.format !== 'png' && attempt.quality < req.quality,
      sizeLowered: attempt.width < start.width || attempt.height < start.height,
      deviceLimited: start.device,
    };
  } finally {
    bitmap.close();
    const used = canvas as OffscreenCanvas | null;
    if (used) used.width = used.height = 0;
  }
}

serveJobs(compress);
