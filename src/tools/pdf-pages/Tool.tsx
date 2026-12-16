import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import Dropzone from '../../components/Dropzone';
import ResultList from '../../components/ResultList';
import { downloadBlob, formatBytes, isAppleMobile, zipFiles } from '../../lib/files';
import { WorkerJobs } from '../../lib/jobs';
import type { FileItem } from '../../lib/useFileJobs';
import {
  createThumbQueue,
  docOrder,
  dropIndex,
  move,
  normalizeRotation,
  orderByDocs,
  outputBase,
  pageLabel,
  pagesOf,
  parseRanges,
  planOutputs,
  outputBudget,
  sizeBudget,
  type OutputMode,
  type PageRef,
} from './logic';
import type { ExportResult, OpenResult, PageInfo, Request, Result, ThumbResult } from './worker';
import './pdf-pages.css';

const createWorker = () => new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });

/** Côté du cadre de miniature, en pixels CSS. */
const THUMB_SIZE = 120;

interface Doc {
  id: number;
  file: File;
  status: 'chargement' | 'ok' | 'erreur';
  error?: string;
  pages?: PageInfo[];
  attachments?: number | null;
}

type Thumb = { url: string } | 'erreur';

type FocusTarget = { key: string; action: string } | { selector: string };

const MODES: Array<{ value: OutputMode; label: string }> = [
  { value: 'merge', label: 'Un seul PDF' },
  { value: 'each', label: 'Un PDF par page' },
  { value: 'ranges', label: 'Par plages' },
];

