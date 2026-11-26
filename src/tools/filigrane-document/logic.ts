// Fonctions pures de l'outil (sans DOM ni worker), testées dans logic.test.ts.
import { replaceExtension } from '../../lib/files';

/* ------------------------------------------------------------------ */
/* Type de fichier                                                     */
/* ------------------------------------------------------------------ */

export type InputKind = 'pdf' | 'jpeg' | 'png' | 'webp' | 'heif';

/** Marques ISO-BMFF des fichiers HEIF/HEIC (copie de heic-en-jpg, à extraire dans src/lib/ au prochain usage). */
const HEIF_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1']);

function ascii(bytes: Uint8Array, start: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(start, start + length));
}

/** Reconnaît le type d'un fichier par sa signature, sans se fier à l'extension. */
export function detectKind(bytes: Uint8Array): InputKind | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (bytes.length >= 8 && ascii(bytes, 0, 8) === '\x89PNG\r\n\x1a\n') return 'png';
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') return 'webp';
  // La norme tolère des octets avant l'en-tête %PDF- (dans les 1024 premiers).
  if (ascii(bytes, 0, Math.min(bytes.length, 1024)).includes('%PDF-')) return 'pdf';
  if (bytes.length >= 16 && ascii(bytes, 4, 4) === 'ftyp') {
    const boxSize = ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0;
    const end = Math.min(boxSize > 0 ? boxSize : 16, bytes.length);
    if (HEIF_BRANDS.has(ascii(bytes, 8, 4))) return 'heif';
    for (let i = 16; i + 4 <= end; i += 4) if (HEIF_BRANDS.has(ascii(bytes, i, 4))) return 'heif';
  }
  return null;
}

export type ImageFormat = 'jpeg' | 'png' | 'webp';

export const IMAGE_MIME: Record<ImageFormat, string> = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const EXTENSION: Record<ImageFormat | 'pdf', string> = { jpeg: 'jpg', png: 'png', webp: 'webp', pdf: 'pdf' };

/** Format d'enregistrement : celui de l'entrée ; un HEIC (non encodable par un navigateur) devient un JPG. */
export function outputFormat(kind: InputKind): ImageFormat | 'pdf' {
  return kind === 'heif' ? 'jpeg' : kind;
}

/** `contrat.v2.pdf` → `contrat.v2-filigrane.pdf` ; un nom sans base devient `fichier.<ext>`. */
export function outputName(name: string, format: ImageFormat | 'pdf'): string {
  const base = name.replace(/\.[^./\\]+$/, '');
  return base ? `${base}-filigrane.${EXTENSION[format]}` : replaceExtension('', EXTENSION[format]);
}

export interface PixelBudget {
  /** Pixels décodés au plus (image d'origine), contrôlés dans l'en-tête avant tout décodage. */
  decode: number;
  /** Pixels du canvas de sortie au plus ; une image plus grande est réduite à cette surface. */
  output: number;
  /** Côté le plus long accepté avant décodage, en pixels. */
  maxSide: number;
  /** Taille de fichier acceptée au plus, contrôlée avant toute lecture (aperçu et traitement). */
  maxBytes: number;
  /** Surface au plus d'une image décodée par PDF.js pour l'aperçu d'un PDF ; les plus grandes y sont omises. */
  previewImage: number;
}

/** Côté le plus long d'un canvas de sortie (limite courante des navigateurs) ; au-delà, l'image est réduite. */
export const OUTPUT_MAX_SIDE = 16_384;

/**
 * Plafonds de pixels, pour éviter que le navigateur ferme l'onglet faute de mémoire. Pendant le traitement d'une
 * image coexistent l'image décodée et le canvas de sortie (4 octets par pixel chacun) ; l'aperçu n'est jamais
 * préparé en même temps. Sur iPhone et iPad : 25 Mpx décodés (100 Mo, photos 24 Mpx comprises) et canvas limité
 * à 16 Mpx (64 Mo, sous la limite de surface de canvas de Safari iOS, 16 777 216 px), soit environ 164 Mo au plus.
 */
export function pixelBudget(isAppleMobile: boolean): PixelBudget {
  return isAppleMobile
    ? { decode: 25_000_000, output: 16_000_000, maxSide: 16_384, maxBytes: 100 * 1024 * 1024, previewImage: 16_000_000 }
    : { decode: 120_000_000, output: 120_000_000, maxSide: 32_767, maxBytes: 300 * 1024 * 1024, previewImage: 64_000_000 };
}

/** Refuse un fichier plus gros que la limite de l'appareil, avant toute lecture. */
export function assertInputSize(size: number, budget: PixelBudget): void {
  if (size > budget.maxBytes) {
    const mo = Math.round(size / (1024 * 1024));
    throw new Error(`Fichier trop volumineux pour cet appareil (${mo} Mo, ${Math.round(budget.maxBytes / (1024 * 1024))} Mo au plus).`);
  }
}

