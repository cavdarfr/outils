import { describe, expect, it } from 'vitest';
import {
  assertInputSize,
  HEADER_BYTES,
  SCAN_LIMIT,
  MAX_REPEATS,
  OUTPUT_MAX_SIDE,
  scanImageChunks,
  UNKNOWN_DIMENSIONS,
  fitPixels,
  intersectBoxes,
  isAnimated,
  pixelBudget,
  appearanceMatrix,
  assertWithinBudget,
  imageDimensions,
  detectKind,
  displaySize,
  displayToPage,
  fontSizeFor,
  frenchDate,
  hexToRgb,
  jpegSegments,
  lineOrigins,
  metadataSummary,
  mosaic,
  normalizeRotation,
  outputFormat,
  outputName,
  readMetadata,
  stripJpegMetadata,
  textLines,
  tiffHasGps,
  unencodableChars,
} from './logic';

const enc = (s: string) => [...s].map((c) => c.charCodeAt(0));

/** Bloc TIFF minimal, petit-boutiste, avec les étiquettes données dans l'IFD0 (valeurs nulles). */
function tiff(tags: number[]): number[] {
  const out = [...enc('II'), 0x2a, 0, 8, 0, 0, 0, tags.length & 255, tags.length >> 8];
  for (const t of tags) out.push(t & 255, t >> 8, 4, 0, 1, 0, 0, 0, 0, 0, 0, 0);
  out.push(0, 0, 0, 0);
  return out;
}

function segment(marker: number, payload: number[]): number[] {
  const len = payload.length + 2;
  return [0xff, marker, len >> 8, len & 255, ...payload];
}

/** JPEG factice : en-tête, segments donnés, puis SOS et quelques octets de données. */
function jpeg(...segments: number[][]): Uint8Array {
  return new Uint8Array([0xff, 0xd8, ...segments.flat(), 0xff, 0xda, 0, 2, 1, 2, 3, 0xff, 0xd9]);
}

const JFIF = segment(0xe0, [...enc('JFIF\0'), 1, 1, 0, 0, 1, 0, 1, 0, 0]);
const EXIF_GPS = segment(0xe1, [...enc('Exif\0\0'), ...tiff([0x010f, 0x0112, 0x8825])]);
const EXIF_NO_GPS = segment(0xe1, [...enc('Exif\0\0'), ...tiff([0x0112])]);
const XMP = segment(0xe1, [...enc('http://ns.adobe.com/xap/1.0/\0'), ...enc('<x:xmpmeta/>')]);
const ICC = segment(0xe2, [...enc('ICC_PROFILE\0'), 1, 1, 9, 9]);
const COMMENT = segment(0xfe, enc('commentaire'));

describe('detectKind', () => {
  it('reconnaît les signatures', () => {
    expect(detectKind(jpeg())).toBe('jpeg');
    expect(detectKind(new Uint8Array([0x89, ...enc('PNG\r\n\x1a\n'), 0, 0]))).toBe('png');
    expect(detectKind(new Uint8Array([...enc('RIFF'), 0, 0, 0, 0, ...enc('WEBPVP8 ')]))).toBe('webp');
    expect(detectKind(new Uint8Array(enc('%PDF-1.7\n')))).toBe('pdf');
    expect(detectKind(new Uint8Array([0, 0, 0, 24, ...enc('ftypheic'), 0, 0, 0, 0, ...enc('mif1heic')]))).toBe('heif');
  });

  it('tolère des octets avant %PDF-', () => {
    expect(detectKind(new Uint8Array([...new Array(100).fill(0x20), ...enc('%PDF-1.4')]))).toBe('pdf');
  });

  it('refuse le reste', () => {
    expect(detectKind(new Uint8Array(enc('GIF89a...')))).toBeNull();
    expect(detectKind(new Uint8Array([0, 0, 0, 24, ...enc('ftypavif'), 0, 0, 0, 0, ...enc('avifmiaf')]))).toBeNull();
    expect(detectKind(new Uint8Array(0))).toBeNull();
  });
});