export default function Tool() {
  const [docs, setDocs] = useState<Doc[]>([]);
  const [pages, setPages] = useState<PageRef[]>([]);
  const [beforeDelete, setBeforeDelete] = useState<PageRef[] | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [thumbs, setThumbs] = useState<ReadonlyMap<string, Thumb>>(new Map());
  const [mode, setMode] = useState<OutputMode>('merge');
  const [rangesText, setRangesText] = useState('');
  const [results, setResults] = useState<FileItem[]>([]);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState('');
  const [zipping, setZipping] = useState(false);
  const [message, setMessage] = useState({ text: '', n: 0 });
  const [budget, setBudget] = useState<number | null>(null);
  const [drag, setDrag] = useState<{ key: string; target: string | null; side: 'before' | 'after' } | null>(null);

  const jobs = useRef<WorkerJobs<Request, Result> | null>(null);
  const nextDoc = useRef(1);
  const nextResult = useRef(1);
  const docsRef = useRef(docs);
  const pagesRef = useRef(pages);
  const thumbsRef = useRef(thumbs);
  const visible = useRef(new Set<string>());
  const mounted = useRef(true);
  /** Incrémenté par « Tout effacer » : les réponses d'avant sont ignorées. */
  const session = useRef(0);
  const resultUrls = useRef<string[]>([]);
  const resultsRef = useRef(results);
  /** Incrémenté à chaque modification qui change le résultat (pages, ordre, rotation, découpe). */
  const revision = useRef(0);
  const focusAfter = useRef<FocusTarget | null>(null);
  const grid = useRef<HTMLOListElement>(null);
  docsRef.current = docs;
  pagesRef.current = pages;
  thumbsRef.current = thumbs;
  resultsRef.current = results;
  const thumbQueue = useRef<ReturnType<typeof createThumbQueue<PageRef>> | null>(null);
  thumbQueue.current ??= createThumbQueue<PageRef>(nextThumb, renderThumb);

  const names = new Map(docs.map((d) => [d.id, d.file.name]));
  const pageInfo = new Map(docs.map((d) => [d.id, d.pages]));
  const info = (page: PageRef) => pageInfo.get(page.doc)?.[page.index];

  function run<R extends Result>(request: Request) {
    jobs.current ??= new WorkerJobs<Request, Result>(createWorker, 300_000);
    return jobs.current.run(request) as Promise<{ ok: true; value: R } | { ok: false; error: string }>;
  }

  function announce(text: string) {
    setMessage((m) => ({ text, n: m.n + 1 }));
  }

  // Limite connue seulement dans le navigateur (iPhone et iPad ont moins de mémoire).
  useEffect(() => setBudget(sizeBudget(isAppleMobile())), []);

  useEffect(
    () => () => {
      mounted.current = false;
      jobs.current?.dispose();
      revokeThumbs(thumbsRef.current);
      resultUrls.current.forEach((u) => URL.revokeObjectURL(u));
    },
    [],
  );

  // Miniatures à la demande : seules les pages visibles (ou presque) sont rendues, une à la fois.
  useEffect(() => {
    const list = grid.current;
    if (!list || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const key = (entry.target as HTMLElement).dataset.pageKey!;
          if (entry.isIntersecting) visible.current.add(key);
          else visible.current.delete(key);
        }
        pump();
      },
      { rootMargin: '300px 0px' },
    );
    list.querySelectorAll<HTMLElement>('[data-page-key]').forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [pages.length, docs]);

  // Toute modification du résultat attendu retire les PDF déjà créés : ils ne correspondent plus.
  /**
   * Le résultat attendu change : la création ou l'archive en cours sera abandonnée, les PDF déjà créés sont
   * retirés et leurs liens révoqués. Appelé dans chaque gestionnaire qui modifie pages, ordre, rotation, mode
   * ou plages, en dernier (après l'annonce), et pas dans un effet : un effet ne passe qu'après l'affichage,
   * et l'ancien lien resterait utilisable entre-temps.
   */
  function invalidate(clearError = true) {
    // Une restauration ne doit jamais écraser une modification ultérieure ou réintroduire un fichier retiré.
    setBeforeDelete(null);
    revision.current++;
    // L'erreur d'une création précédente ne concerne plus le plan modifié (sauf à l'arrivée des pages d'un
    // fichier déposé pendant la création : « créez à nouveau » reste juste).
    if (clearError) setExportError('');
    if (resultsRef.current.length === 0) return;
    clearResults();
    setMessage((m) => ({ text: `${m.text} Les PDF créés avant cette modification sont retirés.`.trim(), n: m.n + 1 }));
  }

  // Focus conservé après un déplacement ou une suppression au clavier (le nœud a pu être déplacé).
  useLayoutEffect(() => {
    const target = focusAfter.current;
    if (!target) return;
    focusAfter.current = null;
    const el =
      'selector' in target
        ? document.querySelector<HTMLElement>(target.selector)
        : grid.current?.querySelector<HTMLElement>(`[data-page-key="${target.key}"] [data-action="${target.action}"]`);
    el?.focus();
  });

  function pump() {
    if (mounted.current) thumbQueue.current!.pump();
  }

  /** Prochaine miniature à rendre : la première page visible, dans l'ordre de la liste, sans miniature. */
  function nextThumb(): PageRef | undefined {
    return pagesRef.current.find((p) => visible.current.has(p.key) && !thumbsRef.current.has(p.key) && docsRef.current.some((d) => d.id === p.doc));
  }

  async function renderThumb(page: PageRef) {
    const doc = docsRef.current.find((d) => d.id === page.doc)!;
    const current = session.current;
    const maxSide = Math.round(THUMB_SIZE * Math.min(2, window.devicePixelRatio || 1));
    const res = await run<ThumbResult>({ op: 'thumb', doc: doc.id, file: doc.file, index: page.index, maxSide });
    // Fichier retiré ou tout effacé pendant le rendu : résultat ignoré, la file passe à la suivante.
    if (!mounted.current || current !== session.current || !docsRef.current.some((d) => d.id === doc.id)) return;
    const thumb: Thumb = res.ok ? { url: URL.createObjectURL(res.value.blob) } : 'erreur';
    const next = new Map(thumbsRef.current).set(page.key, thumb);
    thumbsRef.current = next;
    setThumbs(next);
  }

  function addFiles(files: File[]) {
    const budget = sizeBudget(isAppleMobile());
    const current = session.current;
    let used = docsRef.current.filter((d) => d.status !== 'erreur').reduce((sum, d) => sum + d.file.size, 0);
    const added: Doc[] = files.map((file) => {
      const id = nextDoc.current++;
      if (used + file.size > budget) {
        return {
          id,
          file,
          status: 'erreur',
          error: `Limite de ${megabytes(budget)} de PDF en entrée atteinte sur cet appareil (${formatBytes(used)} déjà ouverts). Retirez des fichiers ou traitez-les en plusieurs fois.`,
        };
      }
      used += file.size;
      return { id, file, status: 'chargement' };
    });
    setDocs((list) => [...list, ...added]);
    // Dès le dépôt, avant la lecture (qui attend la fin d'une création en cours) : les pages vont changer.
    if (added.some((d) => d.status === 'chargement')) invalidate();
    for (const doc of added) {
      if (doc.status !== 'chargement') continue;
      // Les ouvertures passent dans l'ordre d'ajout : les pages s'ajoutent dans cet ordre.
      void run<OpenResult>({ op: 'open', doc: doc.id, file: doc.file }).then((res) => {
        if (!mounted.current || current !== session.current || !docsRef.current.some((d) => d.id === doc.id)) return;
        if (!res.ok) {
          updateDoc(doc.id, { status: 'erreur', error: res.error });
          return;
        }
        updateDoc(doc.id, { status: 'ok', ...res.value });
        setPages((list) => [...list, ...pagesOf(doc.id, res.value.pages.length)]);
        announce(`${doc.file.name} : ${plural(res.value.pages.length, 'page ajoutée', 'pages ajoutées')}.`);
        invalidate(false);
      });
    }
  }

  function updateDoc(id: number, patch: Partial<Doc>) {
    setDocs((list) => list.map((d) => (d.id === id ? { ...d, ...patch } : d)));
  }

  function removeDoc(doc: Doc) {
    setDocs((list) => list.filter((d) => d.id !== doc.id));
    setPages((list) => list.filter((p) => p.doc !== doc.id));
    setSelected((set) => new Set([...set].filter((k) => !k.startsWith(`${doc.id}:`))));
    const kept = new Map(thumbsRef.current);
    for (const [key, thumb] of thumbsRef.current) {
      if (!key.startsWith(`${doc.id}:`)) continue;
      if (thumb !== 'erreur') URL.revokeObjectURL(thumb.url);
      kept.delete(key);
    }
    thumbsRef.current = kept;
    setThumbs(kept);
    if (doc.status !== 'erreur') void run({ op: 'close', doc: doc.id });
    announce(`${doc.file.name} retiré.`);
    if (doc.status === 'ok') invalidate();
    focusAfter.current = { selector: '[data-testid="file-input"]' };
  }

  function moveDoc(doc: Doc, delta: -1 | 1) {
    const order = docOrder(pages);
    const from = order.indexOf(doc.id);
    if (from < 0) return;
    const next = move(order, from, from + delta);
    setPages(orderByDocs(pages, next));
    setDocs((list) => [...list].sort((a, b) => rank(next, a.id) - rank(next, b.id)));
    const position = next.indexOf(doc.id);
    announce(`${doc.file.name} placé en position ${position + 1} sur ${next.length}.`);
    invalidate();
    // Arrivée en tête ou en fin de liste : le bouton utilisé devient inactif, le focus passe à l'autre.
    const action = delta < 0 ? (position === 0 ? 'down' : 'up') : position === next.length - 1 ? 'up' : 'down';
    focusAfter.current = { selector: `[data-doc-id="${doc.id}"] [data-action="${action}"]` };
  }

  function movePage(key: string, to: number, focusAction?: string) {
    const from = pages.findIndex((p) => p.key === key);
    if (from < 0 || to === from) return;
    const next = move(pages, from, to);
    setPages(next);
    const position = next.findIndex((p) => p.key === key) + 1;
    announce(`${capitalize(pageLabel(next[position - 1]!, names))} déplacée en position ${position} sur ${next.length}.`);
    invalidate();
    if (focusAction) {
      // Arrivée en bout de liste : le bouton utilisé devient inactif, le focus passe à l'autre.
      const edge = (focusAction === 'before' && position === 1) || (focusAction === 'after' && position === next.length);
      focusAfter.current = { key, action: edge ? (focusAction === 'before' ? 'after' : 'before') : focusAction };
    }
  }

  function rotate(keys: ReadonlySet<string>, delta: number) {
    setPages((list) => list.map((p) => (keys.has(p.key) ? { ...p, rotation: normalizeRotation(p.rotation + delta) } : p)));
    const sense = delta > 0 ? 'vers la droite' : 'vers la gauche';
    announce(keys.size === 1 ? `Page tournée ${sense}.` : `${keys.size} pages tournées ${sense}.`);
    invalidate();
  }

  function remove(keys: ReadonlySet<string>) {
    const first = pages.findIndex((p) => keys.has(p.key));
    const next = pages.filter((p) => !keys.has(p.key));
    setPages(next);
    setSelected((set) => new Set([...set].filter((k) => !keys.has(k))));
    announce(`${plural(keys.size, 'page supprimée', 'pages supprimées')}. ${plural(next.length, 'page restante', 'pages restantes')}.`);
    invalidate();
    setBeforeDelete(pages);
    const neighbour = next[Math.min(first, next.length - 1)];
    focusAfter.current = neighbour ? { key: neighbour.key, action: 'delete' } : { selector: '[data-testid="file-input"]' };
  }

  function undoDelete() {
    if (!beforeDelete || exporting) return;
    const kept = new Set(pages.map((p) => p.key));
    const restored = beforeDelete.find((page) => !kept.has(page.key));
    setPages(beforeDelete);
    setSelected(new Set());
    announce('Suppression annulée.');
    invalidate();
    if (restored) focusAfter.current = { key: restored.key, action: 'rotate' };
  }

  function toggle(key: string) {
    setSelected((set) => {
      const next = new Set(set);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }

  function clearAll() {
    setBeforeDelete(null);
    session.current++;
    revision.current++;
    jobs.current?.dispose();
    jobs.current = null;
    thumbQueue.current!.reset();
    visible.current.clear();
    revokeThumbs(thumbsRef.current);
    thumbsRef.current = new Map();
    clearResults();
    setThumbs(new Map());
    setDocs([]);
    setPages([]);
    setSelected(new Set());
    setExportError('');
    announce('Tout est effacé.');
  }

  function clearResults() {
    resultUrls.current.forEach((u) => URL.revokeObjectURL(u));
    resultUrls.current = [];
    resultsRef.current = [];
    setResults([]);
  }

  const ranges = mode === 'ranges' ? parseRanges(rangesText, pages.length) : null;
  const loading = docs.some((d) => d.status === 'chargement');
  const base = outputBase(pages, names);
  const plan = ranges && !ranges.ok ? [] : planOutputs(pages, (p) => info(p)?.rotation ?? 0, mode, base, ranges?.ok ? ranges.ranges : []);

  async function createPdfs() {
    if (plan.length === 0) return;
    // Nouvelle création : les résultats précédents et une archive en préparation ne valent plus.
    const startedAt = ++revision.current;
    setExporting(true);
    setExportError('');
    clearResults();
    const sources = sourcesInPlan.map((d) => ({ doc: d.id, file: d.file }));
    const res = await run<ExportResult>({ op: 'export', sources, outputs: plan, maxBytes: outputBudget(isAppleMobile()) });
    if (!mounted.current) return;
    setExporting(false);
    if (!res.ok) {
      setExportError(res.error);
      return;
    }
    // Fichier ajouté pendant la création (la zone de dépôt reste active) : résultat périmé, abandonné.
    if (revision.current !== startedAt) {
      setExportError('Les pages ont changé pendant la création : créez à nouveau le PDF.');
      return;
    }
    const items = res.value.files.map((file, i): FileItem => {
      const url = URL.createObjectURL(file);
      resultUrls.current.push(url);
      const count = plan[i]!.pages.length;
      return { id: nextResult.current++, file, status: 'ok', name: file.name, blob: file, url, detail: `${plural(count, 'page', 'pages')} · ${formatBytes(file.size)}` };
    });
    setResults(items);
    announce(items.length === 1 ? 'PDF prêt à télécharger.' : `${items.length} PDF prêts à télécharger.`);
  }

  async function downloadAll() {
    // Résultats courants, pas ceux du dernier affichage : une modification a pu les retirer entre-temps.
    const current = resultsRef.current;
    if (current.length === 0) return;
    const startedAt = { revision: revision.current, session: session.current };
    setZipping(true);
    try {
      const zip = await zipFiles(current.map((r) => ({ name: r.name!, blob: r.blob! })));
      if (!mounted.current) return;
      // Modification ou « Tout effacer » pendant la préparation : l'archive ne correspond plus, rien n'est téléchargé.
      if (revision.current !== startedAt.revision || session.current !== startedAt.session) {
        announce('Archive abandonnée : les pages ont changé pendant sa préparation.');
        return;
      }
      downloadBlob(zip, `${base}.zip`);
    } finally {
      if (mounted.current) setZipping(false);
    }
  }

  // Glisser-déposer à la souris ou au doigt, par la poignée de chaque page (événements pointeur).
  function onHandleDown(event: PointerEvent, key: string) {
    if (event.button !== 0 || exporting) return;
    event.preventDefault();
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    setDrag({ key, target: null, side: 'before' });
  }

  function onHandleMove(event: PointerEvent) {
    if (!drag) return;
    const tile = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-page-key]');
    // Défilement automatique près des bords : au toucher, la page ne défile plus pendant le glisser.
    if (event.clientY < 60) window.scrollBy(0, -12);
    else if (event.clientY > window.innerHeight - 60) window.scrollBy(0, 12);
    if (!tile) return;
    const rect = tile.getBoundingClientRect();
    const side = event.clientX < rect.left + rect.width / 2 ? 'before' : 'after';
    const target = tile.dataset.pageKey!;
    if (target !== drag.target || side !== drag.side) setDrag({ ...drag, target, side });
  }

  function onHandleUp() {
    if (!drag) return;
    const { key, target, side } = drag;
    setDrag(null);
    if (!target || target === key) return;
    const from = pages.findIndex((p) => p.key === key);
    const to = pages.findIndex((p) => p.key === target);
    movePage(key, dropIndex(from, to, side));
  }

  const order = docOrder(pages);
  const included = new Set(plan.flatMap((output) => output.pages.map((p) => p.doc)));
  const sourcesInPlan = docs.filter((doc) => included.has(doc.id));
  const attachmentCount = sourcesInPlan.reduce((count, doc) => count + (doc.attachments ?? 0), 0);
  const createLabel = plan.length > 1 ? `Créer ${plan.length} PDF` : 'Créer le PDF';

  return (
    <div class="tool pdfp">
      <Dropzone
        onFiles={addFiles}
        accept="application/pdf,.pdf"
        title="Déposez vos PDF ici"
        hint={budget ? `ou touchez pour choisir · jusqu'à ${megabytes(budget)} de PDF en entrée sur cet appareil` : 'ou touchez pour choisir'}
      />

      {budget !== null && isAppleMobile() && (
        <p class="hint">Sur iPhone et iPad, la mémoire disponible est réduite : le traitement occupe plusieurs fois la taille des fichiers, et de très gros PDF peuvent fermer l'onglet. Préférez un ordinateur pour eux.</p>
      )}

      <div class="visually-hidden" aria-live="polite" role="status">
        <p key={message.n}>{message.text}</p>
      </div>

      {docs.length > 0 && (
        <section class="pdfp-section" aria-labelledby="pdfp-files">
          <div class="pdfp-head">
            <h2 id="pdfp-files">Fichiers</h2>
            <button type="button" class="button" onClick={clearAll} disabled={exporting}>
              Tout effacer
            </button>
          </div>
          <ul class="file-list">
            {docs.map((doc) => {
              const position = order.indexOf(doc.id);
              return (
                <li key={doc.id} class={`file ${doc.status === 'chargement' ? 'cours' : doc.status}`} data-status={doc.status} data-doc-id={doc.id}>
                  <span class="thumb" aria-hidden="true" />
                  <div class="file-info">
                    <span class="file-name">{doc.file.name}</span>
                    <span class="file-detail">
                      {doc.status === 'chargement' && 'Lecture…'}
                      {doc.status === 'erreur' && doc.error}
                      {doc.status === 'ok' && `${plural(doc.pages!.length, 'page', 'pages')} · ${formatBytes(doc.file.size)}`}
                    </span>
                  </div>
                  {doc.status === 'ok' && order.length > 1 && (
                    <>
                      <button type="button" class="button pdfp-icon" data-action="up" onClick={() => moveDoc(doc, -1)} disabled={position <= 0 || exporting} aria-label={`Monter ${doc.file.name}`}>
                        ↑
                      </button>
                      <button type="button" class="button pdfp-icon" data-action="down" onClick={() => moveDoc(doc, 1)} disabled={position < 0 || position >= order.length - 1 || exporting} aria-label={`Descendre ${doc.file.name}`}>
                        ↓
                      </button>
                    </>
                  )}
                  <button type="button" class="button pdfp-icon" onClick={() => removeDoc(doc)} disabled={doc.status === 'chargement' || exporting} aria-label={`Retirer ${doc.file.name}`}>
                    ✕
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {pages.length > 0 && (
        <section class="pdfp-section" aria-labelledby="pdfp-pages">
          <div class="pdfp-head">
            <h2 id="pdfp-pages" tabIndex={-1}>
              {plural(pages.length, 'page', 'pages')}
              {selected.size > 0 && ` · ${plural(selected.size, 'sélectionnée', 'sélectionnées')}`}
            </h2>
          </div>
          <div class="pdfp-toolbar" role="toolbar" aria-label="Pages sélectionnées">
            <button type="button" class="button" onClick={() => setSelected(selected.size === pages.length ? new Set() : new Set(pages.map((p) => p.key)))}>
              {selected.size === pages.length ? 'Tout désélectionner' : 'Tout sélectionner'}
            </button>
            <button type="button" class="button" onClick={() => rotate(selected, -90)} disabled={selected.size === 0 || exporting}>
              ↺ Tourner à gauche
            </button>
            <button type="button" class="button" onClick={() => rotate(selected, 90)} disabled={selected.size === 0 || exporting}>
              ↻ Tourner à droite
            </button>
            <button type="button" class="button" onClick={() => remove(selected)} disabled={selected.size === 0 || selected.size === pages.length || exporting}>
              Supprimer la sélection
            </button>
          </div>
          <p class="hint">Glissez une page par sa poignée ⠿ pour la déplacer, ou utilisez les flèches ← → de chaque page.</p>
          <div class="pdfp-shortcuts">
            <a href="#pdfp-output">Aller à l’export</a>
            {beforeDelete && <button type="button" class="button" disabled={exporting} onClick={undoDelete}>Annuler la suppression</button>}
          </div>
          <ol class={`pdfp-grid${drag ? ' dragging' : ''}`} ref={grid}>
            {pages.map((page, i) => {
              const label = pageLabel(page, names);
              const thumb = thumbs.get(page.key);
              const isTarget = drag?.target === page.key && drag.key !== page.key;
              return (
                <li
                  key={page.key}
                  data-page-key={page.key}
                  class={`pdfp-page${selected.has(page.key) ? ' selected' : ''}${drag?.key === page.key ? ' dragged' : ''}${isTarget ? ` drop-${drag!.side}` : ''}`}
                >
                  <label class="pdfp-select">
                    <span class={`pdfp-thumb rot-${page.rotation}`}>
                      {thumb && thumb !== 'erreur' ? (
                        <img src={thumb.url} alt="" draggable={false} />
                      ) : (
                        <span class="pdfp-placeholder">{thumb === 'erreur' ? 'Aperçu indisponible' : ''}</span>
                      )}
                    </span>
                    <span class="pdfp-caption">
                      <input type="checkbox" checked={selected.has(page.key)} onChange={() => toggle(page.key)} aria-label={`Sélectionner la page ${i + 1} (${label})`} />
                      <span class="pdfp-number">{i + 1}</span>
                      <span class="pdfp-origin" aria-hidden="true">
                        {names.get(page.doc)} · p. {page.index + 1}
                      </span>
                    </span>
                  </label>
                  <div class="pdfp-actions">
                    <span
                      class="pdfp-handle"
                      aria-hidden="true"
                      title="Glisser pour déplacer"
                      onPointerDown={(e) => onHandleDown(e, page.key)}
                      onPointerMove={onHandleMove}
                      onPointerUp={onHandleUp}
                      onPointerCancel={() => setDrag(null)}
                    >
                      ⠿
                    </span>
                    <button type="button" class="pdfp-mini" data-action="before" onClick={() => movePage(page.key, i - 1, 'before')} disabled={i === 0 || exporting} aria-label={`Déplacer la page ${i + 1} (${label}) avant`}>
                      ←
                    </button>
                    <button type="button" class="pdfp-mini" data-action="after" onClick={() => movePage(page.key, i + 1, 'after')} disabled={i === pages.length - 1 || exporting} aria-label={`Déplacer la page ${i + 1} (${label}) après`}>
                      →
                    </button>
                    <button type="button" class="pdfp-mini" data-action="rotate" onClick={() => rotate(new Set([page.key]), 90)} disabled={exporting} aria-label={`Tourner la page ${i + 1} (${label}) vers la droite`}>
                      ↻
                    </button>
                    <button type="button" class="pdfp-mini" data-action="delete" onClick={() => remove(new Set([page.key]))} disabled={pages.length === 1 || exporting} aria-label={`Supprimer la page ${i + 1} (${label})`}>
                      ✕
                    </button>
                  </div>
                </li>
              );
            })}
          </ol>

          <fieldset id="pdfp-output" class="options pdfp-output" tabIndex={-1}>
            <legend class="option-label">Résultat</legend>
            <div class="segmented" role="radiogroup" aria-label="Résultat">
              {MODES.map((m) => (
                <label key={m.value} class={mode === m.value ? 'active' : ''}>
                  <input type="radio" name="pdfp-mode" value={m.value} checked={mode === m.value} onChange={() => {
                      setMode(m.value);
                      invalidate();
                    }} disabled={exporting} />
                  {m.label}
                </label>
              ))}
            </div>
            {mode === 'ranges' && (
              <label class="option pdfp-ranges">
                <span class="option-label">Plages de pages (numéros ci-dessus)</span>
                <input
                  type="text"
                  inputMode="text"
                  autoComplete="off"
                  placeholder={`par exemple 1-2, 3-${Math.max(3, pages.length)}`}
                  value={rangesText}
                  disabled={exporting}
                  onInput={(e) => {
                    setRangesText((e.target as HTMLInputElement).value);
                    invalidate();
                  }}
                  aria-invalid={ranges && !ranges.ok && rangesText.trim() !== '' ? 'true' : undefined}
                  aria-describedby="pdfp-ranges-help"
                />
                <span id="pdfp-ranges-help" class={`hint${ranges && !ranges.ok && rangesText.trim() !== '' ? ' pdfp-error' : ''}`}>
                  {ranges && !ranges.ok && rangesText.trim() !== '' ? ranges.error : 'Un PDF par plage : « 1-3, 5, 8- » donne trois fichiers.'}
                </span>
              </label>
            )}
          </fieldset>
          <div class="pdfp-notice" id="pdfp-notice">
            {attachmentCount > 0 && (
              <strong>{plural(attachmentCount, 'pièce jointe détectée', 'pièces jointes détectées')} dans les sources utilisées. </strong>
            )}
            {sourcesInPlan.some((doc) => doc.attachments === null) && <strong>Inventaire des pièces jointes incomplet. </strong>}
            Chaque extrait conserve les pièces jointes des documents dont il reprend des pages. Retirer une page ne garantit pas l’effacement de ses données.
          </div>
          <div class="pdfp-create">
            <button type="button" class="button primary" aria-describedby="pdfp-notice" onClick={createPdfs} disabled={plan.length === 0 || loading || exporting}>
              {exporting ? 'Création…' : createLabel}
            </button>
            {results.length > 0 && <a href="#pdfp-pages">Retour à l’éditeur</a>}
            {loading && <span class="hint">Lecture des fichiers en cours…</span>}
          </div>
          {exportError && (
            <p class="pdfp-error" role="alert">
              {exportError}
            </p>
          )}
        </section>
      )}

      <ResultList
        items={results}
        doneCount={results.length}
        busy={exporting}
        zipping={zipping}
        onDownloadAll={downloadAll}
        onClear={() => {
          // Une archive en préparation ne doit plus se télécharger.
          revision.current++;
          clearResults();
        }}
        doneLabel={results.length > 1 ? 'PDF créés' : 'PDF créé'}
      />
    </div>
  );
}

function revokeThumbs(thumbs: ReadonlyMap<string, Thumb>) {
  for (const thumb of thumbs.values()) if (thumb !== 'erreur') URL.revokeObjectURL(thumb.url);
}

function rank(order: number[], id: number): number {
  const i = order.indexOf(id);
  return i < 0 ? Infinity : i;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n > 1 ? many : one}`;
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function megabytes(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} Mo`;
}