/**
 * Dimensions réduites proportionnellement pour tenir dans `maxPixels` et dans `maxSide` de côté
 * (inchangées si elles y tiennent déjà).
 */
export function fitPixels(width: number, height: number, maxPixels: number, maxSide = OUTPUT_MAX_SIDE): { width: number; height: number } {
  if (width * height <= maxPixels && Math.max(width, height) <= maxSide) return { width, height };
  const scale = Math.min(Math.sqrt(maxPixels / (width * height)), maxSide / Math.max(width, height));
  return { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)) };
}

/* ------------------------------------------------------------------ */
/* Réglages et texte                                                   */
/* ------------------------------------------------------------------ */

export type Density = 'espace' | 'normal' | 'dense';

export interface WatermarkSettings {
  text: string;
  /** 0 à 1. */
  opacity: number;
  /** Hauteur de la police en pourcentage du plus petit côté de la page. */
  sizePercent: number;
  /** Degrés, sens inverse des aiguilles d'une montre, tel que vu à l'écran. */
  angle: number;
  /** Couleur `#rrggbb`. */
  color: string;
  density: Density;
}

/** Espace laissé entre deux répétitions, en proportion de la taille du bloc de texte. */
export const DENSITY_GAP: Record<Density, { along: number; across: number }> = {
  espace: { along: 1, across: 2 },
  normal: { along: 0.4, across: 1 },
  dense: { along: 0.15, across: 0.4 },
};

export const LINE_HEIGHT = 1.2;
/** Répétitions du texte au plus par page ou image (borne le calcul et la taille du PDF). */
export const MAX_REPEATS = 2500;
export const MAX_TEXT_LENGTH = 200;