describe('noms et formats de sortie', () => {
  it('garde le format, sauf HEIC enregistré en JPG', () => {
    expect(outputFormat('pdf')).toBe('pdf');
    expect(outputFormat('webp')).toBe('webp');
    expect(outputFormat('heif')).toBe('jpeg');
  });

  it('ajoute -filigrane', () => {
    expect(outputName('Pièce identité.PDF', 'pdf')).toBe('Pièce identité-filigrane.pdf');
    expect(outputName('scan.jpeg', 'jpeg')).toBe('scan-filigrane.jpg');
    expect(outputName('IMG_1.HEIC', 'jpeg')).toBe('IMG_1-filigrane.jpg');
    expect(outputName('.png', 'png')).toBe('fichier.png');
    expect(outputName('contrat.v2.pdf', 'pdf')).toBe('contrat.v2-filigrane.pdf');
    expect(outputName('sans-extension', 'png')).toBe('sans-extension-filigrane.png');
  });
});

describe('texte', () => {
  it('découpe en lignes non vides et normalise', () => {
    expect(textLines('  Copie pour X \r\n\n le 01/02/2026 ')).toEqual(['Copie pour X', 'le 01/02/2026']);
    expect(textLines('été')).toEqual(['été']);
    expect(textLines('10 %')).toEqual(['10 %']);
  });

  it('accepte les accents français et les signes WinAnsi', () => {
    expect(unencodableChars("Copie réservée à l'agence Œuvre « ÇÀÉÈÊËÎÏÔÙÛÜŸ » – 12 € … ’")).toEqual([]);
  });

  it('signale les caractères hors police standard, sans doublon', () => {
    expect(unencodableChars('Copie 😀 pour Ελλάδα 😀')).toEqual(['😀', 'Ε', 'λ', 'ά', 'δ', 'α']);
    expect(unencodableChars('ąčę')).toEqual(['ą', 'č', 'ę']);
  });

  it('formate la date', () => {
    expect(frenchDate(new Date(2026, 0, 5))).toBe('05/01/2026');
  });
});

describe('mosaic', () => {
  const base = { width: 600, height: 800, blockWidth: 200, blockHeight: 40, angle: 30, density: 'normal' as const };

  it('couvre toute la surface : aucun point de la page loin de tout bloc', () => {
    const points = mosaic(base);
    expect(points.length).toBeGreaterThan(10);
    // Distance maximale entre un point de la page et le centre de bloc le plus proche, bornée par le pas.
    const limit = Math.hypot(base.blockWidth * 1.4, base.blockHeight * 2);
    for (let x = 0; x <= base.width; x += 50) {
      for (let y = 0; y <= base.height; y += 50) {
        const nearest = Math.min(...points.map((p) => Math.hypot(p.x - x, p.y - y)));
        expect(nearest).toBeLessThanOrEqual(limit);
      }
    }
  });

  it('ne garde que les blocs qui touchent la surface', () => {
    const r = Math.hypot(base.blockWidth, base.blockHeight) / 2;
    for (const p of mosaic(base)) {
      expect(p.x).toBeGreaterThanOrEqual(-r);
      expect(p.x).toBeLessThanOrEqual(base.width + r);
      expect(p.y).toBeGreaterThanOrEqual(-r);
      expect(p.y).toBeLessThanOrEqual(base.height + r);
    }
  });

  it('le pas suit la direction du texte', () => {
    const points = mosaic({ ...base, angle: 0 });
    const row = points.filter((p) => Math.abs(p.y - 400) < 1e-6).map((p) => p.x).sort((a, b) => a - b);
    expect(row.length).toBeGreaterThan(1);
    expect(row[1]! - row[0]!).toBeCloseTo(200 * 1.4);
  });

  it('plus dense, plus de répétitions', () => {
    const counts = (['espace', 'normal', 'dense'] as const).map((density) => mosaic({ ...base, density }).length);
    expect(counts[0]).toBeLessThan(counts[1]!);
    expect(counts[1]).toBeLessThan(counts[2]!);
  });

  it('surface ou bloc vide : aucun point', () => {
    expect(mosaic({ ...base, width: 0 })).toEqual([]);
    expect(mosaic({ ...base, blockWidth: 0 })).toEqual([]);
  });

  it('taille relative au plus petit côté', () => {
    expect(fontSizeFor(600, 800, 5)).toBe(30);
    expect(fontSizeFor(800, 600, 5)).toBe(30);
  });
});

