/// <reference lib="webworker" />
import { type OutputFormat } from './logic';
import { LIBHEIF_URL } from './vendor';
import {
  HEADER_BYTES,
  IMAGE_MIME,
  assertInputSize,
  assertWithinBudget,
  decodeOriented,
  drawOnCanvas,
  fitPixels,
  fitWithin,
  imageDimensions,
  isHeif,
  tooLargeMessage,
  type PixelBudget,
} from '../../lib/image';
import { serveJobs } from '../../lib/job-host';

export interface ConvertPayload {
  file: File;
  format: OutputFormat;
  quality: number;
  maxSide: number | null;
  pixelBudget: PixelBudget;
}

export interface ConvertResult {
  blob: Blob;
  width: number;
  height: number;
  decoder: 'natif' | 'libheif';
  /** Réduite au-delà du réglage choisi, pour tenir dans la mémoire de l'appareil. */
  reduced: boolean;
}

type Libheif = {
  HeifDecoder: new () => {
    decode(data: Uint8Array): Array<{
      get_width(): number;
      get_height(): number;
      display(target: { data: Uint8ClampedArray; width: number; height: number }, cb: (r: unknown) => void): void;
      free(): void;
    }>;
  };
};

type LibheifFactory = (options?: { onRuntimeInitialized?: () => void }) => unknown;

let libheifPromise: Promise<Libheif> | null = null;

/** Charge libheif (WASM, environ 2 Mo) uniquement si le navigateur ne sait pas décoder le HEIC. */
function loadLibheif(): Promise<Libheif> {
  // Une URL absolue garde le module public intact en développement (Vite ajoute sinon ?import).
  const url = new URL(LIBHEIF_URL, self.location.origin).href;
  libheifPromise ??= (import(/* @vite-ignore */ url) as Promise<{ default: LibheifFactory }>).then(async ({ default: factory }) => {
    // Le rappel peut être appelé pendant l'appel à factory (WASM embarqué, instanciation synchrone).
    let lib: unknown;
    await new Promise<void>((resolve) => {
      lib = factory({ onRuntimeInitialized: resolve });
    });
    return lib as Libheif;
  });
  return libheifPromise;
}

async function decodeWithLibheif(bytes: Uint8Array, budget: PixelBudget): Promise<ImageBitmap> {
  const lib = await loadLibheif();
  const images = new lib.HeifDecoder().decode(bytes);
  const image = images[0];
  if (!image) throw new Error('Fichier HEIC illisible ou vide.');
  try {
    const width = image.get_width();
    const height = image.get_height();
    if (width * height > budget.decode || Math.max(width, height) > budget.maxSide) {
      throw new Error(tooLargeMessage(width, height));
    }
    const data = new Uint8ClampedArray(width * height * 4);
    await new Promise<void>((resolve, reject) =>
      image.display({ data, width, height }, (result) => (result ? resolve() : reject(new Error('Décodage HEIC impossible.')))),
    );
    return await createImageBitmap(new ImageData(data, width, height));
  } finally {
    for (const img of images) img.free();
  }
}

async function decode(file: File, budget: PixelBudget): Promise<{ bitmap: ImageBitmap; decoder: 'natif' | 'libheif' }> {
  try {
    return { bitmap: await decodeOriented(file), decoder: 'natif' };
  } catch {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (isHeif(bytes)) return { bitmap: await decodeWithLibheif(bytes, budget), decoder: 'libheif' };
    throw new Error("Format non reconnu par ce navigateur. Formats acceptés : HEIC, HEIF, WebP, AVIF, PNG, JPG, GIF.");
  }
}

async function convert(req: ConvertPayload): Promise<ConvertResult> {
  assertInputSize(req.file.size, req.pixelBudget);
  const header = new Uint8Array(await req.file.slice(0, HEADER_BYTES).arrayBuffer());
  // En-tête illisible (GIF, BMP…) : on décode quand même, le contrôle après décodage prend le relais.
  if (imageDimensions(header)) assertWithinBudget(header, req.pixelBudget);

  const { bitmap, decoder } = await decode(req.file, req.pixelBudget);
  try {
    // Contrôle de secours si l'en-tête n'était pas lisible (ex. AVIF, GIF) ou sous-estimait la taille réelle.
    if (bitmap.width * bitmap.height > req.pixelBudget.decode || Math.max(bitmap.width, bitmap.height) > req.pixelBudget.maxSide) {
      throw new Error(tooLargeMessage(bitmap.width, bitmap.height));
    }
    const bounded = fitWithin(bitmap.width, bitmap.height, req.maxSide);
    const size = fitPixels(bounded.width, bounded.height, req.pixelBudget.output);
    const { canvas } = drawOnCanvas(bitmap, size.width, size.height, req.format);
    const blob = await canvas.convertToBlob({ type: IMAGE_MIME[req.format], quality: req.quality });
    const reduced = size.width < bounded.width || size.height < bounded.height;
    return { blob, width: size.width, height: size.height, decoder, reduced };
  } finally {
    bitmap.close();
  }
}

serveJobs(convert);
