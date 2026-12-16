// Fonctions pures de l'outil (sans DOM ni worker), testées dans logic.test.ts.

/** Une page de la liste en cours d'édition. */
export interface PageRef {
  /** Identifiant stable (document + numéro d'origine), sert de clé et de cache de miniature. */
  key: string;
  doc: number;
  /** Index de la page dans son document d'origine, à partir de 0. */
  index: number;
  /** Rotation ajoutée par l'utilisateur, en degrés : 0, 90, 180 ou 270 (sens horaire). */
  rotation: number;
}

export type OutputMode = 'merge' | 'each' | 'ranges';

/** Un PDF à produire : son nom et ses pages, dans l'ordre, avec leur rotation finale. */
export interface OutputPlan {
  name: string;
  pages: Array<{ doc: number; index: number; rotation: number }>;
}

/** Ramène un angle en degrés dans 0, 90, 180, 270 (valeurs négatives comprises). */
export function normalizeRotation(degrees: number): number {
  const quarter = Math.round(degrees / 90);
  return (((quarter % 4) + 4) % 4) * 90;
}

/** Rotation à écrire dans le PDF : celle d'origine de la page plus celle choisie dans l'outil. */
export function finalRotation(intrinsic: number, added: number): number {
  return normalizeRotation(intrinsic + added);
}

export function pagesOf(doc: number, pageCount: number): PageRef[] {
  return Array.from({ length: pageCount }, (_, index) => ({ key: `${doc}:${index}`, doc, index, rotation: 0 }));
}

/** Déplace l'élément d'index `from` pour qu'il se retrouve à l'index `to` (bornes ramenées dans la liste). */
export function move<T>(list: readonly T[], from: number, to: number): T[] {
  if (from < 0 || from >= list.length) return [...list];
  const target = Math.max(0, Math.min(list.length - 1, to));
  const copy = [...list];
  const [item] = copy.splice(from, 1);
  copy.splice(target, 0, item!);
  return copy;
}

/**
 * Regroupe les pages selon l'ordre des documents donné, en gardant l'ordre des pages à l'intérieur
 * de chaque document. Sert à « monter » ou « descendre » un fichier entier dans la fusion.
 */
export function orderByDocs(pages: readonly PageRef[], docOrder: readonly number[]): PageRef[] {
  const rank = new Map(docOrder.map((doc, i) => [doc, i]));
  return pages
    .map((page, position) => ({ page, position }))
    .sort((a, b) => (rank.get(a.page.doc) ?? Infinity) - (rank.get(b.page.doc) ?? Infinity) || a.position - b.position)
    .map(({ page }) => page);
}

/** Ordre des documents tel qu'il apparaît dans la liste de pages (première occurrence). */
export function docOrder(pages: readonly PageRef[]): number[] {
  return [...new Set(pages.map((p) => p.doc))];
}

export type RangesResult = { ok: true; ranges: Array<[number, number]> } | { ok: false; error: string };

/** Plafond absolu du total de pages produites par une découpe, sauf document plus long. */
export const MAX_OUTPUT_PAGES = 5000;

/**
 * Total de pages qu'une découpe peut produire : deux fois le nombre de pages (plages qui se chevauchent),
 * sans dépasser MAX_OUTPUT_PAGES, ou le nombre de pages du document s'il est plus grand (page par page).
 */
export function maxOutputPages(pageCount: number): number {
  return Math.max(pageCount, Math.min(2 * pageCount, MAX_OUTPUT_PAGES));
}

/**
 * Lit des plages de pages saisies par l'utilisateur, numérotées à partir de 1 :
 * « 1-3, 5, 8- » donne [1,3], [5,5], [8,dernière]. « -2 » va de la première à la deuxième.
 * Les séparateurs acceptés sont la virgule, le point-virgule et l'espace ; tirets courts ou longs.
 * Plafonds, tous les PDF produits étant gardés en mémoire : pas plus de plages que de pages, et pas plus de
 * maxOutputPages(pageCount) pages au total.
 */