describe('lineOrigins', () => {
  it('sans angle : lignes centrées, la première en haut', () => {
    const [a, b] = lineOrigins({ x: 100, y: 100 }, [80, 40], 10, 0, 0);
    expect(a!.x).toBeCloseTo(60);
    expect(b!.x).toBeCloseTo(80);
    expect(a!.y).toBeCloseTo(106);
    expect(b!.y).toBeCloseTo(94);
  });

  it('à 90° : la ligne monte depuis le bas', () => {
    const [a] = lineOrigins({ x: 0, y: 0 }, [100], 10, 90, 0);
    expect(a!.x).toBeCloseTo(0);
    expect(a!.y).toBeCloseTo(-50);
  });
});

describe('pages PDF', () => {
  const box = { x: 10, y: 20, width: 600, height: 800 };

  it('normalise la rotation', () => {
    expect(normalizeRotation(0)).toBe(0);
    expect(normalizeRotation(-90)).toBe(270);
    expect(normalizeRotation(450)).toBe(90);
    expect(normalizeRotation(180)).toBe(180);
  });

  it('échange largeur et hauteur à 90° et 270°', () => {
    expect(displaySize(box, 0)).toEqual({ width: 600, height: 800 });
    expect(displaySize(box, 90)).toEqual({ width: 800, height: 600 });
    expect(displaySize(box, 270)).toEqual({ width: 800, height: 600 });
  });

  it('les coins affichés tombent sur les coins de la boîte', () => {
    for (const rotation of [0, 90, 180, 270] as const) {
      const { width, height } = displaySize(box, rotation);
      const corners = [
        { x: 0, y: 0 },
        { x: width, y: 0 },
        { x: 0, y: height },
        { x: width, y: height },
      ].map((p) => displayToPage(p, box, rotation));
      const xs = corners.map((c) => c.x).sort((a, b) => a - b);
      const ys = corners.map((c) => c.y).sort((a, b) => a - b);
      expect([xs[0], xs[3], ys[0], ys[3]]).toEqual([10, 610, 20, 820]);
    }
  });

  it('à 90° : le coin affiché en bas à gauche est le coin PDF en bas à droite', () => {
    // La page est tournée d'un quart de tour dans le sens horaire à l'affichage.
    expect(displayToPage({ x: 0, y: 0 }, box, 90)).toEqual({ x: 610, y: 20 });
    expect(displayToPage({ x: 0, y: 600 }, box, 90)).toEqual({ x: 10, y: 20 });
  });

  it('convertit une couleur', () => {
    expect(hexToRgb('#ff0080')).toEqual({ r: 1, g: 0, b: 128 / 255 });
    expect(hexToRgb('nimporte')).toEqual({ r: 0, g: 0, b: 0 });
  });
});

