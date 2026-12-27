// Chaîne d'images partagée par les outils : format reconnu par sa signature, dimensions et plafonds de l'appareil
// contrôlés avant décodage, blocs PNG et WebP parcourus par tranches, puis décodage, dessin et encodage sur canvas.
// Fonctions pures testées dans image.test.ts, sauf la dernière section (navigateur ou worker).

/* ------------------------------------------------------------------ */
/* Type d'image                                                        */
/* ------------------------------------------------------------------ */

export type ImageKind = 'jpeg' | 'png' | 'webp' | 'heif';

/** Marques ISO-BMFF des fichiers HEIF/HEIC (y compris les séquences). */
const HEIF_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1']);

function ascii(bytes: Uint8Array, start: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(start, start + length));
}

/**
 * Détecte un fichier HEIF/HEIC par sa signature, sans se fier à l'extension.
 * La boîte `ftyp` commence à l'octet 4 ; la marque principale suit, puis les marques compatibles.
 */
export function isHeif(bytes: Uint8Array): boolean {
  if (bytes.length < 16 || ascii(bytes, 4, 4) !== 'ftyp') return false;
  const boxSize = ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0;
  const end = Math.min(boxSize > 0 ? boxSize : 16, bytes.length);
  if (HEIF_BRANDS.has(ascii(bytes, 8, 4))) return true;
  // Marques compatibles, après la version mineure (octets 12 à 15).
  for (let i = 16; i + 4 <= end; i += 4) if (HEIF_BRANDS.has(ascii(bytes, i, 4))) return true;
  return false;
}

/** Reconnaît une image JPEG, PNG, WebP ou HEIF par sa signature, sans se fier à l'extension. */
export function detectImageKind(bytes: Uint8Array): ImageKind | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (bytes.length >= 8 && ascii(bytes, 0, 8) === '\x89PNG\r\n\x1a\n') return 'png';
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') return 'webp';
  return isHeif(bytes) ? 'heif' : null;
}

/** Formats qu'un navigateur peut encoder (le WebP selon le navigateur, voir `encodeCanvas`). */
export type ImageFormat = 'jpeg' | 'png' | 'webp';

export const IMAGE_MIME: Record<ImageFormat, string> = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

/* ------------------------------------------------------------------ */
/* Plafonds de l'appareil                                              */
/* ------------------------------------------------------------------ */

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
 * image coexistent l'image décodée et le canvas de sortie (4 octets par pixel chacun) ; un aperçu ne doit pas être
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

/** Dimensions réduites proportionnellement pour que le plus grand côté ne dépasse pas `maxSide`. */
export function fitWithin(width: number, height: number, maxSide: number | null): { width: number; height: number } {
  if (!maxSide || (width <= maxSide && height <= maxSide)) return { width, height };
  const scale = maxSide / Math.max(width, height);
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/* ------------------------------------------------------------------ */
/* Dimensions lues dans l'en-tête, avant tout décodage                 */
/* ------------------------------------------------------------------ */

/** Octets à lire en tête de fichier pour trouver les dimensions (la boîte `meta` d'un HEIC est au début). */
export const HEADER_BYTES = 512 * 1024;

/**
 * Largeur et hauteur déclarées dans l'en-tête d'un JPEG (SOF), PNG (IHDR), WebP (VP8, VP8L, VP8X)
 * ou HEIC (propriété `ispe` de l’image principale, via `pitm` et `ipma`).
 * Renvoie null si l'en-tête est illisible : à l'appelant de refuser le fichier ou de contrôler la taille après décodage.
 */
export function imageDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  const kind = detectImageKind(bytes);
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

export interface ImageMetadata {
  exif: boolean;
  xmp: boolean;
  /** Bloc IPTC (JPEG APP13) ou texte libre (PNG tEXt/iTXt/zTXt). */
  other: boolean;
  gps: boolean;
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

/* ------------------------------------------------------------------ */
/* Décodage, dessin et encodage (navigateur ou worker)                 */
/* ------------------------------------------------------------------ */

/**
 * Décode en appliquant l'orientation EXIF (comportement par défaut des navigateurs actuels).
 * Un navigateur qui ne connaît pas l'option `from-image` la refuse : nouvel essai sans option.
 */
export function decodeOriented(file: Blob): Promise<ImageBitmap> {
  return createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => createImageBitmap(file));
}

/** Canvas de sortie aux dimensions données, l'image dessinée dessus (lissage de qualité). */
export function drawOnCanvas(
  bitmap: ImageBitmap,
  width: number,
  height: number,
  format: ImageFormat,
): { canvas: OffscreenCanvas; ctx: OffscreenCanvasRenderingContext2D } {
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
  return { canvas, ctx };
}

/**
 * Encode le canvas ; aucune métadonnée d'origine n'est recopiée. Safari n'encode pas le WebP et renvoie un PNG
 * à la place : le format renvoyé est le format réel du fichier produit.
 */
export async function encodeCanvas(canvas: OffscreenCanvas, format: ImageFormat, quality: number): Promise<{ blob: Blob; format: ImageFormat }> {
  let blob = await canvas.convertToBlob({ type: IMAGE_MIME[format], quality });
  const actual = (Object.entries(IMAGE_MIME).find(([, mime]) => mime === blob.type)?.[0] ?? 'png') as ImageFormat;
  if (blob.type !== IMAGE_MIME[actual]) blob = new Blob([blob], { type: IMAGE_MIME[actual] });
  return { blob, format: actual };
}
