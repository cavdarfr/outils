/// <reference lib="webworker" />
import { serveJobs } from '../../lib/job-host';
import { isPdf, openOrDestroy } from './logic';
import { PDFJS_ASSETS } from './vendor';

/**
 * Traitements de l'outil, hors du fil principal :
 *   open   : lit un PDF avec pdf.js, renvoie le nombre et la taille des pages ;
 *   thumb  : rend une page en miniature JPEG ;
 *   export : écrit les PDF demandés avec pdf-lib (copie de pages, rotation) ;
 *   close  : oublie un document retiré.
 *
 * Les documents ouverts restent en cache pour les miniatures. Chaque requête porte le fichier
 * (un File se transmet sans copie de son contenu) : si le worker a été remplacé après un plantage,
 * le document est simplement rouvert.
 */
export type Request =
  | { op: 'open'; doc: number; file: File }
  | { op: 'thumb'; doc: number; file: File; index: number; maxSide: number }
  | { op: 'close'; doc: number }
  | {
      op: 'export';
      sources: Array<{ doc: number; file: File }>;
      outputs: Array<{ name: string; pages: Array<{ doc: number; index: number; rotation: number }> }>;
      /** Plafond du total des PDF produits, en octets (budget de l'appareil). */
      maxBytes: number;
    };

export interface PageInfo {
  /** Taille affichée en points, rotation d'origine comprise. */
  width: number;
  height: number;
  /** Rotation d'origine de la page (/Rotate), 0, 90, 180 ou 270. */
  rotation: number;
}

export type OpenResult = { pages: PageInfo[]; attachments: number | null };
export type ThumbResult = { blob: Blob };
export type ExportResult = { files: File[] };
export type Result = OpenResult | ThumbResult | ExportResult | null;

export const ERRORS = {
  notPdf: "Ce fichier n'est pas un PDF.",
  password: 'Ce PDF est protégé par un mot de passe. Ouvrez-le avec son mot de passe, enregistrez une copie sans protection, puis réessayez.',
  encrypted: 'Ce PDF est chiffré (restrictions du propriétaire) : il ne peut pas être modifié ici.',
  invalid: 'PDF illisible ou endommagé.',
  empty: 'Ce PDF ne contient aucune page.',
  canvas: 'Ce navigateur ne permet pas d’afficher les pages (OffscreenCanvas indisponible). Mettez-le à jour.',
} as const;

type PdfJs = typeof import('pdfjs-dist/legacy/build/pdf.mjs');
type PdfDocument = Awaited<ReturnType<PdfJs['getDocument']>['promise']>;

let pdfjsPromise: Promise<PdfJs> | null = null;

/**
 * pdf.js dans ce worker, sans worker imbriqué : son module « worker » est importé dans le même fil
 * (il s'enregistre dans globalThis.pdfjsWorker) et pdf.js l'utilise alors directement (« fake worker »).
 * Build « legacy » : ses polyfills couvrent Safari iOS 16.4 et suivants, le build moderne exige des API
 * très récentes (Map.getOrInsertComputed, Uint8Array.toHex…).
 */
function loadPdfJs(): Promise<PdfJs> {
  pdfjsPromise ??= (async () => {
    await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
    return import('pdfjs-dist/legacy/build/pdf.mjs');
  })();
  return pdfjsPromise;
}

/** Canvas hors écran : pdf.js crée par défaut des <canvas> du document, absent dans un worker. */
class OffscreenCanvasFactory {
  create(width: number, height: number) {
    if (width <= 0 || height <= 0) throw new Error('Invalid canvas size');
    const canvas = new OffscreenCanvas(width, height);
    return { canvas, context: canvas.getContext('2d', { willReadFrequently: true }) };
  }
  reset(target: { canvas: OffscreenCanvas }, width: number, height: number) {
    target.canvas.width = width;
    target.canvas.height = height;
  }
  destroy(target: { canvas: OffscreenCanvas | null; context: unknown }) {
    if (target.canvas) target.canvas.width = target.canvas.height = 0;
    target.canvas = null;
    target.context = null;
  }
  getNoAlphaContext(canvas: OffscreenCanvas) {
    return canvas.getContext('2d', { alpha: false, willReadFrequently: true });
  }
}