describe('métadonnées', () => {
  it('liste les segments jusqu’aux données', () => {
    const segs = jpegSegments(jpeg(JFIF, EXIF_GPS));
    expect(segs?.map((s) => s.marker)).toEqual([0xe0, 0xe1]);
    expect(jpegSegments(new Uint8Array([0xff, 0xd8, 0x00, 0x00, 0, 0]))).toBeNull();
    expect(jpegSegments(new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff, 0]))).toBeNull();
  });

  it('repère GPS dans un EXIF', () => {
    expect(tiffHasGps(new Uint8Array(tiff([0x0112, 0x8825])))).toBe(true);
    expect(tiffHasGps(new Uint8Array(tiff([0x0112])))).toBe(false);
    expect(tiffHasGps(new Uint8Array([1, 2, 3]))).toBe(false);
  });

  it('lit EXIF, XMP, GPS et commentaires d’un JPEG', () => {
    expect(readMetadata(jpeg(JFIF, EXIF_GPS, XMP, COMMENT))).toEqual({ exif: true, xmp: true, other: true, gps: true });
    expect(readMetadata(jpeg(JFIF, EXIF_NO_GPS))).toEqual({ exif: true, xmp: false, other: false, gps: false });
    expect(readMetadata(jpeg(JFIF, ICC))).toEqual({ exif: false, xmp: false, other: false, gps: false });
  });

  it('lit un EXIF de PNG et de WebP', () => {
    const chunk = (type: string, data: number[]) => {
      const n = data.length;
      return [n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255, ...enc(type), ...data, 0, 0, 0, 0];
    };
    const png = new Uint8Array([0x89, ...enc('PNG\r\n\x1a\n'), ...chunk('IHDR', new Array(13).fill(0)), ...chunk('eXIf', tiff([0x8825])), ...chunk('IEND', [])]);
    expect(readMetadata(png)).toMatchObject({ exif: true, gps: true });

    const exif = tiff([0x8825]);
    const riffChunk = (type: string, data: number[]) => [...enc(type), data.length & 255, (data.length >> 8) & 255, 0, 0, ...data, ...(data.length % 2 ? [0] : [])];
    const webp = new Uint8Array([...enc('RIFF'), 0, 0, 0, 0, ...enc('WEBP'), ...riffChunk('VP8X', new Array(10).fill(0)), ...riffChunk('EXIF', exif), ...riffChunk('XMP ', enc('<x/>'))]);
    expect(readMetadata(webp)).toEqual({ exif: true, xmp: true, other: false, gps: true });
  });

  it('retire EXIF, XMP et commentaire sans toucher au reste', () => {
    const input = jpeg(JFIF, EXIF_GPS, ICC, XMP, COMMENT);
    const out = stripJpegMetadata(input)!;
    expect(readMetadata(out)).toEqual({ exif: false, xmp: false, other: false, gps: false });
    expect(Array.from(out)).toEqual(Array.from(jpeg(JFIF, ICC)));
  });

  it('renvoie le fichier tel quel sans métadonnées, null si illisible', () => {
    const clean = jpeg(JFIF);
    expect(stripJpegMetadata(clean)).toBe(clean);
    expect(stripJpegMetadata(new Uint8Array([1, 2, 3]))).toBeNull();
  });

});

describe('appearanceMatrix', () => {
  it('ramène la BBox sur le rectangle', () => {
    expect(appearanceMatrix([300, 500, 500, 560], [0, 0, 200, 60])).toEqual([1, 0, 0, 1, 300, 500]);
    expect(appearanceMatrix([10, 20, 110, 70], [0, 0, 200, 100])).toEqual([0.5, 0, 0, 0.5, 10, 20]);
  });

  it('tient compte de la BBox décalée et de /Matrix (apparence tournée)', () => {
    // BBox décalée : son coin bas gauche va au coin du rectangle.
    expect(appearanceMatrix([0, 0, 50, 50], [10, 10, 60, 60])).toEqual([1, 0, 0, 1, -10, -10]);
    // Rotation de 90° : BBox 100 × 20 devient 20 × 100 (x de -20 à 0).
    const m = appearanceMatrix([200, 300, 220, 400], [0, 0, 100, 20], [0, 1, -1, 0, 0, 0])!;
    expect(m).toEqual([1, 0, 0, 1, 220, 300]);
  });

  it('rectangle inversé accepté, surface nulle refusée', () => {
    expect(appearanceMatrix([110, 70, 10, 20], [0, 0, 100, 50])).toEqual([1, 0, 0, 1, 10, 20]);
    expect(appearanceMatrix([0, 0, 0, 10], [0, 0, 10, 10])).toBeNull();
    expect(appearanceMatrix([0, 0, 10, 10], [0, 0, 0, 0])).toBeNull();
  });
});

