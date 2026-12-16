import { PDFArray, PDFDict, PDFHexString, PDFName, PDFRef, PDFString, type PDFDocument, type PDFObject } from '@cantoo/pdf-lib';

/**
 * Liens internes.
 *
 * La copie (copy.ts) remplace chaque référence vers une page source par la page produite qui lui correspond,
 * ou par null si la page n'est pas dans ce PDF : une destination vers une page absente devient [null …], et un
 * lecteur ne fait rien sur une telle étape. Il reste deux choses à faire :
 *   - avant la copie, sur la source (resolveNamedDestinations) : les destinations nommées des actions GoTo
 *     accessibles depuis les annotations sont remplacées par leur tableau explicite, car le catalogue qui
 *     définit les noms n'est pas copié ;
 *   - après la copie (dropDeadLinks) : un lien dont la destination directe vise une page absente est retiré.
 * Rien d'autre n'est modifié : chaînes /Next, types d'action, scripts et annotations restent tels quels.
 */

const N = (name: string) => PDFName.of(name);
const KEY = { subtype: N('Subtype'), link: N('Link'), dest: N('Dest'), a: N('A'), s: N('S'), goTo: N('GoTo'), d: N('D'), next: N('Next') };

/** Destinations nommées : noms PDF du dictionnaire /Dests du catalogue, chaînes de l'arbre /Names /Dests. */
interface NamedDestinations {
  names: Map<string, PDFArray>;
  strings: Map<string, PDFArray>;
}

/** Index construit une fois par document ; l'arbre est parcouru sans récursion, chaque nœud une seule fois. */
function namedDestinations(doc: PDFDocument): NamedDestinations {
  const { context, catalog } = doc;
  const asArray = (value: PDFObject | undefined) => {
    const resolved = context.lookup(value);
    if (resolved instanceof PDFArray) return resolved;
    if (resolved instanceof PDFDict) return context.lookupMaybe(resolved.get(KEY.d), PDFArray);
    return undefined;
  };
  const index: NamedDestinations = { names: new Map(), strings: new Map() };
  for (const [key, value] of context.lookupMaybe(catalog.get(N('Dests')), PDFDict)?.entries() ?? []) {
    const dest = asArray(value);
    if (dest) index.names.set(key.decodeText(), dest);
  }
  const root = context.lookupMaybe(context.lookupMaybe(catalog.get(N('Names')), PDFDict)?.get(N('Dests')), PDFDict);
  const visited = new Set<PDFDict>();
  const stack = root ? [root] : [];
  while (stack.length) {
    const node = stack.pop()!;
    if (visited.has(node)) continue;
    visited.add(node);
    const pairs = context.lookupMaybe(node.get(N('Names')), PDFArray);
    for (let i = 0; pairs && i + 1 < pairs.size(); i += 2) {
      const key = context.lookup(pairs.get(i));
      const dest = asArray(pairs.get(i + 1));
      if ((key instanceof PDFString || key instanceof PDFHexString) && dest && !index.strings.has(key.decodeText())) index.strings.set(key.decodeText(), dest);
    }
    const kids = context.lookupMaybe(node.get(N('Kids')), PDFArray);
    for (let i = (kids?.size() ?? 0) - 1; kids && i >= 0; i--) {
      const kid = context.lookup(kids.get(i));
      if (kid instanceof PDFDict) stack.push(kid);
    }
  }
  return index;
}

/**
 * Chaînes d'actions : graphe dont les nœuds sont les actions et les tableaux /Next. Un tableau partagé par
 * plusieurs actions est un seul nœud, parcouru une fois.
 */
type ChainNode = PDFDict | PDFArray;

/** Successeurs d'un nœud : le /Next d'une action, ou les entrées d'un tableau /Next. */
function successors(doc: PDFDocument, node: ChainNode): ChainNode[] {
  const values = node instanceof PDFArray ? node.asArray() : [node.get(KEY.next)];
  return values.flatMap((value) => {
    const resolved = doc.context.lookup(value);
    return resolved instanceof PDFDict || (resolved instanceof PDFArray && node instanceof PDFDict) ? [resolved] : [];
  });
}

/** Actions qu'une annotation peut déclencher : /A et toutes les entrées de /AA. */
function annotationActions(doc: PDFDocument, annot: PDFDict): PDFDict[] {
  const triggers = doc.context.lookupMaybe(annot.get(N('AA')), PDFDict);
  return [annot.get(KEY.a), ...(triggers?.values() ?? [])].map((value) => doc.context.lookup(value)).filter((a): a is PDFDict => a instanceof PDFDict);
}

