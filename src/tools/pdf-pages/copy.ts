import {
  PDFArray,
  PDFBool,
  PDFContext,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNull,
  PDFNumber,
  PDFObjectCopier,
  PDFPage,
  PDFRef,
  PDFStream,
  PDFString,
  degrees,
  type PDFObject,
} from '@cantoo/pdf-lib';
import { dropDeadLinks, resolveNamedDestinations } from './links';
import { checkPlanPages, effectiveMaxBytes, type OutputPlan } from './logic';

/**
 * Copie de pages.
 *
 * Toutes les pages d'une source passent par un seul copieur pdf-lib, avec ses calques : les objets partagés
 * (polices, images, calques) ne sont copiés qu'une fois. Avant la copie, sa table des objets déjà copiés est
 * préremplie : une référence vers une page gardée devient la page produite, une référence vers une autre page,
 * l'arbre des pages ou le catalogue devient null. Une page retirée n'est donc jamais recopiée, par aucun
 * chemin, et un lien vers une page gardée garde sa destination.
 *
 * Formulaires : le PDF produit n'en a pas. Avant la copie, chaque widget devient une annotation /Stamp non
 * interactive avec l'apparence de son état. Un PDF dont l'affichage du formulaire dépend du lecteur est refusé.
 * Pièces jointes du document (/Names /EmbeddedFiles) : copiées et fusionnées.
 */

const N = (name: string) => PDFName.of(name);
const OC_PROPERTIES = N('OCProperties');
const COPIER_BROKEN = 'pdf-lib : la neutralisation des références de pages ne fonctionne plus avec cette version. Export interrompu.';

export const FORM_REFUSED = "Ce PDF contient un formulaire dont l'affichage dépend du lecteur ; il ne peut pas être traité sans risque de perdre des valeurs.";

/** Table des objets copiés : entrées propres à une copie, puis table de base commune à toutes les copies d'une source. */
class LayeredMap<K, V> extends Map<K, V> {
  constructor(private readonly base: ReadonlyMap<K, V>) {
    super();
  }
  override get(key: K): V | undefined {
    return super.has(key) ? super.get(key) : this.base.get(key);
  }
  override has(key: K): boolean {
    return super.has(key) || this.base.has(key);
  }
}

/**
 * Fixe d'avance la copie de certaines références (pdf-lib n'expose pas cette option) : la table du copieur
 * est remplacée par une table à deux couches, `base` commune à la source et `entries` propre à cette copie.
 */
function presetCopies(copier: PDFObjectCopier, base: ReadonlyMap<PDFRef, PDFObject>, entries: Iterable<[PDFRef, PDFObject]>): void {
  const holder = copier as unknown as { traversedObjects?: unknown };
  if (!(holder.traversedObjects instanceof Map)) throw new Error(COPIER_BROKEN);
  const table = new LayeredMap<PDFObject, PDFObject>(base);
  try {
    holder.traversedObjects = table;
  } catch {
    throw new Error(COPIER_BROKEN);
  }
  if (holder.traversedObjects !== table) throw new Error(COPIER_BROKEN);
  for (const [ref, copy] of entries) table.set(ref, copy);
}

/**
 * Auto-test, à chaque copie : sur un mini document, une page citée par les ressources d'une autre doit être
 * remplacée par null et ne pas être copiée. Sinon (copieur de pdf-lib modifié), l'export échoue clairement.
 */
function checkNeutralization(): void {
  const src = PDFContext.create();
  const hidden = src.register(src.obj({ Type: 'Page' }));
  const kept = src.obj({ Type: 'Page', Resources: { Properties: { Lien: hidden } } });
  const dest = PDFContext.create();
  const copier = PDFObjectCopier.for(src, dest);
  presetCopies(copier, new Map([[hidden, PDFNull]]), []);
  const copy = copier.copy(kept);
  // PDFDict.get de pdf-lib renvoie undefined pour une valeur null : lecture brute des entrées.
  const child = (dict: PDFObject | undefined, key: string) => (dict instanceof PDFDict ? dict.entries().find(([k]) => k === N(key))?.[1] : undefined);
  const value = child(child(child(copy, 'Resources'), 'Properties'), 'Lien');
  if (value !== PDFNull || dest.enumerateIndirectObjects().length > 0) throw new Error(COPIER_BROKEN);
}

/**
 * Table de base d'une source, calculée une fois : catalogue, nœuds de l'arbre des pages, pages et champs de
 * formulaire (hors widgets) sont remplacés par null. Chaque copie n'y ajoute que ses propres pages.
 */