describe('imageDimensions', () => {
  const sof = segment(0xc2, [8, 0x0b, 0xb8, 0x0f, 0xa0, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]); // 4000 × 3000, progressif

  it('lit le SOF d’un JPEG', () => {
    expect(imageDimensions(jpeg(JFIF, EXIF_GPS, sof))).toEqual({ width: 4000, height: 3000 });
    expect(imageDimensions(jpeg(JFIF))).toBeNull();
  });

  it('lit l’IHDR d’un PNG', () => {
    const png = new Uint8Array([0x89, ...enc('PNG\r\n\x1a\n'), 0, 0, 0, 13, ...enc('IHDR'), 0, 0, 0x02, 0x80, 0, 0, 0x01, 0xe0, 8, 6, 0, 0, 0]);
    expect(imageDimensions(png)).toEqual({ width: 640, height: 480 });
  });

  it('lit les trois variantes de WebP', () => {
    const riff = (chunk: string, data: number[]) => new Uint8Array([...enc('RIFF'), 0, 0, 0, 0, ...enc('WEBP'), ...enc(chunk), data.length, 0, 0, 0, ...data]);
    // VP8 : étiquette de trame (3), code de départ 9D 01 2A, largeur et hauteur sur 14 bits.
    expect(imageDimensions(riff('VP8 ', [0, 0, 0, 0x9d, 0x01, 0x2a, 0x80, 0x02, 0xe0, 0x01]))).toEqual({ width: 640, height: 480 });
    // VP8L : signature 2F, largeur - 1 et hauteur - 1 sur 14 bits chacune.
    const bits = 639 | (479 << 14);
    expect(imageDimensions(riff('VP8L', [0x2f, bits & 255, (bits >> 8) & 255, (bits >> 16) & 255, (bits >>> 24) & 255, 0, 0, 0, 0, 0]))).toEqual({ width: 640, height: 480 });
    // VP8X : drapeaux (4), largeur - 1 et hauteur - 1 sur 24 bits.
    expect(imageDimensions(riff('VP8X', [0, 0, 0, 0, 0x3f, 0x1f, 0, 0xdf, 0x17, 0]))).toEqual({ width: 8000, height: 6112 });
    expect(imageDimensions(riff('ABCD', new Array(10).fill(0)))).toBeNull();
  });

  const u32 = (n: number) => [n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255];
  const box = (type: string, body: number[]) => [...u32(8 + body.length), ...enc(type), ...body];
  const fullBox = (type: string, body: number[], version = 0, flags = 0) => box(type, [version, 0, 0, flags, ...body]);
  const ispe = (w: number, h: number) => fullBox('ispe', [...u32(w), ...u32(h)]);
  /** HEIC synthétique : vignette (élément 2, 320 × 240), image principale (élément 1, 4032 × 3024), faux ispe dans `free`. */
  function heic(primary = 1): Uint8Array {
    const ipco = box('ipco', [...ispe(320, 240), ...ispe(4032, 3024)]);
    // ipma v0 : élément 1 → propriété 2, élément 2 → propriété 1 (index sur 7 bits).
    const ipma = fullBox('ipma', [...u32(2), 0, 1, 1, 0x82, 0, 2, 1, 0x01]);
    const meta = fullBox('meta', [...fullBox('pitm', [0, primary]), ...box('iprp', [...ipco, ...ipma])]);
    const free = box('free', ispe(9000, 8000));
    return new Uint8Array([...box('ftyp', [...enc('heic'), 0, 0, 0, 0, ...enc('mif1heic')]), ...free, ...meta]);
  }

  it('HEIC : ispe de l’élément principal (pitm, ipma), pas un faux ispe d’une boîte free', () => {
    expect(imageDimensions(heic())).toEqual({ width: 4032, height: 3024 });
    expect(imageDimensions(heic(2))).toEqual({ width: 320, height: 240 });
    expect(imageDimensions(heic(3))).toBeNull();
    expect(imageDimensions(new Uint8Array([0, 0, 0, 24, ...enc('ftypheic'), 0, 0, 0, 0, ...enc('mif1heic')]))).toBeNull();
  });

  it('JPEG coupé après le SOF (tranche d’en-tête) : dimensions lues quand même', () => {
    const full = jpeg(JFIF, sof, segment(0xe2, new Array(500).fill(7)));
    const cut = full.subarray(0, full.length - 450);
    expect(imageDimensions(cut)).toEqual({ width: 4000, height: 3000 });
  });

  it('refuse avant décodage une image au-delà du budget ou aux dimensions illisibles', () => {
    expect(assertWithinBudget(jpeg(JFIF, sof), { decode: 12_000_000, output: 12_000_000, maxSide: 32_767, maxBytes: 1e9, previewImage: 1e7 })).toEqual({ width: 4000, height: 3000 });
    expect(() => assertWithinBudget(jpeg(JFIF, sof), { decode: 10_000_000, output: 10_000_000, maxSide: 32_767, maxBytes: 1e9, previewImage: 1e7 })).toThrow('Image trop grande pour cet appareil (12 mégapixels)');
    expect(() => assertWithinBudget(jpeg(JFIF), { decode: 10_000_000, output: 10_000_000, maxSide: 32_767, maxBytes: 1e9, previewImage: 1e7 })).toThrow(UNKNOWN_DIMENSIONS);
  });
});

