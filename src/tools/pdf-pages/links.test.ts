import { readFileSync } from 'node:fs';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNull, PDFRawStream, PDFRef, PDFStream, PDFString, decodePDFRawStream } from '@cantoo/pdf-lib';
import { describe, expect, it } from 'vitest';
import { buildPdf, loadSource } from './copy';
import { orphanPages } from './links';

// Fixtures de scripts/make-pdf-pages-fixtures.mjs :
// pdf-pages-liens.pdf : page 1 avec un lien direct vers la page 3, un lien GoTo vers la page 2 et un lien vers
//   la destination nommée « chapitre3 » ; page 2 avec une note ; signets.
// pdf-pages-pieges.pdf : page 1 avec un GoTo page 2 suivi (/Next) d'un GoTo page 3, deux liens partageant une
//   action GoTo indirecte vers la page 2, un lien JavaScript ; page 2 avec un widget de champ dont l'autre
//   widget est en page 4, une action /AA JavaScript, une pièce jointe.

/** Exporte les pages `keep` (index d'origine) d'une fixture et relit le PDF produit, comme un lecteur. */
async function exportPages(fixture: string, keep: number[]) {
  const src = await loadSource(readFileSync(`fixtures/${fixture}`));
  const bytes = await buildPdf(new Map([[1, src]]), keep.map((index) => ({ doc: 1, index, rotation: 0 })));
  return PDFDocument.load(bytes);
}

const name = (n: string) => PDFName.of(n);

function annots(doc: PDFDocument, pageIndex: number): PDFDict[] {
  return (doc.getPage(pageIndex).node.Annots()?.asArray() ?? []).map((entry) => doc.context.lookup(entry, PDFDict));
}

/** Page visée par chaque lien de la page (numéro dans le PDF produit, à partir de 1), null si aucune. */
function linkTargets(doc: PDFDocument, pageIndex: number): Array<number | null> {
  const refs = doc.getPages().map((p) => p.ref.toString());
  return annots(doc, pageIndex)
    .filter((annot) => annot.get(name('Subtype')) === name('Link'))
    .map((annot) => {
      const action = doc.context.lookupMaybe(annot.get(name('A')), PDFDict);
      const dest = doc.context.lookupMaybe(annot.get(name('Dest')) ?? action?.get(name('D')), PDFArray);
      const target = dest?.get(0);
      return target instanceof PDFRef ? refs.indexOf(target.toString()) + 1 || null : null;
    });
}

/** Tous les objets du fichier, avec un prédicat. */
function count(doc: PDFDocument, test: (dict: PDFDict) => boolean): number {
  return doc.context.enumerateIndirectObjects().filter(([, obj]) => {
    const dict = obj instanceof PDFStream ? obj.dict : obj;
    return dict instanceof PDFDict && test(dict);
  }).length;
}

describe('liens internes à la copie de pages', () => {
  it.each([
    ['pdf-pages-liens.pdf', [0]],
    ['pdf-pages-pieges.pdf', [0, 1]],
  ])('sans traitement, pdf-lib copie des pages écartées hors de l’arbre (constat, %s)', async (fixture, keep) => {
    const src = await PDFDocument.load(readFileSync(`fixtures/${fixture}`));
    const out = await PDFDocument.create();
    for (const page of await out.copyPages(src, keep)) out.addPage(page);
    expect(orphanPages(out)).toBeGreaterThan(0);
  });

  it('tous les liens gardés quand les pages visées sont présentes, réordonnées', async () => {
    const saved = await exportPages('pdf-pages-liens.pdf', [2, 0, 1]);
    expect(orphanPages(saved)).toBe(0);
    // Page 1 d'origine, désormais 2e : direct vers L3 (1re), GoTo vers L2 (3e), nommé vers L3 (1re).
    expect(linkTargets(saved, 1)).toEqual([1, 3, 1]);
  });

  it('les liens vers une page absente sont retirés, sans copie de page orpheline', async () => {
    const saved = await exportPages('pdf-pages-liens.pdf', [0, 1]);
    expect(orphanPages(saved)).toBe(0);
    expect(linkTargets(saved, 0)).toEqual([2]);
  });

  it('la note de la page 2 est conservée', async () => {
    const saved = await exportPages('pdf-pages-liens.pdf', [1]);
    expect(annots(saved, 0).map((a) => a.get(name('Subtype')))).toEqual([name('Text')]);
    expect(orphanPages(saved)).toBe(0);
  });

  it('les signets ne sont pas repris', async () => {
    const saved = await exportPages('pdf-pages-liens.pdf', [0, 1, 2]);
    expect(saved.catalog.get(name('Outlines'))).toBeUndefined();
  });
});

