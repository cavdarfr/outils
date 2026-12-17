// Fonctions pures de l'outil (sans DOM ni worker), testées dans logic.test.ts.
import { formatBytes, replaceExtension } from '../../lib/files';
import { fitPixels, fitWithin, type ImageFormat } from '../../lib/image';

export const FORMAT_LABEL: Record<ImageFormat, string> = { jpeg: 'JPG', webp: 'WebP', png: 'PNG' };
const EXTENSION: Record<ImageFormat, string> = { jpeg: 'jpg', webp: 'webp', png: 'png' };

/** `vacances.HEIC` → `vacances-compresse.jpg` ; un nom sans base devient `fichier.<ext>`. */
export function outputName(name: string, format: ImageFormat): string {
  const base = name.replace(/\.[^./\\]+$/, '');
  return base ? `${base}-compresse.${EXTENSION[format]}` : replaceExtension('', EXTENSION[format]);
}

export const SIZES: Array<{ label: string; value: number | null }> = [
  { label: 'Taille originale', value: null },
  { label: '4096 px max', value: 4096 },
  { label: '2048 px max', value: 2048 },
  { label: '1600 px max', value: 1600 },
  { label: '1280 px max', value: 1280 },
  { label: '1080 px max', value: 1080 },
];

/**
 * Poids maximaux proposés, en octets décimaux : 1 Mo = 1 000 000 octets, un peu moins que le mébioctet
 * (1 048 576) que comptent certains sites. Un fichier sous la limite passe ainsi dans les deux cas.
 */
export const WEIGHTS: Array<{ label: string; value: number | null }> = [
  { label: 'Sans limite', value: null },
  { label: '2 Mo max', value: 2_000_000 },
  { label: '1 Mo max', value: 1_000_000 },
  { label: '500 Ko max', value: 500_000 },
  { label: '300 Ko max', value: 300_000 },
  { label: '200 Ko max', value: 200_000 },
];

/** Libellé d'une limite de poids : `500 Ko`, `2 Mo`. */
export function weightLabel(bytes: number): string {
  return bytes >= 1_000_000 ? `${String(bytes / 1_000_000).replace('.', ',')} Mo` : `${bytes / 1000} Ko`;
}

/**
 * Dimensions de départ : taille maximale choisie, puis plafond de pixels de l'appareil (16 Mpx sur iPhone
 * et iPad). Jamais d'agrandissement. `device` est vrai si le plafond de l'appareil a réduit l'image.
 */
export function startSize(
  width: number,
  height: number,
  maxSide: number | null,
  maxPixels: number,
): { width: number; height: number; device: boolean } {
  const chosen = fitWithin(width, height, maxSide);
  const capped = fitPixels(chosen.width, chosen.height, maxPixels);
  return { ...capped, device: capped.width !== chosen.width || capped.height !== chosen.height };
}

/* ------------------------------------------------------------------ */
/* Poids maximal                                                       */
/* ------------------------------------------------------------------ */

export interface Attempt {
  width: number;
  height: number;
  /** Qualité d'encodage (JPG et WebP), ignorée pour le PNG. */
  quality: number;
}

/** Qualité la plus basse essayée pour tenir un poids maximal (JPG et WebP). */
export const QUALITY_FLOOR = 0.5;
/** Plus grand côté en dessous duquel l'outil renonce à réduire l'image pour tenir un poids maximal. */
export const MIN_SIDE = 256;
/** Essais de qualité, par dichotomie, entre la qualité plancher et la qualité demandée. */
const QUALITY_STEPS = 3;

/**
 * Cherche un encodage sous `maxBytes` : la qualité demandée d'abord, puis une qualité plus basse (jusqu'à
 * QUALITY_FLOOR, la plus haute qui tient), puis des dimensions plus petites, essayées chacune à la qualité
 * demandée puis plus basse. Le plus grand côté baisse d'au moins 10 % à chaque tour, jamais sous MIN_SIDE,
 * qui est essayé avant de renoncer : la recherche se termine toujours, sans jamais agrandir.
 * Renvoie null si l'image ne tient pas sous la limite, même à MIN_SIDE de côté et à la qualité plancher.
 */