/** Lignes non vides du texte, espaces superflus retirés, en forme normalisée (accents composés). */
export function textLines(text: string): string[] {
  return text
    .normalize('NFC')
    // Espaces fines insécables (U+202F, U+2009) : absentes de la police standard des PDF.
    .replace(/[  ]/g, ' ')
    .replace(/\t/g, ' ')
    .split(/\r\n|\r|\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

/** Caractères hors jeu WinAnsi (police standard Helvetica des PDF) en plus du Latin-1 imprimable. */
const WINANSI_EXTRA = new Set('€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ');

/** Caractères que la police standard des PDF ne sait pas écrire (émoji, alphabets non latins…), sans doublon. */
export function unencodableChars(text: string): string[] {
  const bad = new Set<string>();
  for (const ch of textLines(text).join('')) {
    const code = ch.codePointAt(0)!;
    const latin1 = (code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff);
    if (!latin1 && !WINANSI_EXTRA.has(ch)) bad.add(ch);
  }
  return [...bad];
}

/** Date du jour au format JJ/MM/AAAA. */
export function frenchDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${date.getFullYear()}`;
}

/* ------------------------------------------------------------------ */
/* Mosaïque                                                            */
/* ------------------------------------------------------------------ */

export interface Point {
  x: number;
  y: number;
}

export interface MosaicInput {
  /** Surface à couvrir, repère y vers le haut. */
  width: number;
  height: number;
  /** Largeur et hauteur du bloc de texte (toutes lignes). */
  blockWidth: number;
  blockHeight: number;
  angle: number;
  density: Density;
}

/**
 * Centres des répétitions du texte couvrant toute la surface : grille tournée de l'angle du texte,
 * une rangée sur deux décalée d'un demi-pas. Seuls les blocs qui touchent la surface sont gardés.
 */
export function mosaic({ width, height, blockWidth, blockHeight, angle, density }: MosaicInput): Point[] {
  if (width <= 0 || height <= 0 || blockWidth <= 0 || blockHeight <= 0) return [];
  const gap = DENSITY_GAP[density];
  let stepAlong = blockWidth * (1 + gap.along);
  let stepAcross = blockHeight * (1 + gap.across);
  const rad = (angle * Math.PI) / 180;
  const dir = { x: Math.cos(rad), y: Math.sin(rad) };
  const perp = { x: -dir.y, y: dir.x };
  const cx = width / 2;
  const cy = height / 2;
  const radius = Math.hypot(blockWidth, blockHeight) / 2;
  // Bornes de la surface élargie d'un bloc (un bloc qui la touche est gardé).
  const left = -radius;
  const right = width + radius;
  const bottom = -radius;
  const top = height + radius;
  const corners = [
    [left - cx, bottom - cy],
    [right - cx, bottom - cy],
    [left - cx, top - cy],
    [right - cx, top - cy],
  ];
  const across = corners.map(([x, y]) => x! * perp.x + y! * perp.y);
  const bLo = Math.min(...across);
  const bHi = Math.max(...across);

  /** Segment [aLo, aHi] de la rangée `b` à l'intérieur du rectangle, ou null. */
  const segment = (b: number): [number, number] | null => {
    let aLo = -Infinity;
    let aHi = Infinity;
    for (const [base, d, lo, hi] of [
      [cx + b * perp.x, dir.x, left, right],
      [cy + b * perp.y, dir.y, bottom, top],
    ] as const) {
      if (Math.abs(d) < 1e-12) {
        if (base < lo || base > hi) return null;
        continue;
      }
      const t1 = (lo - base) / d;
      const t2 = (hi - base) / d;
      aLo = Math.max(aLo, Math.min(t1, t2));
      aHi = Math.min(aHi, Math.max(t1, t2));
    }
    return aLo <= aHi ? [aLo, aHi] : null;
  };
  /** Visite chaque position de la grille (rangée par rangée) ; `visit` renvoie false pour arrêter. */
  const walk = (sa: number, sb: number, visit: (a: number, b: number) => boolean) => {
    for (let j = Math.ceil(bLo / sb); j <= Math.floor(bHi / sb); j++) {
      const b = j * sb;
      const seg = segment(b);
      if (!seg) continue;
      const shift = Math.abs(j) % 2 === 1 ? 0.5 : 0;
      for (let i = Math.ceil(seg[0] / sa - shift); i <= Math.floor(seg[1] / sa - shift); i++) if (!visit((i + shift) * sa, b)) return;
    }
  };
  /** Nombre exact de positions, calculé par la longueur des segments (sans les énumérer). */
  const count = (sa: number, sb: number) => {
    let n = 0;
    const rows = Math.floor(bHi / sb) - Math.ceil(bLo / sb) + 1;
    if (rows > 4 * MAX_REPEATS) return Infinity;
    for (let j = Math.ceil(bLo / sb); j <= Math.floor(bHi / sb); j++) {
      const seg = segment(j * sb);
      if (!seg) continue;
      const shift = Math.abs(j) % 2 === 1 ? 0.5 : 0;
      n += Math.max(0, Math.floor(seg[1] / sa - shift) - Math.ceil(seg[0] / sa - shift) + 1);
    }
    return n;
  };
  // Plafond : au-delà de MAX_REPEATS positions, le pas grandit dans la même proportion dans les deux directions,
  // jusqu'à ce que le compte exact tienne. La grille est ensuite parcourue entière, sans coupure.
  for (let n = count(stepAlong, stepAcross); n > MAX_REPEATS; n = count(stepAlong, stepAcross)) {
    const factor = Number.isFinite(n) ? Math.max(1.02, Math.sqrt(n / MAX_REPEATS)) : 2;
    stepAlong *= factor;
    stepAcross *= factor;
  }
  const points: Point[] = [];
  walk(stepAlong, stepAcross, (a, b) => {
    points.push({ x: cx + a * dir.x + b * perp.x, y: cy + a * dir.y + b * perp.y });
    return true;
  });
  return points;
}

/** Taille de police en unités de la surface. */
export function fontSizeFor(width: number, height: number, sizePercent: number): number {
  return (Math.min(width, height) * sizePercent) / 100;
}

/**
 * Points de départ (ligne de base, à gauche) de chaque ligne d'un bloc centré sur `center`,
 * repère y vers le haut, texte tourné de `angle`. Sert au PDF, où le texte se place par son origine.
 * `ascent` : hauteur au-dessus de la ligne de base utilisée pour centrer verticalement (≈ 0,7 × taille).
 */
export function lineOrigins(center: Point, lineWidths: number[], fontSize: number, angle: number, ascent = 0.7 * fontSize): Point[] {
  const rad = (angle * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const lineStep = fontSize * LINE_HEIGHT;
  const total = lineStep * (lineWidths.length - 1);
  return lineWidths.map((w, k) => {
    // Repère du bloc (non tourné) : ligne k centrée, la première en haut.
    const lx = -w / 2;
    const ly = total / 2 - k * lineStep - ascent / 2;
    return { x: center.x + lx * cos - ly * sin, y: center.y + lx * sin + ly * cos };
  });
}

/* ------------------------------------------------------------------ */
/* Pages PDF : boîte visible et rotation                               */
/* ------------------------------------------------------------------ */

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Intersection de deux boîtes (zone visible d'une page : CropBox ∩ MediaBox) ; null si elle est vide. */
export function intersectBoxes(a: Box, b: Box): Box | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const top = Math.min(a.y + a.height, b.y + b.height);
  return right > x && top > y ? { x, y, width: right - x, height: top - y } : null;
}

/** Rotation de page ramenée à 0, 90, 180 ou 270 (une valeur hors multiple de 90 est arrondie). */
export function normalizeRotation(angle: number): 0 | 90 | 180 | 270 {
  const r = ((Math.round(angle / 90) * 90) % 360 + 360) % 360;
  return r as 0 | 90 | 180 | 270;
}

/** Dimensions de la page telle qu'affichée (largeur et hauteur échangées si tournée d'un quart de tour). */
export function displaySize(box: Box, rotation: 0 | 90 | 180 | 270): { width: number; height: number } {
  return rotation === 90 || rotation === 270 ? { width: box.height, height: box.width } : { width: box.width, height: box.height };
}

/**
 * Convertit un point du repère affiché (origine en bas à gauche, y vers le haut) en coordonnées PDF de la page.
 * `/Rotate` tourne l'affichage dans le sens des aiguilles d'une montre.
 */
export function displayToPage(p: Point, box: Box, rotation: 0 | 90 | 180 | 270): Point {
  const { width: w, height: h } = box;
  let px: number;
  let py: number;
  switch (rotation) {
    case 0:
      [px, py] = [p.x, p.y];
      break;
    case 90:
      [px, py] = [w - p.y, p.x];
      break;
    case 180:
      [px, py] = [w - p.x, h - p.y];
      break;
    case 270:
      [px, py] = [p.y, h - p.x];
      break;
  }
  return { x: box.x + px, y: box.y + py };
}

/** Couleur `#rrggbb` en composantes 0 à 1. */
export function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  const n = m ? parseInt(m[1]!, 16) : 0;
  return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255 };
}

