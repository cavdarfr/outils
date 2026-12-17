import { describe, expect, it } from 'vitest';
import {
  OUTPUT_MAX_SIDE,
  SCAN_LIMIT,
  UNKNOWN_DIMENSIONS,
  assertInputSize,
  assertWithinBudget,
  detectImageKind,
  encodeCanvas,
  fitPixels,
  fitWithin,
  imageDimensions,
  isHeif,
  pixelBudget,
  scanImageChunks,
  tiffHasGps,
} from './image';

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

function ftyp(major: string, compatible: string[] = []): Uint8Array {
  const size = 16 + compatible.length * 4;
  const bytes = new Uint8Array(Math.max(size, 32));
  new DataView(bytes.buffer).setUint32(0, size);
  const write = (offset: number, s: string) => [...s].forEach((c, i) => (bytes[offset + i] = c.charCodeAt(0)));
  write(4, 'ftyp');
  write(8, major);
  compatible.forEach((brand, i) => write(16 + i * 4, brand));
  return bytes;
}

describe('isHeif', () => {
  it('reconnaît la marque principale heic', () => {
    expect(isHeif(ftyp('heic'))).toBe(true);
  });

  it('reconnaît une marque compatible mif1', () => {
    expect(isHeif(ftyp('abcd', ['mif1', 'miaf']))).toBe(true);
  });

  it('refuse un AVIF', () => {
    expect(isHeif(ftyp('avif', ['avif', 'miaf']))).toBe(false);
  });

  it('refuse un JPEG et un fichier trop court', () => {
    expect(isHeif(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe(false);
    expect(isHeif(new Uint8Array(4))).toBe(false);
  });
});

describe('detectImageKind', () => {
  it('reconnaît JPEG, PNG, WebP et HEIF ; ni PDF, ni GIF, ni AVIF', () => {
    expect(detectImageKind(jpeg())).toBe('jpeg');
    expect(detectImageKind(new Uint8Array([0x89, ...enc('PNG\r\n\x1a\n'), 0, 0]))).toBe('png');
    expect(detectImageKind(new Uint8Array([...enc('RIFF'), 0, 0, 0, 0, ...enc('WEBPVP8 ')]))).toBe('webp');
    expect(detectImageKind(ftyp('heic'))).toBe('heif');
    expect(detectImageKind(new Uint8Array(enc('%PDF-1.7\n')))).toBeNull();
    expect(detectImageKind(new Uint8Array(enc('GIF89a...')))).toBeNull();
    expect(detectImageKind(ftyp('avif', ['avif', 'miaf']))).toBeNull();
  });
});

describe('fitWithin', () => {
  it('ne touche pas une image plus petite que la limite', () => {
    expect(fitWithin(800, 600, 2048)).toEqual({ width: 800, height: 600 });
  });

  it('réduit en gardant les proportions', () => {
    expect(fitWithin(4032, 3024, 2048)).toEqual({ width: 2048, height: 1536 });
    expect(fitWithin(3024, 4032, 1080)).toEqual({ width: 810, height: 1080 });
  });

  it('sans limite, garde la taille', () => {
    expect(fitWithin(8000, 6000, null)).toEqual({ width: 8000, height: 6000 });
  });
});

describe('tiffHasGps', () => {
  it('repère GPS dans un EXIF', () => {
    expect(tiffHasGps(new Uint8Array(tiff([0x0112, 0x8825])))).toBe(true);
    expect(tiffHasGps(new Uint8Array(tiff([0x0112])))).toBe(false);
    expect(tiffHasGps(new Uint8Array([1, 2, 3]))).toBe(false);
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

  it('côté plafonné avant décodage, même sous le budget de surface', () => {
    // 40 000 × 100 = 4 Mpx, sous le budget, mais un côté hors limite des canvas.
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, ...enc('IHDR'), 0, 0, 0x9c, 0x40, 0, 0, 0, 100, 8, 6, 0, 0, 0]);
    expect(() => assertWithinBudget(png, pixelBudget(false))).toThrow(/trop grande/);
    expect(fitPixels(20000, 800, 16_000_000).width).toBeLessThanOrEqual(OUTPUT_MAX_SIDE);
  });

  it('limite de taille d’entrée, plus basse sur iPhone', () => {
    expect(pixelBudget(true).maxBytes).toBe(100 * 1024 * 1024);
    expect(pixelBudget(false).maxBytes).toBe(300 * 1024 * 1024);
    expect(() => assertInputSize(pixelBudget(true).maxBytes + 1, pixelBudget(true))).toThrow(/trop volumineux/);
    expect(() => assertInputSize(1000, pixelBudget(true))).not.toThrow();
  });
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

describe('encodeCanvas', () => {
  const fakeCanvas = (type: string, calls: unknown[] = []) =>
    ({
      convertToBlob: async (options: unknown) => {
        calls.push(options);
        return new Blob([new Uint8Array([1, 2, 3])], { type });
      },
    }) as unknown as OffscreenCanvas;

  it('WebP demandé, PNG rendu (Safari) : le format annoncé est celui du fichier produit', async () => {
    const out = await encodeCanvas(fakeCanvas('image/png'), 'webp', 0.9);
    expect(out.format).toBe('png');
    expect(out.blob.type).toBe('image/png');
  });

  it('format demandé gardé s’il est encodé ; qualité transmise ; type vide traité comme PNG', async () => {
    const calls: unknown[] = [];
    expect((await encodeCanvas(fakeCanvas('image/webp', calls), 'webp', 0.8)).format).toBe('webp');
    expect(calls).toEqual([{ type: 'image/webp', quality: 0.8 }]);
    const untyped = await encodeCanvas(fakeCanvas(''), 'jpeg', 0.9);
    expect(untyped.format).toBe('png');
    expect(untyped.blob.type).toBe('image/png');
  });
});