describe('zone visible d’une page', () => {
  it('intersection CropBox ∩ MediaBox', () => {
    expect(intersectBoxes({ x: 0, y: -260, width: 3000, height: 3000 }, { x: 0, y: 0, width: 100, height: 100 })).toEqual({ x: 0, y: 0, width: 100, height: 100 });
    expect(intersectBoxes({ x: 20, y: 20, width: 50, height: 50 }, { x: 0, y: 0, width: 100, height: 100 })).toEqual({ x: 20, y: 20, width: 50, height: 50 });
    expect(intersectBoxes({ x: 200, y: 0, width: 50, height: 50 }, { x: 0, y: 0, width: 100, height: 100 })).toBeNull();
  });
});

describe('budget mémoire', () => {
  it('borne les surfaces simultanées sur iPhone', () => {
    const mobile = pixelBudget(true);
    expect(mobile.output).toBeLessThanOrEqual(16_777_216);
    // Image décodée + canvas de sortie, 4 octets par pixel : moins de 170 Mo.
    expect((mobile.decode + mobile.output) * 4).toBeLessThan(170_000_000);
    expect(pixelBudget(false).decode).toBe(120_000_000);
  });

  it('réduit proportionnellement pour tenir dans la surface', () => {
    expect(fitPixels(4000, 3000, 16_000_000)).toEqual({ width: 4000, height: 3000 });
    const r = fitPixels(5712, 4284, 16_000_000);
    expect(r.width * r.height).toBeLessThanOrEqual(16_000_000);
    expect(r.width / r.height).toBeCloseTo(5712 / 4284, 2);
  });
});