/* ------------------------------------------------------------------ */
/* Métadonnées d'image (EXIF, XMP, GPS)                                */
/* Écrit pour être extrait dans src/lib/ par l'outil « Supprimer EXIF/GPS ». */
/* ------------------------------------------------------------------ */

export interface ImageMetadata {
  exif: boolean;
  xmp: boolean;
  /** Bloc IPTC (JPEG APP13) ou texte libre (PNG tEXt/iTXt/zTXt). */
  other: boolean;
  gps: boolean;
}

const EXIF_HEADER = 'Exif\0\0';
const XMP_HEADER = 'http://ns.adobe.com/xap/1.0/\0';

export interface JpegSegment {
  marker: number;
  /** Position du marqueur 0xFF. */
  offset: number;
  /** Longueur totale, marqueur compris. */
  length: number;
}

/** Segments d'en-tête d'un JPEG, jusqu'au début des données d'image (SOS). Renvoie null si le fichier n'est pas un JPEG valide. */
export function jpegSegments(bytes: Uint8Array, partial = false): JpegSegment[] | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const segments: JpegSegment[] = [];
  let i = 2;
  while (i + 4 <= bytes.length) {
    if (bytes[i] !== 0xff) return partial ? segments : null;
    const marker = bytes[i + 1]!;
    if (marker === 0xff) {
      i++; // octet de remplissage
      continue;
    }
    if (marker === 0xda || marker === 0xd9) break; // début des données ou fin
    const length = (bytes[i + 2]! << 8) | bytes[i + 3]!;
    // Avec `partial`, un en-tête tronqué (lecture d'une tranche du fichier) garde les segments complets déjà lus.
    if (length < 2) return partial ? segments : null;
    if (i + 2 + length > bytes.length) return partial ? segments : null;
    segments.push({ marker, offset: i, length: length + 2 });
    i += 2 + length;
  }
  return segments;
}

function segmentStartsWith(bytes: Uint8Array, seg: JpegSegment, header: string): boolean {
  return seg.length >= 4 + header.length && ascii(bytes, seg.offset + 4, header.length) === header;
}

/** Vrai si le bloc TIFF (contenu d'un EXIF) déclare un pointeur vers des données GPS (étiquette 0x8825) dans l'IFD0. */
export function tiffHasGps(tiff: Uint8Array): boolean {
  if (tiff.length < 8) return false;
  const order = ascii(tiff, 0, 2);
  if (order !== 'II' && order !== 'MM') return false;
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  const little = order === 'II';
  const ifd = view.getUint32(4, little);
  if (ifd + 2 > tiff.length) return false;
  const count = view.getUint16(ifd, little);
  for (let k = 0; k < count; k++) {
    const entry = ifd + 2 + k * 12;
    if (entry + 12 > tiff.length) return false;
    if (view.getUint16(entry, little) === 0x8825) return true;
  }
  return false;
}