/** Filtres SVG de pdf.js (transferts de couleur rares) : sans document, ils sont ignorés comme sous Node. */
class NoFilterFactory {
  addFilter() {
    return 'none';
  }
  addHCMFilter() {
    return 'none';
  }
  addAlphaFilter() {
    return 'none';
  }
  addLuminosityFilter() {
    return 'none';
  }
  addKnockoutFilter() {
    return 'none';
  }
  addHighlightHCMFilter() {
    return 'none';
  }
  addSelectionHCMFilter() {
    return 'none';
  }
  addSelectionFilter() {
    return 'none';
  }
  createSelectionStyle() {
    return null;
  }
  destroy() {}
}

const docs = new Map<number, Promise<PdfDocument>>();

async function openPdf(doc: number, file: File): Promise<PdfDocument> {
  let task = docs.get(doc);
  if (!task) {
    task = readPdf(file);
    docs.set(doc, task);
    task.catch(() => docs.delete(doc));
  }
  return task;
}

async function readPdf(file: File): Promise<PdfDocument> {
  if (typeof OffscreenCanvas === 'undefined') throw new Error(ERRORS.canvas);
  // pdf.js reçoit ce tableau par transfert : aucune copie supplémentaire du fichier.
  const data = new Uint8Array(await file.arrayBuffer());
  if (!isPdf(data)) throw new Error(ERRORS.notPdf);
  const pdfjs = await loadPdfJs();
  const assets = new URL(PDFJS_ASSETS, self.location.origin).href;
  const task = pdfjs.getDocument({
    data,
    // Tout ce que pdf.js charge vient du même domaine, chemin versionné (voir scripts/copy-vendor.mjs).
    wasmUrl: `${assets}wasm/`,
    standardFontDataUrl: `${assets}standard_fonts/`,
    cMapUrl: `${assets}cmaps/`,
    iccUrl: `${assets}iccs/`,
    // Pas de document dans un worker : chargement direct par fetch, glyphes dessinés en tracés,
    // canvas hors écran, pas de rendu dans un worker supplémentaire.
    useWorkerFetch: true,
    disableFontFace: true,
    useSystemFonts: false,
    disableWorkerRendering: true,
    isOffscreenCanvasSupported: true,
    CanvasFactory: OffscreenCanvasFactory,
    FilterFactory: NoFilterFactory,
    // Pas de JavaScript de formulaire ni de XFA : seules les pages comptent.
    enableXfa: false,
    stopAtErrors: false,
    verbosity: 0,
  } as Parameters<PdfJs['getDocument']>[0]);
  try {
    // Tout échec, à l'ouverture comme pendant les vérifications, détruit la tâche (openOrDestroy).
    return await openOrDestroy(task, async (pdf) => {
      // Un PDF chiffré sans mot de passe d'ouverture s'affiche, mais pdf-lib ne peut pas le réécrire
      // sans lever les restrictions de son propriétaire : refusé dès l'ouverture.
      const { info } = (await pdf.getMetadata()) as { info: { EncryptFilterName?: string | null } };
      if (info.EncryptFilterName) throw new Error(ERRORS.encrypted);
      if (pdf.numPages === 0) throw new Error(ERRORS.empty);
      return pdf;
    });
  } catch (error) {
    const name = (error as { name?: string } | null)?.name;
    if (name === 'PasswordException') throw new Error(ERRORS.password);
    if (name === 'InvalidPDFException') throw new Error(ERRORS.invalid);
    if (error instanceof Error && (Object.values(ERRORS) as string[]).includes(error.message)) throw error;
    throw new Error(`${ERRORS.invalid} (${error instanceof Error ? error.message : String(error)})`);
  }
}