const baseTables = new WeakMap<PDFDocument, Map<PDFRef, PDFObject>>();
function baseTable(src: PDFDocument): Map<PDFRef, PDFObject> {
  const cached = baseTables.get(src);
  if (cached) return cached;
  const refs = new Set<PDFRef>();
  const add = (ref: PDFObject | undefined) => ref instanceof PDFRef && refs.add(ref);
  add(src.context.trailerInfo.Root);
  for (const [ref, object] of src.context.enumerateIndirectObjects()) {
    const type = object instanceof PDFDict ? object.get(N('Type')) : undefined;
    if (type === N('Page') || type === N('Pages')) add(ref);
  }
  // Pages et nœuds sans /Type : parcours de l'arbre depuis le catalogue.
  const stack: PDFObject[] = [src.catalog.get(N('Pages'))!];
  const seen = new Set<PDFObject>();
  while (stack.length) {
    const ref = stack.pop()!;
    if (seen.has(ref)) continue;
    seen.add(ref);
    add(ref);
    const kids = src.context.lookupMaybe(src.context.lookupMaybe(ref, PDFDict)?.get(N('Kids')), PDFArray);
    if (kids) for (const item of kids.asArray()) stack.push(item);
  }
  for (const page of src.getPages()) add(page.ref);
  const table = new Map<PDFRef, PDFObject>([...refs].map((ref) => [ref, PDFNull]));
  baseTables.set(src, table);
  return table;
}

const isWidget = (doc: PDFDocument, annot: PDFObject | undefined) => annot instanceof PDFDict && doc.context.lookup(annot.get(N('Subtype'))) === N('Widget');

/** Widgets des pages d'un document. */
function widgets(doc: PDFDocument): PDFDict[] {
  return doc.getPages().flatMap((page) => (page.node.Annots()?.asArray() ?? []).map((entry) => doc.context.lookup(entry)).filter((a): a is PDFDict => isWidget(doc, a)));
}

/** Apparence normale d'un widget pour son état courant (/AS) : sa valeur d'origine (référence) et son flux. */
function stateAppearance(doc: PDFDocument, widget: PDFDict): { entry: PDFObject; stream: PDFStream } | undefined {
  const { context } = doc;
  const raw = context.lookupMaybe(widget.get(N('AP')), PDFDict)?.get(N('N'));
  const normal = context.lookup(raw);
  const state = context.lookup(widget.get(N('AS')));
  const entry = normal instanceof PDFStream ? raw : normal instanceof PDFDict && state instanceof PDFName ? normal.get(state) : undefined;
  const stream = context.lookup(entry);
  return entry && stream instanceof PDFStream ? { entry, stream } : undefined;
}

const HIDDEN = 2;
const PRINT = 4;
const NO_VIEW = 32;
const READ_ONLY = 64;

/**
 * Refus avant traitement d'un formulaire dont l'affichage dépend du lecteur : données XFA, /NeedAppearances
 * vrai, ou widget visible à l'écran ou à l'impression (ni Hidden, ni NoView sans Print) sans apparence pour
 * son état courant, y compris une case décochée sans apparence /Off (que certains lecteurs dessinent).
 */
function checkForm(doc: PDFDocument): void {
  const { context } = doc;
  const acroForm = context.lookupMaybe(doc.catalog.get(N('AcroForm')), PDFDict);
  if (acroForm?.has(N('XFA')) || context.lookup(acroForm?.get(N('NeedAppearances'))) === PDFBool.True) throw new Error(FORM_REFUSED);
  for (const widget of widgets(doc)) {
    const raw = context.lookup(widget.get(N('F')));
    const flags = raw instanceof PDFNumber ? raw.asNumber() : 0;
    if (flags & HIDDEN || (flags & NO_VIEW && !(flags & PRINT))) continue;
    if (stateAppearance(doc, widget)) continue;
    throw new Error(FORM_REFUSED);
  }
}

/**
 * Une apparence sans ressources propres pour une police s'appuie sur celles de la page (héritées) puis sur
 * /AcroForm /DR, qui ne sera pas copié. S'il manque dans ses ressources des polices de ces deux sources,
 * renvoie une copie du flux (même contenu, mêmes entrées) dont les ressources, copiées, sont complétées. Le
 * flux d'origine n'est jamais modifié : il peut servir ailleurs (contenu d'une autre page, autre widget).
 */