describe('images animées', () => {
  const chunk = (type: string, data: number[]) => {
    const n = data.length;
    return [n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255, ...enc(type), ...data, 0, 0, 0, 0];
  };
  const sig = [0x89, ...enc('PNG\r\n\x1a\n')];

  it('PNG animé (acTL avant IDAT)', () => {
    expect(isAnimated(new Uint8Array([...sig, ...chunk('IHDR', new Array(13).fill(0)), ...chunk('acTL', new Array(8).fill(0)), ...chunk('IDAT', [1])]))).toBe(true);
    expect(isAnimated(new Uint8Array([...sig, ...chunk('IHDR', new Array(13).fill(0)), ...chunk('IDAT', [1]), ...chunk('IEND', [])]))).toBe(false);
  });

  it('WebP animé (indicateur VP8X ou bloc ANIM)', () => {
    const riff = (...chunks: number[][]) => new Uint8Array([...enc('RIFF'), 0, 0, 0, 0, ...enc('WEBP'), ...chunks.flat()]);
    const c = (type: string, data: number[]) => [...enc(type), data.length, 0, 0, 0, ...data];
    expect(isAnimated(riff(c('VP8X', [0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0])))).toBe(true);
    expect(isAnimated(riff(c('VP8X', [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), c('ANIM', [0, 0, 0, 0, 0, 0])))).toBe(true);
    expect(isAnimated(riff(c('VP8X', [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), c('VP8 ', [0, 0])))).toBe(false);
  });
});

describe('contre-revue', () => {
  it('mosaïque bornée : page 12 000 × 40, « I » minuscule, nombre de répétitions plafonné', () => {
    const t = Date.now();
    const points = mosaic({ width: 12000, height: 40, blockWidth: 0.2, blockHeight: 0.96, angle: 30, density: 'dense' });
    expect(points.length).toBeLessThanOrEqual(2500);
    expect(MAX_REPEATS).toBe(2500);
    expect(points.length).toBeGreaterThan(0);
    expect(Date.now() - t).toBeLessThan(1000);
  });

  it('mosaïque bornée : la page reste couverte d’un bord à l’autre', () => {
    const points = mosaic({ width: 12000, height: 40, blockWidth: 0.2, blockHeight: 0.96, angle: 30, density: 'dense' });
    const xs = points.map((p) => p.x);
    expect(Math.min(...xs)).toBeLessThan(500);
    expect(Math.max(...xs)).toBeGreaterThan(11500);
  });

  it('côté plafonné avant décodage, même sous le budget de surface', () => {
    // 40 000 × 100 = 4 Mpx, sous le budget, mais un côté hors limite des canvas.
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, ...enc('IHDR'), 0, 0, 0x9c, 0x40, 0, 0, 0, 100, 8, 6, 0, 0, 0]);
    expect(() => assertWithinBudget(png, pixelBudget(false))).toThrow(/trop grande/);
    expect(fitPixels(20000, 800, 16_000_000).width).toBeLessThanOrEqual(OUTPUT_MAX_SIDE);
  });

  describe('parcours des blocs par tranches', () => {
    const chunk = (type: string, data: number[] | Uint8Array) => {
      const n = data.length;
      return [n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255, ...enc(type), ...data, 0, 0, 0, 0];
    };
    const ihdr = (colorType: number) => chunk('IHDR', [0, 0, 0, 10, 0, 0, 0, 10, 8, colorType, 0, 0, 0]);
    const sig = [0x89, ...enc('PNG\r\n\x1a\n')];
    const reader = (bytes: Uint8Array) => {
      let reads = 0;
      let bytesRead = 0;
      const read = async (start: number, end: number) => {
        reads++;
        const out = bytes.subarray(start, Math.min(end, bytes.length));
        bytesRead += out.length;
        return out;
      };
      return { read, stats: () => ({ reads, bytesRead }) };
    };

    it('détecte acTL après un bloc auxiliaire de plus de 512 Kio, sans lire ce bloc', async () => {
      const big = new Uint8Array(600 * 1024);
      const png = new Uint8Array([...sig, ...ihdr(6), ...chunk('zzZz', big), ...chunk('acTL', new Array(8).fill(0)), ...chunk('IDAT', [1]), ...chunk('IEND', [])]);
      const r = reader(png);
      const scan = await scanImageChunks('png', png.length, r.read);
      expect(scan.animated).toBe(true);
      expect(r.stats().bytesRead).toBeLessThan(64 * 1024);
    });

    it('métadonnées PNG et WebP, IDAT non lus', async () => {
      const idat = new Uint8Array(300 * 1024);
      const png = new Uint8Array([...sig, ...ihdr(2), ...chunk('IDAT', idat), ...chunk('eXIf', tiff([0x8825])), ...chunk('IEND', [])]);
      const r = reader(png);
      expect(await scanImageChunks('png', png.length, r.read)).toMatchObject({ animated: false, transparent: false, metadata: { exif: true, gps: true } });
      expect(r.stats().bytesRead).toBeLessThan(64 * 1024);
    });

    it('transparence réelle : alpha (type 6), tRNS, ou rien', async () => {
      const scan = (bytes: number[]) => scanImageChunks('png', bytes.length, reader(new Uint8Array(bytes)).read);
      expect((await scan([...sig, ...ihdr(6), ...chunk('IDAT', [1]), ...chunk('IEND', [])])).transparent).toBe(true);
      expect((await scan([...sig, ...ihdr(2), ...chunk('tRNS', [0, 0, 0, 0, 0, 0]), ...chunk('IDAT', [1])])).transparent).toBe(true);
      expect((await scan([...sig, ...ihdr(2), ...chunk('IDAT', [1]), ...chunk('IEND', [])])).transparent).toBe(false);
    });

    it('WebP : animation, alpha VP8X/VP8L, EXIF en fin de fichier', async () => {
      const c = (type: string, data: number[]) => [...enc(type), data.length & 255, (data.length >> 8) & 255, 0, 0, ...data, ...(data.length % 2 ? [0] : [])];
      const riff = (...chunks: number[][]) => new Uint8Array([...enc('RIFF'), 0, 0, 0, 0, ...enc('WEBP'), ...chunks.flat()]);
      const scan = (b: Uint8Array) => scanImageChunks('webp', b.length, reader(b).read);
      expect(await scan(riff(c('VP8X', [0x10, 0, 0, 0, 9, 0, 0, 9, 0, 0]), c('VP8 ', new Array(20).fill(0)), c('EXIF', tiff([0x8825]))))).toMatchObject({
        animated: false, transparent: true, metadata: { exif: true, gps: true },
      });
      expect((await scan(riff(c('VP8X', [0x02, 0, 0, 0, 9, 0, 0, 9, 0, 0]))))).toMatchObject({ animated: true });
      // VP8L : bit alpha_is_used (bit 28 après la signature).
      expect((await scan(riff(c('VP8L', [0x2f, 0, 0, 0, 0x10, 0])))).transparent).toBe(true);
      expect((await scan(riff(c('VP8L', [0x2f, 0, 0, 0, 0x00, 0])))).transparent).toBe(false);
      expect((await scan(riff(c('VP8 ', new Array(20).fill(0))))).transparent).toBe(false);
    });
  });
});

