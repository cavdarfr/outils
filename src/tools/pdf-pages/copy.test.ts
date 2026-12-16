import { readFileSync } from 'node:fs';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFObjectCopier, PDFString } from '@cantoo/pdf-lib';
import { describe, expect, it, vi } from 'vitest';
import { buildPdf, loadSource } from './copy';

// pdf-pages-calques.pdf (scripts/make-pdf-pages-fixtures.mjs) : calque « Visible » affiché, calque « Masqué »
// caché par défaut, qui contient un rectangle rouge.

const name = (n: string) => PDFName.of(n);

async function build(files: string[], pagesPerFile: number[][]) {
  const sources = new Map(await Promise.all(files.map(async (f, i) => [i + 1, await loadSource(readFileSync(`fixtures/${f}`))] as const)));
  const pages = pagesPerFile.flatMap((indices, i) => indices.map((index) => ({ doc: i + 1, index, rotation: 0 })));
  return PDFDocument.load(await buildPdf(sources, pages));
}

function layers(doc: PDFDocument) {
  const props = doc.context.lookup(doc.catalog.get(name('OCProperties')), PDFDict);
  const config = doc.context.lookup(props.get(name('D')), PDFDict);
  const label = (ref: unknown) => doc.context.lookup(ref as never, PDFDict).lookup(name('Name'), PDFString).decodeText();
  const list = (key: string) => doc.context.lookupMaybe(config.get(name(key)), PDFArray)?.asArray().map(label) ?? [];
  return { ocgs: doc.context.lookup(props.get(name('OCGs')), PDFArray).asArray().map(label), off: list('OFF'), order: list('Order'), config };
}