export function parseRanges(input: string, pageCount: number): RangesResult {
  const parts = input
    .replace(/[–—]/g, '-')
    .replace(/\s*-\s*/g, '-')
    .split(/[\s,;]+/)
    .filter(Boolean);
  if (parts.length === 0) return { ok: false, error: 'Indiquez au moins une plage, par exemple 1-3, 5.' };
  const ranges: Array<[number, number]> = [];
  for (const part of parts) {
    const match = /^(\d*)(-?)(\d*)$/.exec(part);
    if (!match || (!match[1] && !match[3])) return { ok: false, error: `Plage non comprise : « ${part} ».` };
    const start = match[1] ? Number(match[1]) : 1;
    const end = match[2] ? (match[3] ? Number(match[3]) : pageCount) : start;
    if (start < 1 || end < 1) return { ok: false, error: `Les pages sont numérotées à partir de 1 (« ${part} »).` };
    if (start > pageCount || end > pageCount) {
      return { ok: false, error: `« ${part} » dépasse la dernière page (${pageCount}).` };
    }
    if (start > end) return { ok: false, error: `Plage à l'envers : « ${part} ». Écrivez ${end}-${start}.` };
    ranges.push([start, end]);
  }
  if (ranges.length > pageCount) {
    return { ok: false, error: `${ranges.length} plages pour ${pageCount} pages : au plus une plage par page.` };
  }
  const total = ranges.reduce((sum, [start, end]) => sum + end - start + 1, 0);
  const limit = maxOutputPages(pageCount);
  if (total > limit) return { ok: false, error: `Ces plages produiraient ${total} pages : au plus ${limit} pour ce document.` };
  return { ok: true, ranges };
}

/** Nom de fichier sans extension ni caractères gênants pour un nom de sortie. */
export function baseName(fileName: string): string {
  const base = fileName.replace(/\.pdf$/i, '').trim();
  return base || 'document';
}

/** Numéro complété par des zéros pour que les fichiers se trient dans l'ordre (page-01 … page-12). */
function pad(n: number, total: number): string {
  return String(n).padStart(String(total).length, '0');
}

/**
 * Découpe la liste de pages en PDF à produire.
 * `base` : nom du document d'origine s'il n'y en a qu'un, sinon « fusion ».
 */
export function planOutputs(
  pages: readonly PageRef[],
  intrinsic: (page: PageRef) => number,
  mode: OutputMode,
  base: string,
  ranges: Array<[number, number]> = [],
): OutputPlan[] {
  const toOut = (page: PageRef) => ({ doc: page.doc, index: page.index, rotation: finalRotation(intrinsic(page), page.rotation) });
  if (pages.length === 0) return [];
  if (mode === 'merge') return [{ name: `${base}.pdf`, pages: pages.map(toOut) }];
  if (mode === 'each') {
    return pages.map((page, i) => ({ name: `${base}-page-${pad(i + 1, pages.length)}.pdf`, pages: [toOut(page)] }));
  }
  return ranges.map(([start, end]) => ({
    name: start === end ? `${base}-page-${pad(start, pages.length)}.pdf` : `${base}-pages-${pad(start, pages.length)}-${pad(end, pages.length)}.pdf`,
    pages: pages.slice(start - 1, end).map(toOut),
  }));
}

/**
 * Vérifie qu'un PDF à produire ne contient pas deux fois la même page (même document, même index) : la
 * copie partage un seul objet par page source, et la seconde rotation écraserait la première.
 * L'interface ne produit pas ce cas ; un plan qui le contient est refusé.
 */
export function checkPlanPages(pages: OutputPlan['pages']): void {
  const seen = new Set<string>();
  for (const { doc, index } of pages) {
    const key = `${doc}:${index}`;
    if (seen.has(key)) throw new Error(`Page en double dans un même PDF (document ${doc}, page ${index + 1}).`);
    seen.add(key);
  }
}