function withApplicableFonts(doc: PDFDocument, appearance: PDFStream, ...sources: Array<PDFDict | undefined>): PDFStream | undefined {
  const { context } = doc;
  const resources = context.lookupMaybe(appearance.dict.get(N('Resources')), PDFDict);
  const fonts = context.lookupMaybe(resources?.get(N('Font')), PDFDict);
  const missing = new Map<PDFName, PDFObject>();
  for (const source of sources) for (const [name, font] of source?.entries() ?? []) if (!fonts?.has(name) && !missing.has(name)) missing.set(name, font);
  if (missing.size === 0) return undefined;
  const copy = appearance.clone(context);
  const completedFonts = fonts ? fonts.clone(context) : context.obj({});
  for (const [name, font] of missing) completedFonts.set(name, font);
  const completed = resources ? resources.clone(context) : context.obj({});
  completed.set(N('Font'), completedFonts);
  copy.dict.set(N('Resources'), completed);
  return copy;
}

/**
 * Sur la source, avant toute copie : chaque widget devient une annotation /Stamp non interactive avec
 * l'apparence de son état (seule, en /N, par sa référence d'origine ou une copie complétée en polices), son /Rect, son /F sans ReadOnly et son
 * /OC. Un widget sans apparence pour son état n'était pas dessiné (masqué, ou non affiché ni imprimé) : il est
 * retiré.
 */
function widgetsToStamps(doc: PDFDocument): void {
  const { context } = doc;
  const acroForm = context.lookupMaybe(doc.catalog.get(N('AcroForm')), PDFDict);
  const formFonts = context.lookupMaybe(context.lookupMaybe(acroForm?.get(N('DR')), PDFDict)?.get(N('Font')), PDFDict);
  for (const page of doc.getPages()) {
    const annots = page.node.Annots();
    if (!annots) continue;
    const pageFonts = context.lookupMaybe(page.node.Resources()?.get(N('Font')), PDFDict);
    const kept: PDFObject[] = [];
    for (const entry of annots.asArray()) {
      const widget = context.lookup(entry);
      if (!isWidget(doc, widget)) {
        kept.push(entry);
        continue;
      }
      const dict = widget as PDFDict;
      const appearance = stateAppearance(doc, dict);
      if (!appearance) continue;
      // /AP /N doit être un objet indirect : la copie complétée en polices, sinon la référence d'origine (ou le
      // flux enregistré s'il était direct).
      const completed = withApplicableFonts(doc, appearance.stream, pageFonts, formFonts);
      const normal = completed ? context.register(completed) : appearance.entry instanceof PDFRef ? appearance.entry : context.register(appearance.stream);
      const flags = context.lookup(dict.get(N('F')));
      const stamp = context.obj({ Type: 'Annot', Subtype: 'Stamp', Rect: dict.get(N('Rect')) ?? context.obj([0, 0, 0, 0]), AP: { N: normal } });
      if (flags instanceof PDFNumber) stamp.set(N('F'), PDFNumber.of(flags.asNumber() & ~READ_ONLY));
      for (const key of ['OC', 'P']) if (dict.has(N(key))) stamp.set(N(key), dict.get(N(key))!);
      if (entry instanceof PDFRef) {
        context.assign(entry, stamp);
        kept.push(entry);
      } else {
        kept.push(stamp);
      }
    }
    if (kept.length === 0) page.node.delete(N('Annots'));
    else page.node.set(N('Annots'), context.obj(kept));
  }
}

/** Pièces jointes du document : couples (nom, spécification de fichier) de l'arbre /Names /EmbeddedFiles. */
function attachments(doc: PDFDocument): Array<[string, PDFObject]> {
  const { context } = doc;
  const root = context.lookupMaybe(context.lookupMaybe(doc.catalog.get(N('Names')), PDFDict)?.get(N('EmbeddedFiles')), PDFDict);
  const found: Array<[string, PDFObject]> = [];
  const visited = new Set<PDFDict>();
  const stack = root ? [root] : [];
  while (stack.length) {
    const node = stack.pop()!;
    if (visited.has(node)) continue;
    visited.add(node);
    const pairs = context.lookupMaybe(node.get(N('Names')), PDFArray);
    for (let i = 0; pairs && i + 1 < pairs.size(); i += 2) {
      const key = context.lookup(pairs.get(i));
      if (key instanceof PDFString || key instanceof PDFHexString) found.push([key.decodeText(), pairs.get(i + 1)]);
    }
    for (const kid of context.lookupMaybe(node.get(N('Kids')), PDFArray)?.asArray() ?? []) {
      const dict = context.lookup(kid);
      if (dict instanceof PDFDict) stack.push(dict);
    }
  }
  return found;
}