describe('calques', () => {
  it('un calque caché reste caché : propriétés copiées, mêmes objets que ceux cités par la page', async () => {
    const doc = await build(['pdf-pages-calques.pdf'], [[0]]);
    const { ocgs, off, order } = layers(doc);
    expect(ocgs).toEqual(['Visible', 'Masqué']);
    expect(off).toEqual(['Masqué']);
    expect(order).toEqual(['Visible', 'Masqué']);
    const properties = doc.getPage(0).node.Resources()!.lookup(name('Properties'), PDFDict);
    const props = doc.context.lookup(doc.catalog.get(name('OCProperties')), PDFDict);
    const offRefs = doc.context.lookup(doc.context.lookup(props.get(name('D')), PDFDict).get(name('OFF')), PDFArray).asArray();
    expect(properties.get(name('Cache'))).toBe(offRefs[0]);
  });

  it('fusion avec un PDF sans calques : calques conservés', async () => {
    const doc = await build(['pdf-pages-a.pdf', 'pdf-pages-calques.pdf'], [[0], [0]]);
    expect(layers(doc).off).toEqual(['Masqué']);
  });

  it('deux sources avec calques : listes mises bout à bout, /BaseState /OFF converti', async () => {
    const second = await PDFDocument.load(readFileSync('fixtures/pdf-pages-calques.pdf'));
    // Variante : tout caché par défaut sauf « Visible ».
    const props = second.context.lookup(second.catalog.get(name('OCProperties')), PDFDict);
    const config = second.context.lookup(props.get(name('D')), PDFDict);
    const ocgs = second.context.lookup(props.get(name('OCGs')), PDFArray);
    config.set(name('BaseState'), name('OFF'));
    config.set(name('ON'), second.context.obj([ocgs.get(0)]));
    config.delete(name('OFF'));
    const sources = new Map([
      [1, await loadSource(readFileSync('fixtures/pdf-pages-calques.pdf'))],
      [2, await loadSource(await second.save())],
    ]);
    const doc = await PDFDocument.load(
      await buildPdf(sources, [
        { doc: 1, index: 0, rotation: 0 },
        { doc: 2, index: 0, rotation: 0 },
      ]),
    );
    const result = layers(doc);
    expect(result.ocgs).toEqual(['Visible', 'Masqué', 'Visible', 'Masqué']);
    expect(result.off).toEqual(['Masqué', 'Masqué']);
    expect(result.config.get(name('BaseState'))).toBe(name('ON'));
  });

  it('sans calques dans les sources, pas de /OCProperties', async () => {
    const doc = await build(['pdf-pages-a.pdf'], [[0, 1]]);
    expect(doc.catalog.get(name('OCProperties'))).toBeUndefined();
  });

  /** Variante de la fixture : tout caché sauf « Visible », /BaseState /OFF écrit en référence indirecte. */
  async function indirectBaseState() {
    const doc = await PDFDocument.load(readFileSync('fixtures/pdf-pages-calques.pdf'));
    const props = doc.context.lookup(doc.catalog.get(name('OCProperties')), PDFDict);
    const config = doc.context.lookup(props.get(name('D')), PDFDict);
    const ocgs = doc.context.lookup(props.get(name('OCGs')), PDFArray);
    config.set(name('BaseState'), doc.context.register(name('OFF')));
    config.set(name('ON'), doc.context.obj([ocgs.get(0)]));
    config.delete(name('OFF'));
    return loadSource(await doc.save());
  }

  it('/BaseState /OFF en référence indirecte, découpe : le calque reste masqué', async () => {
    const doc = await PDFDocument.load(await buildPdf(new Map([[1, await indirectBaseState()]]), [{ doc: 1, index: 0, rotation: 0 }]));
    const result = layers(doc);
    expect(result.off).toEqual(['Masqué']);
    expect(result.config.get(name('BaseState'))).toBe(name('ON'));
  });

  it('/BaseState /OFF en référence indirecte, fusion avec une autre source à calques', async () => {
    const sources = new Map([
      [1, await loadSource(readFileSync('fixtures/pdf-pages-calques.pdf'))],
      [2, await indirectBaseState()],
    ]);
    const doc = await PDFDocument.load(
      await buildPdf(sources, [
        { doc: 1, index: 0, rotation: 0 },
        { doc: 2, index: 0, rotation: 0 },
      ]),
    );
    expect(layers(doc).off).toEqual(['Masqué', 'Masqué']);
  });

  it('/BaseState /OFF avec un calque à la fois dans /ON et /OFF : /OFF l’emporte, le calque reste masqué', async () => {
    const doc = await PDFDocument.load(readFileSync('fixtures/pdf-pages-calques.pdf'));
    const props = doc.context.lookup(doc.catalog.get(name('OCProperties')), PDFDict);
    const config = doc.context.lookup(props.get(name('D')), PDFDict);
    const ocgs = doc.context.lookup(props.get(name('OCGs')), PDFArray);
    config.set(name('BaseState'), name('OFF'));
    config.set(name('ON'), doc.context.obj([ocgs.get(0), ocgs.get(1)]));
    config.set(name('OFF'), doc.context.obj([ocgs.get(1)]));
    const out = await PDFDocument.load(await buildPdf(new Map([[1, await loadSource(await doc.save())]]), [{ doc: 1, index: 0, rotation: 0 }]));
    const result = layers(out);
    expect(result.off).toEqual(['Masqué']);
    const label = (ref: unknown) => out.context.lookup(ref as never, PDFDict).lookup(name('Name'), PDFString).decodeText();
    const on = out.context.lookupMaybe(result.config.get(name('ON')), PDFArray)?.asArray().map(label) ?? [];
    expect(on).not.toContain('Masqué');
  });
});

describe('plan et copieur', () => {
  it('une même page deux fois dans un plan est refusée explicitement', async () => {
    const src = await loadSource(readFileSync('fixtures/pdf-pages-a.pdf'));
    await expect(
      buildPdf(new Map([[1, src]]), [
        { doc: 1, index: 0, rotation: 0 },
        { doc: 1, index: 0, rotation: 90 },
      ]),
    ).rejects.toThrow(/en double/);
  });

  it('si le copieur de pdf-lib ne neutralise plus les références de pages, l’export échoue avec un message clair', async () => {
    // Changement de comportement simulé : la table des objets copiés existe toujours, mais n'est plus consultée.
    const original = PDFObjectCopier.for;
    const spy = vi.spyOn(PDFObjectCopier, 'for').mockImplementation((src, dest) => {
      const copier = original(src, dest);
      Object.defineProperty(copier, 'traversedObjects', { get: () => new Map() });
      return copier;
    });
    try {
      const src = await loadSource(readFileSync('fixtures/pdf-pages-a.pdf'));
      await expect(buildPdf(new Map([[1, src]]), [{ doc: 1, index: 0, rotation: 0 }])).rejects.toThrow(/neutralis/);
    } finally {
      spy.mockRestore();
    }
  });
});