/** Métadonnées présentes dans un JPEG, PNG ou WebP (autres formats : rien de détecté). */
export function readMetadata(bytes: Uint8Array): ImageMetadata {
  const meta: ImageMetadata = { exif: false, xmp: false, other: false, gps: false };
  const kind = detectKind(bytes);
  if (kind === 'jpeg') {
    for (const seg of jpegSegments(bytes, true) ?? []) {
      if (seg.marker === 0xe1 && segmentStartsWith(bytes, seg, EXIF_HEADER)) {
        meta.exif = true;
        const start = seg.offset + 4 + EXIF_HEADER.length;
        if (tiffHasGps(bytes.subarray(start, seg.offset + seg.length))) meta.gps = true;
      } else if (seg.marker === 0xe1 && segmentStartsWith(bytes, seg, XMP_HEADER)) {
        meta.xmp = true;
      } else if (seg.marker === 0xed || seg.marker === 0xfe) {
        meta.other = true; // IPTC (APP13) ou commentaire
      }
    }
  } else if (kind === 'png') {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 8; i + 8 <= bytes.length; ) {
      const length = view.getUint32(i);
      const type = ascii(bytes, i + 4, 4);
      const data = bytes.subarray(i + 8, Math.min(i + 8 + length, bytes.length));
      if (type === 'eXIf') {
        meta.exif = true;
        if (tiffHasGps(data)) meta.gps = true;
      } else if (type === 'iTXt' && ascii(data, 0, 17) === 'XML:com.adobe.xmp') meta.xmp = true;
      else if (type === 'tEXt' || type === 'iTXt' || type === 'zTXt') meta.other = true;
      if (type === 'IEND') break;
      i += 12 + length;
    }
  } else if (kind === 'webp') {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 12; i + 8 <= bytes.length; ) {
      const type = ascii(bytes, i, 4);
      const length = view.getUint32(i + 4, true);
      const data = bytes.subarray(i + 8, Math.min(i + 8 + length, bytes.length));
      if (type === 'EXIF') {
        meta.exif = true;
        // Certains encodeurs gardent l'en-tête « Exif\0\0 » devant le bloc TIFF.
        const tiff = ascii(data, 0, 6) === EXIF_HEADER ? data.subarray(6) : data;
        if (tiffHasGps(tiff)) meta.gps = true;
      } else if (type === 'XMP ') meta.xmp = true;
      i += 8 + length + (length % 2);
    }
  }
  return meta;
}

/**
 * Retire d'un JPEG les blocs EXIF, XMP, IPTC et commentaires, sans réencoder l'image.
 * Les autres segments (JFIF, profil de couleur ICC, tables) sont gardés. Attention : l'orientation EXIF
 * disparaît avec l'EXIF ; une photo tournée par son étiquette s'affichera alors sans rotation.
 * Renvoie null si le fichier n'est pas un JPEG lisible.
 */