async function open({ doc, file }: Extract<Request, { op: 'open' }>): Promise<OpenResult> {
  const opened = await openPdf(doc, file);
  // Une page illisible fait échouer l'ouverture : le document est oublié et sa tâche détruite.
  const release = () => {
    docs.delete(doc);
    return opened.loadingTask.destroy();
  };
  return openOrDestroy({ promise: Promise.resolve(opened), destroy: release }, async (pdf) => {
    const pages: PageInfo[] = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const viewport = page.getViewport({ scale: 1 });
      pages.push({ width: viewport.width, height: viewport.height, rotation: page.rotate });
      page.cleanup();
    }
    // PDF.js 6.5 ne lit ici que le catalogue, sans charger le contenu des pièces jointes.
    const attachments = await pdf.getAttachments().then((items) => items?.size ?? 0, () => null);
    return { pages, attachments };
  });
}

async function thumb({ doc, file, index, maxSide }: Extract<Request, { op: 'thumb' }>): Promise<ThumbResult> {
  const pdf = await openPdf(doc, file);
  const page = await pdf.getPage(index + 1);
  const base = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: maxSide / Math.max(base.width, base.height) });
  const canvas = new OffscreenCanvas(Math.max(1, Math.round(viewport.width)), Math.max(1, Math.round(viewport.height)));
  try {
    await page.render({ canvas: canvas as unknown as HTMLCanvasElement, viewport, background: '#ffffff' }).promise;
    return { blob: await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.8 }) };
  } finally {
    // Libère tout de suite la mémoire du rendu (canvas, images décodées de la page).
    canvas.width = canvas.height = 0;
    page.cleanup();
  }
}

async function exportPdfs({ sources, outputs, maxBytes }: Extract<Request, { op: 'export' }>): Promise<ExportResult> {
  // Mémoire : pdf.js garde sa propre copie de chaque fichier pour les miniatures. Elle est libérée
  // le temps de l'export (pdf-lib relit les fichiers) ; un document est rouvert si une miniature manque ensuite.
  const cached = [...docs.values()];
  docs.clear();
  await Promise.all(cached.map((task) => task.then((pdf) => pdf.loadingTask.destroy()).catch(() => undefined)));

  const { loadSource, buildPdfs, FORM_REFUSED } = await import('./copy');
  const loaded = new Map<number, Awaited<ReturnType<typeof loadSource>>>();
  for (const { doc, file } of sources) {
    try {
      loaded.set(doc, await loadSource(await file.arrayBuffer()));
    } catch (error) {
      const name = (error as { name?: string } | null)?.name ?? '';
      const message = error instanceof Error ? error.message : '';
      // Refus explicite (formulaire) : message tel quel.
      if (message === FORM_REFUSED) throw new Error(`${file.name} : ${message}`);
      throw new Error(name === 'EncryptedPDFError' ? `${file.name} : ${ERRORS.encrypted}` : `${file.name} : ${ERRORS.invalid}`);
    }
  }
  // Arrêt avec un message clair si le total dépasse le plafond ; rien n'est gardé dans ce cas.
  const produced = await buildPdfs(loaded, outputs, maxBytes);
  return { files: produced.map((bytes, i) => new File([bytes as Uint8Array<ArrayBuffer>], outputs[i]!.name, { type: 'application/pdf' })) };
}

serveJobs<Request, Result>(async (req) => {
  switch (req.op) {
    case 'open':
      return open(req);
    case 'thumb':
      return thumb(req);
    case 'export':
      return exportPdfs(req);
    case 'close': {
      // Fichier retiré : pdf.js libère sa copie du document.
      const pdf = docs.get(req.doc);
      docs.delete(req.doc);
      await pdf?.then((d) => d.loadingTask.destroy()).catch(() => undefined);
      return null;
    }
  }
});