describe('contre-revue 9f93b27', () => {
  it('mosaïque plafonnée sans coupure : page 14 400 × 3, « I », 0°, 5 %, Dense', () => {
    const size = fontSizeFor(14400, 3, 5);
    // Largeur de « I » en Helvetica-Bold : 0,278 em.
    const points = mosaic({ width: 14400, height: 3, blockWidth: 0.278 * size, blockHeight: size * 1.2, angle: 0, density: 'dense' });
    expect(points.length).toBeLessThanOrEqual(2500);
    const xs = points.map((p) => p.x);
    const last = xs.reduce((m, x) => Math.max(m, x), -Infinity);
    const first = xs.reduce((m, x) => Math.min(m, x), Infinity);
    expect(first).toBeLessThan(14400 * 0.01);
    expect(last).toBeGreaterThan(14400 * 0.99);
  });

  it('limite de lecture atteinte avant de pouvoir conclure : erreur, pas « non animé »', async () => {
    const enc8 = (s: string) => [...s].map((c) => c.charCodeAt(0));
    const empty = (type: string) => [0, 0, 0, 0, ...enc8(type), 0, 0, 0, 0];
    const head = [0x89, ...enc8('PNG\r\n\x1a\n'), 0, 0, 0, 13, ...enc8('IHDR'), 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0, 0, 0, 0];
    const filler = new Uint8Array(200_001 * 12);
    for (let i = 0; i < 200_001; i++) filler.set(empty('zzZz'), i * 12);
    const png = new Uint8Array([...head, ...filler, ...[0, 0, 0, 8, ...enc8('acTL'), 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0]]);
    await expect(scanImageChunks('png', png.length, async (s, e) => png.subarray(s, e))).rejects.toThrow(SCAN_LIMIT);
  }, 60_000);

});

describe('métadonnées détectées (partie analysée)', () => {
  it('résumé : métadonnées d’origine non recopiées, détail de ce qui a été détecté', () => {
    const none = { exif: false, xmp: false, other: false, gps: false };
    expect(metadataSummary({ ...none, exif: true, gps: true })).toBe('métadonnées d’origine non recopiées · position GPS détectée');
    expect(metadataSummary({ ...none, exif: true, xmp: true })).toBe('métadonnées d’origine non recopiées · EXIF, XMP détectés');
    expect(metadataSummary(none)).toBe('métadonnées d’origine non recopiées · rien détecté dans la partie analysée');
    expect(metadataSummary(none, false)).toBe('métadonnées d’origine non recopiées · non analysées');
  });

  it('JPEG dont le XMP est au-delà de la partie analysée : le résumé le dit', () => {
    const big = new Uint8Array(HEADER_BYTES + 1000);
    const head = jpeg(JFIF, segment(0xc0, [8, 0, 10, 0, 10, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]));
    big.set(head.subarray(0, head.length - 2));
    const header = big.subarray(0, HEADER_BYTES);
    expect(metadataSummary(readMetadata(header))).toBe('métadonnées d’origine non recopiées · rien détecté dans la partie analysée');
  });

  it('limite de taille d’entrée, plus basse sur iPhone', () => {
    expect(pixelBudget(true).maxBytes).toBe(100 * 1024 * 1024);
    expect(pixelBudget(false).maxBytes).toBe(300 * 1024 * 1024);
    expect(() => assertInputSize(pixelBudget(true).maxBytes + 1, pixelBudget(true))).toThrow(/trop volumineux/);
    expect(() => assertInputSize(1000, pixelBudget(true))).not.toThrow();
  });
});