export function stripJpegMetadata(bytes: Uint8Array): Uint8Array | null {
  const segments = jpegSegments(bytes);
  if (!segments) return null;
  const drop = segments.filter(
    (s) =>
      (s.marker === 0xe1 && (segmentStartsWith(bytes, s, EXIF_HEADER) || segmentStartsWith(bytes, s, XMP_HEADER) || segmentStartsWith(bytes, s, 'http://ns.adobe.com/xmp/extension/\0'))) ||
      s.marker === 0xed ||
      s.marker === 0xfe,
  );
  if (drop.length === 0) return bytes;
  const parts: Uint8Array[] = [];
  let cursor = 0;
  for (const s of drop) {
    parts.push(bytes.subarray(cursor, s.offset));
    cursor = s.offset + s.length;
  }
  parts.push(bytes.subarray(cursor));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/**
 * Phrase affichée après traitement d'une image. Le réenregistrement ne recopie aucune métadonnée d'origine ;
 * le détail porte sur ce qui a été détecté dans la partie analysée (en-tête d'un JPEG, blocs d'un PNG ou WebP).
 * `analyzed` faux : métadonnées non lues (HEIC).
 */
export function metadataSummary(meta: ImageMetadata, analyzed = true): string {
  const base = 'métadonnées d’origine non recopiées';
  if (!analyzed) return `${base} · non analysées`;
  if (meta.gps) return `${base} · position GPS détectée`;
  const found = [meta.exif && 'EXIF', meta.xmp && 'XMP', meta.other && 'autres'].filter(Boolean);
  if (found.length > 0) return `${base} · ${found.join(', ')} détectés`;
  return `${base} · rien détecté dans la partie analysée`;
}

/* ------------------------------------------------------------------ */
/* Annotations PDF : placement de l'apparence                          */
/* ------------------------------------------------------------------ */

export type Matrix = [number, number, number, number, number, number];

function applyMatrix([a, b, c, d, e, f]: Matrix, x: number, y: number): Point {
  return { x: a * x + c * y + e, y: b * x + d * y + f };
}

/**
 * Matrice `cm` qui place l'apparence (/AP /N) d'une annotation dans son rectangle, comme un lecteur PDF
 * (norme ISO 32000, 12.5.5) : la BBox transformée par /Matrix est ramenée sur /Rect. Le flux d'apparence
 * applique lui-même sa /Matrix lors de `Do`. Renvoie null si la BBox ou le rectangle est vide.
 */
export function appearanceMatrix(rect: number[], bbox: number[], matrix: Matrix = [1, 0, 0, 1, 0, 0]): Matrix | null {
  const [rx1, ry1, rx2, ry2] = rect as [number, number, number, number];
  const [bx1, by1, bx2, by2] = bbox as [number, number, number, number];
  const corners = [
    applyMatrix(matrix, bx1, by1),
    applyMatrix(matrix, bx2, by1),
    applyMatrix(matrix, bx1, by2),
    applyMatrix(matrix, bx2, by2),
  ];
  const minX = Math.min(...corners.map((p) => p.x));
  const maxX = Math.max(...corners.map((p) => p.x));
  const minY = Math.min(...corners.map((p) => p.y));
  const maxY = Math.max(...corners.map((p) => p.y));
  const left = Math.min(rx1, rx2);
  const bottom = Math.min(ry1, ry2);
  const width = Math.abs(rx2 - rx1);
  const height = Math.abs(ry2 - ry1);
  if (maxX - minX <= 0 || maxY - minY <= 0 || width <= 0 || height <= 0) return null;
  const sx = width / (maxX - minX);
  const sy = height / (maxY - minY);
  return [sx, 0, 0, sy, left - minX * sx, bottom - minY * sy];
}

/* ------------------------------------------------------------------ */
/* Dimensions d'image lues dans l'en-tête, avant tout décodage          */
/* ------------------------------------------------------------------ */

/** Octets à lire en tête de fichier pour trouver les dimensions (la boîte `meta` d'un HEIC est au début). */
export const HEADER_BYTES = 512 * 1024;

/**
 * Largeur et hauteur déclarées dans l'en-tête d'un JPEG (SOF), PNG (IHDR), WebP (VP8, VP8L, VP8X)
 * ou HEIC (propriété `ispe` de l’image principale, via `pitm` et `ipma`).
 * Renvoie null si l'en-tête est illisible : l'appelant refuse alors le fichier par prudence.
 */
export function imageDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  const kind = detectKind(bytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const valid = (width: number, height: number) => (width > 0 && height > 0 ? { width, height } : null);
  if (kind === 'jpeg') {
    // Parcours propre aux dimensions : on s'arrête au SOF, même si un segment suivant dépasse la tranche lue.
    let i = 2;
    while (i + 4 <= bytes.length && bytes[i] === 0xff) {
      const m = bytes[i + 1]!;
      if (m === 0xff) {
        i++;
        continue;
      }
      if (m === 0xda || m === 0xd9) return null;
      // SOF0 à SOF15, sauf DHT (C4), JPG (C8) et DAC (CC).
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        return i + 9 <= bytes.length ? valid(view.getUint16(i + 7), view.getUint16(i + 5)) : null;
      }
      const length = view.getUint16(i + 2);
      if (length < 2) return null;
      i += 2 + length;
    }
    return null;
  }
  if (kind === 'png') {
    if (bytes.length < 24 || ascii(bytes, 12, 4) !== 'IHDR') return null;
    return valid(view.getUint32(16), view.getUint32(20));
  }
  if (kind === 'webp') {
    if (bytes.length < 30) return null;
    const chunk = ascii(bytes, 12, 4);
    if (chunk === 'VP8 ') {
      if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
      return valid(view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff);
    }
    if (chunk === 'VP8L') {
      if (bytes[20] !== 0x2f) return null;
      const bits = view.getUint32(21, true);
      return valid((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
    if (chunk === 'VP8X') {
      const u24 = (o: number) => bytes[o]! | (bytes[o + 1]! << 8) | (bytes[o + 2]! << 16);
      return valid(u24(24) + 1, u24(27) + 1);
    }
    return null;
  }
  if (kind === 'heif') return heifDimensions(bytes);
  return null;
}

interface IsoBox {
  type: string;
  /** Début du contenu (après l'en-tête de boîte). */
  start: number;
  end: number;
}

/** Boîtes ISO-BMFF contenues entre `start` et `end` ; s'arrête à la première boîte qui dépasse la tranche lue. */
function isoBoxes(bytes: Uint8Array, start: number, end: number): IsoBox[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const boxes: IsoBox[] = [];
  let i = start;
  while (i + 8 <= end) {
    let size = view.getUint32(i);
    const type = ascii(bytes, i + 4, 4);
    let header = 8;
    if (size === 1) {
      if (i + 16 > end) break;
      size = Number(view.getBigUint64(i + 8));
      header = 16;
    } else if (size === 0) size = end - i;
    if (size < header || i + size > end) break;
    boxes.push({ type, start: i + header, end: i + size });
    i += size;
  }
  return boxes;
}

/**
 * Dimensions de l'image principale d'un HEIF : élément désigné par `pitm`, propriété `ispe` qui lui est associée
 * par `ipma` dans `iprp`/`ipco`. La structure des boîtes est parcourue (aucune recherche d'octets).
 */
function heifDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const meta = isoBoxes(bytes, 0, bytes.length).find((b) => b.type === 'meta');
  if (!meta) return null;
  // `meta` est une FullBox : version et drapeaux (4 octets) avant les boîtes filles.
  const children = isoBoxes(bytes, meta.start + 4, meta.end);
  const pitm = children.find((b) => b.type === 'pitm');
  const iprp = children.find((b) => b.type === 'iprp');
  if (!pitm || !iprp || pitm.end - pitm.start < 6) return null;
  const primary = bytes[pitm.start] === 0 ? view.getUint16(pitm.start + 4) : view.getUint32(pitm.start + 4);
  const iprpChildren = isoBoxes(bytes, iprp.start, iprp.end);
  const ipco = iprpChildren.find((b) => b.type === 'ipco');
  if (!ipco) return null;
  const properties = isoBoxes(bytes, ipco.start, ipco.end);
  for (const ipma of iprpChildren.filter((b) => b.type === 'ipma')) {
    const version = bytes[ipma.start]!;
    const wideIndex = (bytes[ipma.start + 3]! & 1) === 1;
    let i = ipma.start + 4;
    if (i + 4 > ipma.end) return null;
    const count = view.getUint32(i);
    i += 4;
    for (let e = 0; e < count; e++) {
      if (i + (version < 1 ? 3 : 5) > ipma.end) return null;
      const item = version < 1 ? view.getUint16(i) : view.getUint32(i);
      i += version < 1 ? 2 : 4;
      const n = bytes[i]!;
      i += 1;
      for (let a = 0; a < n; a++) {
        if (i + (wideIndex ? 2 : 1) > ipma.end) return null;
        const index = wideIndex ? view.getUint16(i) & 0x7fff : bytes[i]! & 0x7f;
        i += wideIndex ? 2 : 1;
        if (item !== primary || index === 0) continue;
        const prop = properties[index - 1];
        // `ispe` : FullBox (4 octets), largeur (4), hauteur (4).
        if (prop?.type === 'ispe' && prop.end - prop.start >= 12) {
          const width = view.getUint32(prop.start + 4);
          const height = view.getUint32(prop.start + 8);
          return width > 0 && height > 0 ? { width, height } : null;
        }
      }
    }
  }
  return null;
}

/**
 * Image animée (PNG avec `acTL` avant les données, WebP avec l'indicateur d'animation ou un bloc `ANIM`) :
 * le canvas n'en garderait que la première image.
 */
export function isAnimated(bytes: Uint8Array): boolean {
  const kind = detectKind(bytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (kind === 'png') {
    for (let i = 8; i + 8 <= bytes.length; ) {
      const type = ascii(bytes, i + 4, 4);
      if (type === 'acTL') return true;
      if (type === 'IDAT' || type === 'IEND') return false;
      i += 12 + view.getUint32(i);
    }
    return false;
  }
  if (kind === 'webp') {
    if (bytes.length >= 21 && ascii(bytes, 12, 4) === 'VP8X' && (bytes[20]! & 0x02) !== 0) return true;
    for (let i = 12; i + 8 <= bytes.length; ) {
      const type = ascii(bytes, i, 4);
      if (type === 'ANIM' || type === 'ANMF') return true;
      const length = view.getUint32(i + 4, true);
      i += 8 + length + (length % 2);
    }
  }
  return false;
}

export const ANIMATED = 'Image animée non prise en charge : le filigrane ne garderait que la première image.';

/** Message de refus d'une image trop grande pour la mémoire de l'appareil. */
export function tooLargeMessage(width: number, height: number): string {
  const mp = Math.round((width * height) / 1_000_000);
  return `Image trop grande pour cet appareil (${mp} mégapixels). Utilisez un ordinateur pour cette image.`;
}

export const UNKNOWN_DIMENSIONS = 'Dimensions de l’image illisibles : fichier endommagé ou variante non prise en charge.';

/** Vérifie, avant décodage, que l'image tient dans le budget de pixels. Lève une erreur lisible sinon. */
export function assertWithinBudget(header: Uint8Array, budget: PixelBudget): { width: number; height: number } {
  const size = imageDimensions(header);
  if (!size) throw new Error(UNKNOWN_DIMENSIONS);
  if (size.width * size.height > budget.decode || Math.max(size.width, size.height) > budget.maxSide) {
    throw new Error(tooLargeMessage(size.width, size.height));
  }
  return size;
}

/* ------------------------------------------------------------------ */
/* Parcours des blocs PNG et WebP par tranches                         */
/* ------------------------------------------------------------------ */

/** Lecture d'une tranche [start, end[ du fichier (File.slice dans le navigateur, sous-tableau dans les tests). */
export type ByteReader = (start: number, end: number) => Promise<Uint8Array>;

export interface ChunkScan {
  metadata: ImageMetadata;
  animated: boolean;
  /** Canal alpha ou transparence déclarée (PNG type 4 ou 6, bloc tRNS ; WebP ALPH, VP8X ou VP8L avec alpha). */
  transparent: boolean;
}

/** Taille lue au plus pour un bloc de métadonnées (EXIF) ; au-delà, seul le début est analysé. */
const MAX_META_READ = 1024 * 1024;
const MAX_CHUNKS = 200_000;

export const SCAN_LIMIT = 'Structure de l’image trop complexe pour être vérifiée (animation, métadonnées) : fichier refusé par prudence.';

/**
 * Parcourt les blocs d'un PNG ou d'un WebP en ne lisant que leurs en-têtes, plus le contenu des blocs de
 * métadonnées (EXIF borné à 1 Mio, début d'iTXt). Les données d'image (IDAT, VP8…) ne sont jamais lues :
 * la mémoire utilisée ne dépend pas de la taille du fichier. Même parcours pour l'aperçu et le traitement.
 */
export async function scanImageChunks(kind: 'png' | 'webp', size: number, read: ByteReader): Promise<ChunkScan> {
  const metadata: ImageMetadata = { exif: false, xmp: false, other: false, gps: false };
  let animated = false;
  let transparent = false;
  const u32be = (b: Uint8Array, o: number) => ((b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0;
  const u32le = (b: Uint8Array, o: number) => (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0;
  let count = 0;
  if (kind === 'png') {
    let seenData = false;
    for (let offset = 8; offset + 8 <= size; ) {
      // Limite atteinte avant la fin : impossible de conclure (animation, métadonnées), refus commun aperçu/traitement.
      if (++count > MAX_CHUNKS) throw new Error(SCAN_LIMIT);
      const head = await read(offset, offset + 8);
      if (head.length < 8) break;
      const length = u32be(head, 0);
      const type = ascii(head, 4, 4);
      const data = offset + 8;
      if (type === 'IHDR') {
        const ihdr = await read(data, data + 13);
        if (ihdr[9] === 4 || ihdr[9] === 6) transparent = true;
      } else if (type === 'tRNS') transparent = true;
      else if (type === 'acTL' && !seenData) animated = true;
      else if (type === 'IDAT') seenData = true;
      else if (type === 'eXIf') {
        metadata.exif = true;
        if (tiffHasGps(await read(data, data + Math.min(length, MAX_META_READ)))) metadata.gps = true;
      } else if (type === 'iTXt') {
        if (ascii(await read(data, data + 17), 0, 17) === 'XML:com.adobe.xmp') metadata.xmp = true;
        else metadata.other = true;
      } else if (type === 'tEXt' || type === 'zTXt') metadata.other = true;
      else if (type === 'IEND') break;
      offset = data + length + 4;
    }
  } else {
    for (let offset = 12; offset + 8 <= size; ) {
      if (++count > MAX_CHUNKS) throw new Error(SCAN_LIMIT);
      const head = await read(offset, offset + 8);
      if (head.length < 8) break;
      const type = ascii(head, 0, 4);
      const length = u32le(head, 4);
      const data = offset + 8;
      if (type === 'VP8X') {
        const flags = (await read(data, data + 1))[0] ?? 0;
        if (flags & 0x02) animated = true;
        if (flags & 0x10) transparent = true;
      } else if (type === 'ANIM' || type === 'ANMF') animated = true;
      else if (type === 'ALPH') transparent = true;
      else if (type === 'VP8L') {
        const h = await read(data, data + 5);
        if (h[0] === 0x2f && h.length >= 5 && ((u32le(h, 1) >>> 28) & 1) === 1) transparent = true;
      } else if (type === 'EXIF') {
        metadata.exif = true;
        const block = await read(data, data + Math.min(length, MAX_META_READ));
        const tiff = ascii(block, 0, 6) === 'Exif\0\0' ? block.subarray(6) : block;
        if (tiffHasGps(tiff)) metadata.gps = true;
      } else if (type === 'XMP ') metadata.xmp = true;
      offset = data + length + (length % 2);
    }
  }
  return { metadata, animated, transparent };
}