export async function fitWeight<B extends { size: number }>(
  start: Attempt,
  lossy: boolean,
  maxBytes: number,
  encode: (attempt: Attempt) => Promise<B>,
): Promise<{ blob: B; attempt: Attempt } | null> {
  let attempt = start;
  let blob = await encode(attempt);
  if (blob.size <= maxBytes) return { blob, attempt };
  for (;;) {
    if (lossy && start.quality > QUALITY_FLOOR) {
      const floor = { ...attempt, quality: QUALITY_FLOOR };
      const low = await encode(floor);
      if (low.size <= maxBytes) return refineQuality(floor, low, start.quality, maxBytes, encode);
      blob = low;
    }
    const side = Math.max(attempt.width, attempt.height);
    if (side <= MIN_SIDE) return null;
    // Trop lourd même à la qualité plancher : côté réduit au prorata du poids à perdre, MIN_SIDE au moins.
    const target = Math.max(MIN_SIDE, Math.floor(side * Math.min(0.9, Math.sqrt(maxBytes / blob.size) * 0.95)));
    attempt = { ...fitWithin(attempt.width, attempt.height, target), quality: start.quality };
    blob = await encode(attempt);
    if (blob.size <= maxBytes) return { blob, attempt };
  }
}

/** Qualité la plus haute qui tient, entre `low` (qui tient) et `high` (qui ne tient pas), aux mêmes dimensions. */
async function refineQuality<B extends { size: number }>(
  low: Attempt,
  lowBlob: B,
  high: number,
  maxBytes: number,
  encode: (attempt: Attempt) => Promise<B>,
): Promise<{ blob: B; attempt: Attempt }> {
  let best = { blob: lowBlob, attempt: low };
  let lo = low.quality;
  let hi = high;
  for (let i = 0; i < QUALITY_STEPS; i++) {
    const quality = Math.round(((lo + hi) / 2) * 100) / 100;
    if (quality <= lo || quality >= hi) break;
    const attempt = { ...low, quality };
    const blob = await encode(attempt);
    if (blob.size <= maxBytes) {
      best = { blob, attempt };
      lo = quality;
    } else hi = quality;
  }
  return best;
}

/** Message d'échec du poids maximal, juste aussi pour une image déjà plus petite que MIN_SIDE (jamais agrandie). */
export function weightError(maxBytes: number, format: ImageFormat): string {
  const advice = format === 'jpeg' ? 'Choisissez un poids plus élevé.' : 'Choisissez un poids plus élevé, ou le JPG.';
  return `Impossible de passer sous ${weightLabel(maxBytes)}, même à ${MIN_SIDE} px de côté ou moins : aucun fichier produit. ${advice}`;
}

/* ------------------------------------------------------------------ */
/* Affichage                                                           */
/* ------------------------------------------------------------------ */

/** Écart de poids en pourcentage, signe compris : `−72 %`, `+5 %`, `0 %`. */
export function weightChange(before: number, after: number): string {
  if (before <= 0) return '';
  const pct = Math.round(((after - before) / before) * 100);
  if (pct === 0) return '0 %';
  return `${pct < 0 ? '−' : '+'}${Math.abs(pct)} %`;
}

export interface DetailInput {
  width: number;
  height: number;
  before: number;
  after: number;
  /** Qualité finale (JPG, WebP). */
  quality: number;
  /** Qualité abaissée pour tenir le poids maximal. */
  qualityLowered: boolean;
  /** Taille réduite pour tenir le poids maximal. */
  sizeLowered: boolean;
  /** Image réduite au plafond de l'appareil (16 Mpx sur iPhone et iPad). */
  deviceLimited: boolean;
  maxBytes: number | null;
}

/** Résumé affiché sous le nom du fichier produit. */
export function resultDetail(d: DetailInput): string {
  const parts = [`${d.width} × ${d.height} px`, `${formatBytes(d.before)} → ${formatBytes(d.after)} (${weightChange(d.before, d.after)})`];
  if (d.after > d.before) parts.push('plus lourd que l’original');
  const lowered = [d.qualityLowered && `qualité abaissée à ${Math.round(d.quality * 100)} %`, d.sizeLowered && 'taille réduite'].filter(Boolean);
  if (lowered.length > 0 && d.maxBytes !== null) parts.push(`${lowered.join(' et ')} pour tenir sous ${weightLabel(d.maxBytes)}`);
  if (d.deviceLimited) parts.push('réduite à la taille maximale de cet appareil');
  return parts.join(' · ');
}

/** Poids total du lot, avant et après, pour les images traitées ; null s'il y en a moins de deux. */
export function batchSummary(pairs: Array<{ before: number; after: number }>): string | null {
  if (pairs.length < 2) return null;
  const before = pairs.reduce((n, p) => n + p.before, 0);
  const after = pairs.reduce((n, p) => n + p.after, 0);
  return `Lot de ${pairs.length} images : ${formatBytes(before)} → ${formatBytes(after)} (${weightChange(before, after)})`;
}