/** Suffixe (« _2 ») inséré avant l'extension d'un nom. */
function withSuffix(name: string, suffix: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)}${suffix}${name.slice(dot)}` : `${name}${suffix}`;
}

/**
 * Écrit dans le PDF produit l'arbre des pièces jointes, à plat et trié. Les spécifications de fichier ne sont pas
 * modifiées ; seule la clé de l'arbre, qui doit être unique, reçoit un suffixe si elle est déjà prise.
 */
function writeAttachments(out: PDFDocument, files: Array<[string, PDFObject]>): void {
  if (files.length === 0) return;
  const taken = new Set<string>();
  const named = files.map(([name, spec]): [string, PDFObject] => {
    let unique = name;
    for (let n = 2; taken.has(unique); n++) unique = withSuffix(name, `_${n}`);
    taken.add(unique);
    return [unique, spec];
  });
  named.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const pairs = named.flatMap(([name, spec]) => [PDFHexString.fromText(name), spec]);
  out.catalog.set(N('Names'), out.context.obj({ EmbeddedFiles: out.context.register(out.context.obj({ Names: pairs })) }));
}

interface CopiedSource {
  pages: PDFPage[];
  /** Propriétés de calques de la source, copiées (absentes si elle n'en a pas). */
  layers?: PDFDict;
  /** Pièces jointes du document source, copiées. */
  attachments: Array<[string, PDFObject]>;
}

/** Copie des pages d'une source (index dans la source), avec ses calques. */
export function copySource(out: PDFDocument, src: PDFDocument, indices: number[]): CopiedSource {
  checkNeutralization();
  const copier = PDFObjectCopier.for(src.context, out.context);
  const srcPages = indices.map((i) => src.getPages()[i]!);
  const pageRefs = new Map(srcPages.map((page) => [page.ref, out.context.nextRef()]));
  presetCopies(copier, baseTable(src), pageRefs);
  const pages = srcPages.map((page) => {
    const ref = pageRefs.get(page.ref)!;
    const node = copier.copy(page.node);
    out.context.assign(ref, node);
    return PDFPage.of(node, ref, out);
  });
  const layers = src.context.lookupMaybe(src.catalog.get(OC_PROPERTIES), PDFDict);
  return {
    pages,
    layers: layers ? copier.copy(layers) : undefined,
    attachments: attachments(src).map(([name, spec]) => [name, copier.copy(spec)]),
  };
}

/**
 * Écrit dans le PDF produit les calques de ses documents sources. Plusieurs sources : listes de calques
 * mises bout à bout ; l'état initial de chaque calque (/ON, /OFF, y compris un /BaseState /OFF converti en
 * liste explicite ; un calque présent dans les deux listes reste masqué), l'ordre d'affichage (/Order), les groupes exclusifs (/RBGroups), les calques verrouillés
 * (/Locked) et les règles d'impression ou d'export (/AS) sont conservés. Les configurations
 * secondaires (/Configs) ne sont pas reprises.
 */
export function writeLayers(out: PDFDocument, sources: PDFDict[]): void {
  if (sources.length === 0) return;
  const { context } = out;
  const list = (value: PDFObject | undefined): PDFObject[] => context.lookupMaybe(value, PDFArray)?.asArray() ?? [];
  const merged = { OCGs: [] as PDFObject[], ON: [] as PDFObject[], OFF: [] as PDFObject[], Order: [] as PDFObject[], RBGroups: [] as PDFObject[], Locked: [] as PDFObject[], AS: [] as PDFObject[] };
  for (const properties of sources) {
    const ocgs = list(properties.get(N('OCGs')));
    const config = context.lookupMaybe(properties.get(N('D')), PDFDict);
    const on = list(config?.get(N('ON')));
    const off = list(config?.get(N('OFF')));
    for (const item of ocgs) merged.OCGs.push(item);
    for (const item of on) merged.ON.push(item);
    for (const item of off) merged.OFF.push(item);
    // /BaseState peut être une référence indirecte vers le nom.
    if (context.lookup(config?.get(N('BaseState'))) === N('OFF')) {
      // Le PDF produit part de /BaseState /ON : les calques non listés dans /ON sont mis dans /OFF.
      const onKeys = new Set(on.map(String));
      for (const item of ocgs.filter((ocg) => !onKeys.has(String(ocg)))) merged.OFF.push(item);
    }
    for (const key of ['Order', 'RBGroups', 'Locked', 'AS'] as const) for (const item of list(config?.get(PDFName.of(key)))) merged[key].push(item);
  }
  const unique = (items: PDFObject[]) => [...new Map(items.map((item) => [String(item), item])).values()];
  // Calque présent dans /ON et dans /OFF : /OFF l'emporte (comme PDF.js), le calque reste masqué.
  const offKeys = new Set(merged.OFF.map(String));
  merged.ON = merged.ON.filter((ocg) => !offKeys.has(String(ocg)));
  const config: Record<string, PDFObject> = { BaseState: N('ON') };
  for (const key of ['ON', 'OFF', 'Locked'] as const) if (merged[key].length) config[key] = context.obj(unique(merged[key]));
  for (const key of ['Order', 'RBGroups', 'AS'] as const) if (merged[key].length) config[key] = context.obj(merged[key]);
  out.catalog.set(OC_PROPERTIES, context.register(context.obj({ OCGs: unique(merged.OCGs), D: context.obj(config) })));
}

/**
 * Charge un document source, le refuse si son formulaire s'affiche selon le lecteur, puis le prépare à la copie
 * de ses pages (voir links.ts).
 */
export async function loadSource(bytes: ArrayBuffer | Uint8Array): Promise<PDFDocument> {
  const src = await PDFDocument.load(bytes, { updateMetadata: false });
  checkForm(src);
  resolveNamedDestinations(src);
  widgetsToStamps(src);
  return src;
}

/** Message d'arrêt quand les PDF produits dépassent le plafond (en octets). */
export const outputTooLarge = (maxBytes: number) =>
  `Les fichiers produits dépasseraient ${Math.round(maxBytes / (1024 * 1024))} Mo (les pièces jointes du document sont recopiées dans chaque PDF). Découpez en moins de parties.`;

/**
 * Écrit les PDF d'un plan, l'un après l'autre, en sommant leurs octets (les pièces jointes du document sont
 * recopiées dans chaque PDF). Au-delà de `maxBytes` (plafond le plus bas si la valeur n'est pas utilisable),
 * arrêt avec un message clair, sans rien garder de ce qui a été produit.
 */
export async function buildPdfs(sources: ReadonlyMap<number, PDFDocument>, outputs: Array<{ pages: OutputPlan['pages'] }>, maxBytes: number): Promise<Uint8Array[]> {
  const limit = effectiveMaxBytes(maxBytes);
  const produced: Uint8Array[] = [];
  let total = 0;
  for (const output of outputs) {
    const bytes = await buildPdf(sources, output.pages);
    total += bytes.byteLength;
    if (total > limit) throw new Error(outputTooLarge(limit));
    produced.push(bytes);
  }
  return produced;
}

/** Écrit un PDF avec les pages demandées, dans l'ordre, avec leur rotation, leurs calques et leurs liens internes. */
export async function buildPdf(sources: ReadonlyMap<number, PDFDocument>, pages: OutputPlan['pages']): Promise<Uint8Array> {
  checkPlanPages(pages);
  const out = await PDFDocument.create();
  const copies = new Map<string, PDFPage>();
  const layers: PDFDict[] = [];
  const files: Array<[string, PDFObject]> = [];
  for (const [doc, src] of sources) {
    const indices = [...new Set(pages.filter((p) => p.doc === doc).map((p) => p.index))];
    if (indices.length === 0) continue;
    const copied = copySource(out, src, indices);
    indices.forEach((index, i) => copies.set(`${doc}:${index}`, copied.pages[i]!));
    if (copied.layers) layers.push(copied.layers);
    for (const item of copied.attachments) files.push(item);
  }
  writeLayers(out, layers);
  writeAttachments(out, files);
  for (const { doc, index, rotation } of pages) {
    const page = copies.get(`${doc}:${index}`)!;
    page.setRotation(degrees(rotation));
    out.addPage(page);
  }
  dropDeadLinks(out);
  pruneUnreachable(out);
  return out.save();
}

/**
 * Retire du PDF produit les objets que plus rien ne référence. pdf-lib enregistre tous les objets copiés,
 * même ceux que la suite du traitement a détachés (action retirée d'une chaîne /Next, par exemple).
 */
function pruneUnreachable(out: PDFDocument): void {
  const { context } = out;
  const reached = new Set<PDFRef>();
  const stack: PDFObject[] = [context.trailerInfo.Root, context.trailerInfo.Info].filter((o): o is PDFObject => !!o);
  const seen = new Set<PDFObject>();
  while (stack.length) {
    const object = stack.pop()!;
    if (seen.has(object)) continue;
    seen.add(object);
    if (object instanceof PDFRef) {
      reached.add(object);
      const target = context.lookup(object);
      if (target) stack.push(target);
    } else if (object instanceof PDFDict) {
      for (const item of object.values()) stack.push(item);
    } else if (object instanceof PDFArray) {
      for (const item of object.asArray()) stack.push(item);
    } else if (object instanceof PDFStream) {
      for (const item of object.dict.values()) stack.push(item);
    }
  }
  for (const [ref] of context.enumerateIndirectObjects()) if (!reached.has(ref)) context.delete(ref);
}