/** Annotations des pages d'un document. */
function annotations(doc: PDFDocument): PDFDict[] {
  return doc.getPages().flatMap((page) => (page.node.Annots()?.asArray() ?? []).map((entry) => doc.context.lookup(entry)).filter((a): a is PDFDict => a instanceof PDFDict));
}

/** Actions de départ copiées avec les pages : celles des annotations, et les /AA des pages (/O, /C). */
function rootActions(doc: PDFDocument): PDFDict[] {
  const pageActions = doc.getPages().flatMap((page) => doc.context.lookupMaybe(page.node.get(N('AA')), PDFDict)?.values() ?? []);
  return [...annotations(doc).flatMap((annot) => annotationActions(doc, annot)), ...pageActions.map((value) => doc.context.lookup(value)).filter((a): a is PDFDict => a instanceof PDFDict)];
}

const isGoTo = (doc: PDFDocument, action: PDFDict) => doc.context.lookup(action.get(KEY.s)) === KEY.goTo;

/**
 * Sur la source, avant toute copie : destinations nommées de /Dest et des actions GoTo accessibles depuis les
 * annotations (/A, toutes les entrées de /AA) et depuis les /AA des pages, /Next à toute profondeur, remplacées
 * par une copie de leur tableau
 * explicite. Un nom PDF se cherche d'abord dans /Dests, une chaîne d'abord dans l'arbre /Names. Un nom
 * introuvable reste tel quel. Parcours linéaire, chaque action une fois.
 */
export function resolveNamedDestinations(doc: PDFDocument): void {
  let index: NamedDestinations | undefined;
  const explicit = (holder: PDFDict, key: PDFName) => {
    const value = doc.context.lookup(holder.get(key));
    if (!(value instanceof PDFName || value instanceof PDFString || value instanceof PDFHexString)) return;
    index ??= namedDestinations(doc);
    // Selon le type : nom PDF dans /Dests, chaîne dans /Names. Repli sur l'autre index si le nom y manque
    // (fichiers non conformes, que les lecteurs acceptent).
    const [first, second] = value instanceof PDFName ? [index.names, index.strings] : [index.strings, index.names];
    const dest = first.get(value.decodeText()) ?? second.get(value.decodeText());
    if (dest) holder.set(key, doc.context.obj(dest.asArray()));
  };
  const visited = new Set<ChainNode>();
  for (const annot of annotations(doc)) if (annot.has(KEY.dest)) explicit(annot, KEY.dest);
  const stack: ChainNode[] = rootActions(doc);
  while (stack.length) {
    const node = stack.pop()!;
    if (visited.has(node)) continue;
    visited.add(node);
    if (node instanceof PDFDict && isGoTo(doc, node)) explicit(node, KEY.d);
    for (const item of successors(doc, node)) stack.push(item);
  }
}

/**
 * Sur le PDF produit : un lien dont la destination directe (/Dest, ou /A GoTo sans /Next) vise une page absente
 * (null après la copie, ou nom introuvable) est retiré. Les autres étapes vers une page absente restent : le
 * lecteur ne fait rien sur une destination [null …].
 */
export function dropDeadLinks(out: PDFDocument): void {
  const { context } = out;
  const dead = (value: PDFObject | undefined) => {
    const dest = context.lookup(value);
    return !(dest instanceof PDFArray) || !(dest.get(0) instanceof PDFRef);
  };
  for (const page of out.getPages()) {
    const list = page.node.Annots()?.asArray() ?? [];
    const kept = list.filter((entry) => {
      const annot = context.lookup(entry);
      if (!(annot instanceof PDFDict) || context.lookup(annot.get(KEY.subtype)) !== KEY.link) return true;
      if (annot.has(KEY.dest)) return !dead(annot.get(KEY.dest));
      const action = context.lookup(annot.get(KEY.a));
      return !(action instanceof PDFDict && isGoTo(out, action) && !action.has(KEY.next) && dead(action.get(KEY.d)));
    });
    if (kept.length === list.length) continue;
    if (kept.length === 0) page.node.delete(N('Annots'));
    else page.node.set(N('Annots'), context.obj(kept));
  }
}

/** Objets /Type /Page du document qui ne sont pas dans son arbre de pages (doit rester vide). */
export function orphanPages(doc: PDFDocument): number {
  const inTree = new Set(doc.getPages().map((p) => p.node));
  return doc.context
    .enumerateIndirectObjects()
    .filter(([, obj]) => obj instanceof PDFDict && obj.get(N('Type')) === N('Page') && !inTree.has(obj as never)).length;
}