describe('cas limites (pdf-pages-pieges.pdf)', () => {
  it('chaîne /Next : la suite vers une page écartée reste, avec une destination [null …], sans page hors de l’arbre', async () => {
    const saved = await exportPages('pdf-pages-pieges.pdf', [0, 1]);
    expect(orphanPages(saved)).toBe(0);
    const first = saved.context.lookup(annots(saved, 0)[0]!.get(name('A')), PDFDict);
    const next = saved.context.lookup(first.get(name('Next')), PDFDict);
    expect(saved.context.lookup(next.get(name('D')), PDFArray).get(0)).toBe(PDFNull);
    expect(linkTargets(saved, 0)[0]).toBe(2);
  });
  it('chaîne /Next gardée et rattachée quand sa page est présente', async () => {
    const saved = await exportPages('pdf-pages-pieges.pdf', [0, 1, 2]);
    const first = saved.context.lookup(annots(saved, 0)[0]!.get(name('A')), PDFDict);
    const next = saved.context.lookup(first.get(name('Next')), PDFDict);
    const dest = saved.context.lookup(next.get(name('D')), PDFArray);
    expect(dest.get(0)).toBe(saved.getPage(2).ref);
  });

  it('une action GoTo partagée par deux liens est rattachée pour les deux', async () => {
    const saved = await exportPages('pdf-pages-pieges.pdf', [0, 1]);
    // Liens 2 et 3 : même action, vers la page 2. Lien 4 : JavaScript retiré, il ne mène nulle part.
    // Lien 5 : GoTo vers la page 2. Lien 6 : GoToR, vers un autre fichier.
    expect(linkTargets(saved, 0)).toEqual([2, 2, 2, null, 2, null]);
  });

  it('chaîne /Next qui contient deux fois le même GoTo vers une page écartée : chaîne intacte', async () => {
    const saved = await exportPages('pdf-pages-pieges.pdf', [0, 1]);
    const action = saved.context.lookup(annots(saved, 0)[4]!.get(name('A')), PDFDict);
    expect(saved.context.lookup(action.get(name('Next')), PDFArray).size()).toBe(2);
    expect(linkTargets(saved, 0)[4]).toBe(2);
  });
  it('une page écartée citée par les ressources d’une page gardée n’est pas copiée', async () => {
    const saved = await exportPages('pdf-pages-pieges.pdf', [0]);
    expect(saved.getPage(0).node.Resources()!.has(name('Properties'))).toBe(true);
    expect(orphanPages(saved)).toBe(0);
    expect(count(saved, (d) => d.get(name('Type')) === name('Page'))).toBe(1);
  });

  it('ressources héritées de l’arbre des pages : gardées pour l’affichage, sans la page qu’elles citent', async () => {
    const saved = await exportPages('pdf-pages-pieges.pdf', [2]);
    expect(saved.getPage(0).node.Resources()!.has(name('Font'))).toBe(true);
    expect(orphanPages(saved)).toBe(0);
    expect(count(saved, (d) => d.get(name('Type')) === name('Page'))).toBe(1);
  });

  it('un calque qui cite une page écartée ne la fait pas copier', async () => {
    const saved = await exportPages('pdf-pages-pieges.pdf', [1]);
    expect(saved.catalog.has(name('OCProperties'))).toBe(true);
    expect(orphanPages(saved)).toBe(0);
  });

});

describe('destinations nommées', () => {
  it('arbre /Names cyclique (nœud deux fois dans ses propres /Kids) et nom absent : préparation rapide', async () => {
    const doc = await PDFDocument.create();
    doc.addPage();
    const page = doc.addPage();
    const ctx = doc.context;
    const node = ctx.nextRef();
    ctx.assign(node, ctx.obj({ Kids: [node, node] }));
    doc.catalog.set(name('Names'), ctx.obj({ Dests: node }));
    page.node.set(name('Annots'), ctx.obj([ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 10, 10], Dest: PDFString.of('absent') })]));
    const bytes = await doc.save();
    const started = performance.now();
    const saved = await PDFDocument.load(await buildPdf(new Map([[1, await loadSource(bytes)]]), [{ doc: 1, index: 1, rotation: 0 }]));
    expect(performance.now() - started).toBeLessThan(2000);
    expect(saved.getPage(0).node.Annots()).toBeUndefined();
  });
});

describe('pièces jointes', () => {
  it('intactes : un fichier embarqué cité par un lien gardé garde son contenu', async () => {
    const saved = await exportPages('pdf-pages-pieges.pdf', [0]);
    const files = saved.context.enumerateIndirectObjects().map(([, o]) => o).filter((o): o is PDFRawStream => o instanceof PDFRawStream && o.dict.get(name('Type')) === name('EmbeddedFile'));
    expect(files.map((f) => new TextDecoder('latin1').decode(decodePDFRawStream(f).decode()))).toContain('fichier lié synthétique');
  });
});