/** Nom de base des sorties : le document d'origine s'il est seul, sinon « fusion ». */
export function outputBase(pages: readonly PageRef[], names: ReadonlyMap<number, string>): string {
  const docs = docOrder(pages);
  if (docs.length === 1) return baseName(names.get(docs[0]!) ?? '');
  return 'fusion';
}

/** Signature d'un PDF : « %PDF- » dans le premier kilo-octet (certains fichiers ont un préambule). */
export function isPdf(bytes: Uint8Array): boolean {
  const head = String.fromCharCode(...bytes.subarray(0, 1024));
  return head.includes('%PDF-');
}

/**
 * Taille totale des PDF ouverts en même temps. pdf.js garde chaque fichier en mémoire pour les
 * miniatures, et l'export relit tous les fichiers : sur iPhone et iPad, un onglet a bien moins de mémoire.
 */
export function sizeBudget(isAppleMobile: boolean): number {
  return (isAppleMobile ? 100 : 500) * 1024 * 1024;
}

/**
 * Plafond du total des PDF produits par une création, gardés en mémoire jusqu'au téléchargement : les pièces
 * jointes du document sont recopiées dans chaque PDF d'une découpe.
 */
export function outputBudget(isAppleMobile: boolean): number {
  return (isAppleMobile ? 150 : 300) * 1024 * 1024;
}

/** Plafond effectif : une valeur absente, non finie, négative ou nulle donne le plafond le plus bas (150 Mo). */
export function effectiveMaxBytes(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : outputBudget(true);
}

/** Libellé d'une page pour les lecteurs d'écran et les annonces : « page 2 de A.pdf ». */
export function pageLabel(page: PageRef, names: ReadonlyMap<number, string>): string {
  return `page ${page.index + 1} de ${names.get(page.doc) ?? 'document'}`;
}

/**
 * Index d'arrivée d'un glisser-déposer : l'élément d'index `from` est lâché avant ou après
 * l'élément d'index `target` (index calculés avant le déplacement, à passer à `move`).
 */
export function dropIndex(from: number, target: number, side: 'before' | 'after'): number {
  const slot = side === 'before' ? target : target + 1;
  return from < slot ? slot - 1 : slot;
}

/**
 * File de rendu des miniatures, une à la fois. `next` choisit la prochaine miniature à rendre (ou
 * `undefined`), `render` la rend ; à la fin de chaque rendu, réussi, en échec ou devenu inutile (fichier
 * retiré entre-temps), la suivante est lancée. `reset` abandonne le rendu en cours (« Tout effacer ») :
 * sa fin ne relance plus rien, la file repart de zéro.
 */
export function createThumbQueue<T>(next: () => T | undefined, render: (item: T) => Promise<unknown>) {
  let busy = false;
  let generation = 0;
  function pump(): void {
    if (busy) return;
    const item = next();
    if (item === undefined) return;
    busy = true;
    const current = generation;
    void render(item)
      .catch(() => undefined)
      .then(() => {
        if (current !== generation) return;
        busy = false;
        pump();
      });
  }
  return {
    pump,
    reset() {
      generation++;
      busy = false;
    },
  };
}

/**
 * Ouvre un document pdf.js puis applique `use` (vérifications, lecture des pages). Si l'ouverture ou une de
 * ces étapes échoue (fichier corrompu, protégé, métadonnées ou page illisibles…), la tâche est détruite :
 * sinon pdf.js garde sa copie du fichier en mémoire jusqu'à la fin du worker. L'erreur est relayée.
 */
export async function openOrDestroy<T, R = T>(
  task: { promise: Promise<T>; destroy(): Promise<void> },
  use: (value: T) => Promise<R> = async (value) => value as unknown as R,
): Promise<R> {
  try {
    return await use(await task.promise);
  } catch (error) {
    await task.destroy().catch(() => undefined);
    throw error;
  }
}
