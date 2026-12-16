import { readFileSync } from 'node:fs';
import { PDFArray, PDFContext, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNull, PDFObjectCopier, PDFPage, PDFRef, PDFStream, PDFString, type PDFObject } from '@cantoo/pdf-lib';
import { AnnotationMode, getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildPdf, buildPdfs, loadSource } from './copy';
import { resolveNamedDestinations } from './links';
import { effectiveMaxBytes } from './logic';

// Ce que PDF.js dessine (liste d'opérations de la page, sans canvas) doit être identique dans la source et dans
// le PDF produit. Documents synthétiques : pdf-pages-pieges.pdf (scripts/make-pdf-pages-fixtures.mjs) et PDF
// construits ici.

const name = (n: string) => PDFName.of(n);
const PIEGES = 'fixtures/pdf-pages-pieges.pdf';
const OP_NAMES = Object.fromEntries(Object.entries(OPS).map(([key, value]) => [value, key]));

/**
 * Rendu d'une page selon PDF.js : formes dessinées, textes et opérations des annotations (identifiants
 * neutralisés, glyphes avec leur largeur). `mode` : ENABLE peint toutes les apparences (rendu direct, miniatures) ;
 * ENABLE_FORMS est le mode par défaut de la visionneuse, qui laisse les champs de formulaire à sa couche HTML.
 */
async function render(bytes: Uint8Array, pageNumber: number, mode: number = AnnotationMode.ENABLE) {
  const pdf = await getDocument({ data: bytes.slice(), verbosity: 0 }).promise;
  const page = await pdf.getPage(pageNumber);
  const list = await page.getOperatorList({ annotationMode: mode });
  let depth = 0;
  let forms = 0;
  const texts: string[] = [];
  const annotationOps: string[] = [];
  list.fnArray.forEach((fn, i) => {
    const args = list.argsArray[i];
    if (fn === OPS.beginAnnotation) depth++;
    if (fn === OPS.paintFormXObjectBegin && !depth) forms++;
    if (fn === OPS.showText) texts.push((args[0] as Array<{ unicode?: string }>).map((glyph) => glyph.unicode ?? '').join(''));
    if (depth && fn !== OPS.beginAnnotation && fn !== OPS.dependency) {
      const glyphs = fn === OPS.showText ? (args[0] as Array<{ unicode?: string; width?: number }>).map((g) => `${g.unicode}:${g.width}`) : undefined;
      const shown = fn === OPS.setFont ? [(page.commonObjs.get(args[0]) as { loadedName?: string }).loadedName, args[1]] : (glyphs ?? args);
      annotationOps.push(`${OP_NAMES[fn]} ${JSON.stringify(shown)}`);
    }
    if (fn === OPS.endAnnotation) depth--;
  });
  await pdf.loadingTask.destroy();
  return { forms, texts, annotationOps };
}

async function exportPages(bytes: Uint8Array | Buffer, keep: number[]) {
  const src = await loadSource(bytes);
  return buildPdf(new Map([[1, src]]), keep.map((index) => ({ doc: 1, index, rotation: 0 })));
}

/** Fusion de la première page de chaque document, dans l'ordre. */
async function merge(...docs: Uint8Array[]) {
  const sources = new Map(await Promise.all(docs.map(async (bytes, i) => [i + 1, await loadSource(bytes)] as const)));
  return buildPdf(sources, docs.map((_, i) => ({ doc: i + 1, index: 0, rotation: 0 })));
}

/** PDF d'une page construit pour un test. */
async function makePdf(build: (ctx: PDFContext, page: PDFPage, doc: PDFDocument) => void) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 200]);
  build(doc.context, page, doc);
  return doc.save();
}

const standardFont = (ctx: PDFContext, base: string) => ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: base, Encoding: 'WinAnsiEncoding' }));

describe('rendu identique à la source', () => {
  it('une forme héritée dont le nom de ressource est /AF est encore dessinée', async () => {
    const source = await render(new Uint8Array(readFileSync(PIEGES)), 3);
    expect(source.forms).toBe(1);
    expect((await render(await exportPages(readFileSync(PIEGES), [2]), 1)).forms).toBe(1);
  });

  it('un glyphe Type 3 nommé /AF est conservé', async () => {
    const bytes = await makePdf((ctx, page) => {
      const glyph = ctx.register(ctx.stream('1000 0 0 0 1000 1000 d1 0 0 1000 1000 re f', {}));
      const font = ctx.register(
        ctx.obj({
          Type: 'Font',
          Subtype: 'Type3',
          FontBBox: [0, 0, 1000, 1000],
          FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
          CharProcs: { AF: glyph },
          Encoding: { Type: 'Encoding', Differences: [65, 'AF'] },
          FirstChar: 65,
          LastChar: 65,
          Widths: [1000],
          Resources: {},
        }),
      );
      page.node.Resources()!.set(name('Font'), ctx.obj({ T3: font }));
      page.node.set(name('Contents'), ctx.register(ctx.stream('BT /T3 50 Tf 100 100 Td (A) Tj ET', {})));
    });
    const out = await PDFDocument.load(await exportPages(bytes, [0]));
    const font = out.getPage(0).node.Resources()!.lookup(name('Font'), PDFDict).lookup(name('T3'), PDFDict);
    expect(font.lookup(name('CharProcs'), PDFDict).has(name('AF'))).toBe(true);
  });

});

/** Annotation widget d'une page, avec son apparence enregistrée ; `field` complète le dictionnaire. */
function addWidget(ctx: PDFContext, page: PDFPage, field: Record<string, unknown>, form: Record<string, unknown> = {}) {
  const widget = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Widget', Rect: [20, 80, 280, 110], P: page.ref, ...field } as never));
  page.node.set(name('Annots'), ctx.obj([widget]));
  page.doc.catalog.set(name('AcroForm'), ctx.obj({ Fields: [widget], ...form } as never));
  return widget;
}

/** Apparence enregistrée : un flux de forme avec une police standard. */
const appearance = (ctx: PDFContext, content: string) =>
  ctx.register(ctx.stream(content, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 260, 30], Resources: { Font: { Helv: standardFont(ctx, 'Helvetica') } } }));

describe('formulaires : aspect gardé, plus remplissables', () => {
  const textField = () =>
    makePdf((ctx, page) => addWidget(ctx, page, { FT: 'Tx', T: PDFString.of('texte'), V: PDFString.of('Bonjour'), AP: { N: appearance(ctx, '1 0 0 rg BT /Helv 12 Tf 2 10 Td (Bonjour) Tj ET') } }));
  const checkbox = () =>
    makePdf((ctx, page) => {
      const on = appearance(ctx, '0 1 0 rg 0 0 30 30 re f');
      const off = appearance(ctx, '');
      addWidget(ctx, page, { FT: 'Btn', T: PDFString.of('case'), V: name('Oui'), AS: name('Oui'), Rect: [20, 80, 50, 110], AP: { N: { Oui: on, Off: off } } });
    });
  const list = () =>
    makePdf((ctx, page) => {
      const field = ctx.nextRef();
      const widget = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Widget', Rect: [20, 80, 280, 110], P: page.ref, Parent: field, AP: { N: appearance(ctx, 'BT /Helv 12 Tf 2 10 Td (Canada) Tj ET') } }));
      ctx.assign(
        field,
        ctx.obj({ FT: 'Ch', Ff: 1 << 17, T: PDFString.of('pays'), Opt: [[PDFString.of('CA'), PDFString.of('Canada')], [PDFString.of('FR'), PDFString.of('France')]], V: PDFString.of('CA'), Kids: [widget] }),
      );
      page.node.set(name('Annots'), ctx.obj([widget]));
      page.doc.catalog.set(name('AcroForm'), ctx.obj({ Fields: [field] }));
    });

  it.each([
    ['texte', textField, 'Bonjour'],
    ['case à cocher', checkbox, undefined],
    ['liste', list, 'Canada'],
  ])('%s : dessiné à l’identique par PDF.js, en rendu direct et dans la visionneuse (ENABLE_FORMS)', async (_, make, text) => {
    const bytes = await make();
    const source = await render(bytes, 1);
    expect(source.annotationOps.length).toBeGreaterThan(0);
    if (text) expect(source.texts).toContain(text);
    const exported = await exportPages(bytes, [0]);
    expect((await render(exported, 1)).annotationOps).toEqual(source.annotationOps);
    expect((await render(exported, 1, AnnotationMode.ENABLE_FORMS)).annotationOps).toEqual(source.annotationOps);
  });

  it('police de l’apparence absente de ses ressources : reprise de /AcroForm /DR (/ZaDb)', async () => {
    const bytes = await makePdf((ctx, page) => {
      const on = ctx.register(ctx.stream('BT /ZaDb 20 Tf 4 6 Td (4) Tj ET', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 30, 30] }));
      const zadb = ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'ZapfDingbats' }));
      addWidget(ctx, page, { FT: 'Btn', T: PDFString.of('case'), V: name('Oui'), AS: name('Oui'), Rect: [20, 80, 50, 110], AP: { N: { Oui: on } } }, { DR: { Font: { ZaDb: zadb } } });
    });
    const source = await render(bytes, 1);
    expect(source.annotationOps.some((op) => op.startsWith('showText'))).toBe(true);
    expect((await render(await exportPages(bytes, [0]), 1)).annotationOps).toEqual(source.annotationOps);
  });

  it('fusion : chaque champ garde son apparence', async () => {
    const [a, b] = [await textField(), await checkbox()];
    const merged = await merge(a, b);
    expect((await render(merged, 1)).annotationOps).toEqual((await render(a, 1)).annotationOps);
    expect((await render(merged, 2)).annotationOps).toEqual((await render(b, 1)).annotationOps);
  });

  it('police héritée de la page et de /DR, commentaire entre le nom et la taille : même glyphe, même dans la visionneuse', async () => {
    const bytes = await makePdf((ctx, page) => {
      const on = ctx.register(ctx.stream('BT /ZaDb % commentaire\n20 Tf 4 6 Td (4) Tj ET', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 30, 30] }));
      const zadb = ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'ZapfDingbats' }));
      page.node.Resources()!.set(name('Font'), ctx.obj({ ZaDb: zadb }));
      addWidget(ctx, page, { FT: 'Btn', T: PDFString.of('case'), V: name('Oui'), AS: name('Oui'), Rect: [20, 80, 50, 110], AP: { N: { Oui: on } } }, { DR: { Font: { ZaDb: zadb } } });
    });
    const source = await render(bytes, 1);
    expect(source.annotationOps.some((op) => op.startsWith('showText'))).toBe(true);
    const exported = await exportPages(bytes, [0]);
    expect((await render(exported, 1)).annotationOps).toEqual(source.annotationOps);
    expect((await render(exported, 1, AnnotationMode.ENABLE_FORMS)).annotationOps).toEqual(source.annotationOps);
  });

  it('flux d’apparence partagé avec le contenu d’une autre page : non modifié, la page 2 dessine toujours « 4 »', async () => {
    const bytes = await (async () => {
      const doc = await PDFDocument.create();
      const [p1, p2] = [doc.addPage([200, 200]), doc.addPage([200, 200])];
      const ctx = doc.context;
      const helv = standardFont(ctx, 'Helvetica');
      const zadb = ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'ZapfDingbats' }));
      // Flux sans police propre : apparence du widget (page 1, /ZaDb de la page) et contenu de la page 2 (Helvetica).
      const shared = ctx.register(ctx.stream('BT /F1 20 Tf 10 10 Td (4) Tj ET', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 100, 50] }));
      p1.node.Resources()!.set(name('Font'), ctx.obj({ F1: zadb }));
      p2.node.Resources()!.set(name('Font'), ctx.obj({ F1: helv }));
      p2.node.set(name('Contents'), shared);
      const widget = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Widget', FT: 'Tx', Rect: [20, 80, 120, 130], P: p1.ref, AP: { N: shared } }));
      p1.node.set(name('Annots'), ctx.obj([widget]));
      doc.catalog.set(name('AcroForm'), ctx.obj({ Fields: [widget] }));
      return doc.save();
    })();
    const page2 = (await render(bytes, 2)).texts;
    expect(page2).toEqual(['4']);
    const out = await exportPages(bytes, [0, 1]);
    const pdf = await getDocument({ data: out.slice(), verbosity: 0 }).promise;
    const list = await (await pdf.getPage(2)).getOperatorList();
    const glyphs = list.fnArray.flatMap((fn, i) => (fn === OPS.showText ? (list.argsArray[i][0] as Array<{ unicode: string; width: number }>).map((g) => `${g.unicode}:${g.width}`) : []));
    await pdf.loadingTask.destroy();
    const source = await getDocument({ data: bytes.slice(), verbosity: 0 }).promise;
    const sourceList = await (await source.getPage(2)).getOperatorList();
    const sourceGlyphs = sourceList.fnArray.flatMap((fn, i) => (fn === OPS.showText ? (sourceList.argsArray[i][0] as Array<{ unicode: string; width: number }>).map((g) => `${g.unicode}:${g.width}`) : []));
    await source.loadingTask.destroy();
    expect(glyphs).toEqual(sourceGlyphs);
  });

  it('/AP /N du /Stamp reste une référence indirecte (ISO 32000-1 §7.3.8.1)', async () => {
    const out = await PDFDocument.load(await exportPages(readFileSync(PIEGES), [1, 2]));
    const stamps = out.getPages().flatMap((page) => (page.node.Annots()?.asArray() ?? []).map((e) => out.context.lookup(e, PDFDict))).filter((a) => a.get(name('Subtype')) === name('Stamp'));
    expect(stamps).toHaveLength(2);
    for (const stamp of stamps) expect(stamp.lookup(name('AP'), PDFDict).get(name('N'))).toBeInstanceOf(PDFRef);
  });

  it('aucun /AcroForm ; chaque widget devient un /Stamp avec la seule apparence de son état, sans clés de champ ni de widget', async () => {
    const out = await PDFDocument.load(await exportPages(readFileSync(PIEGES), [1, 2]));
    expect(out.catalog.has(name('AcroForm'))).toBe(false);
    const annots = out.getPages().flatMap((page) => (page.node.Annots()?.asArray() ?? []).map((e) => out.context.lookup(e, PDFDict)));
    expect(annots.filter((a) => a.get(name('Subtype')) === name('Widget'))).toHaveLength(0);
    const stamps = annots.filter((a) => a.get(name('Subtype')) === name('Stamp'));
    expect(stamps).toHaveLength(2);
    for (const stamp of stamps) {
      for (const key of ['FT', 'T', 'V', 'DV', 'Ff', 'Opt', 'I', 'TI', 'DA', 'Q', 'Kids', 'Parent', 'AA', 'MK', 'H', 'AS']) expect(stamp.has(name(key)), key).toBe(false);
      expect(out.context.lookup(stamp.lookup(name('AP'), PDFDict).get(name('N')))).toBeInstanceOf(PDFStream);
      expect(((out.context.lookup(stamp.get(name('F'))) as { asNumber(): number } | undefined)?.asNumber() ?? 0) & 64).toBe(0);
    }
    // Plus de dictionnaire /Sig : il partait avec la valeur du champ de signature.
    expect(out.context.enumerateIndirectObjects().some(([, o]) => o instanceof PDFDict && o.get(name('Type')) === name('Sig'))).toBe(false);
  });

  const REFUSED = /Ce PDF contient un formulaire dont l'affichage dépend du lecteur/;
  it.each([
    ['/XFA', (ctx: PDFContext, page: PDFPage) => addWidget(ctx, page, { FT: 'Tx', AP: { N: appearance(ctx, '') } }, { XFA: ctx.register(ctx.stream('<xdp/>', {})) })],
    ['/NeedAppearances vrai', (ctx: PDFContext, page: PDFPage) => addWidget(ctx, page, { FT: 'Tx', AP: { N: appearance(ctx, '') } }, { NeedAppearances: true })],
    ['widget affiché sans /AP', (ctx: PDFContext, page: PDFPage) => addWidget(ctx, page, { FT: 'Tx', V: PDFString.of('x') })],
    ['/AP /N à états sans /AS', (ctx: PDFContext, page: PDFPage) => addWidget(ctx, page, { FT: 'Btn', AP: { N: { Oui: appearance(ctx, ''), Off: appearance(ctx, '') } } })],
    ['état /AS sans apparence', (ctx: PDFContext, page: PDFPage) => addWidget(ctx, page, { FT: 'Btn', AS: name('Oui'), AP: { N: { Non: appearance(ctx, '') } } })],
    ['widget imprimé seulement (NoView et Print) sans /AP', (ctx: PDFContext, page: PDFPage) => addWidget(ctx, page, { FT: 'Btn', F: 32 | 4, AS: name('Oui') })],
    ['case décochée visible (/AS /Off) sans apparence Off', (ctx: PDFContext, page: PDFPage) => addWidget(ctx, page, { FT: 'Btn', AS: name('Off'), AP: { N: { Oui: appearance(ctx, '') } } })],
  ])('refus avant traitement : %s', async (_, build) => {
    await expect(loadSource(await makePdf(build))).rejects.toThrow(REFUSED);
  });

  it.each([
    ['widget masqué (Hidden) sans /AP', (ctx: PDFContext, page: PDFPage) => addWidget(ctx, page, { FT: 'Tx', F: 2 })],
    ['widget non affiché (NoView) sans /AP', (ctx: PDFContext, page: PDFPage) => addWidget(ctx, page, { FT: 'Tx', F: 32 })],
  ])('accepté : %s', async (_, build) => {
    await expect(loadSource(await makePdf(build))).resolves.toBeDefined();
  });
});

/** Page visée par une action GoTo (numéro dans le PDF produit), null si sa destination ne vise pas une page. */
function goToPage(doc: PDFDocument, action: PDFDict): number | null {
  const target = doc.context.lookupMaybe(action.get(name('D')), PDFArray)?.get(0);
  const index = doc.getPages().findIndex((p) => p.ref === target);
  return index < 0 ? null : index + 1;
}

describe('liens', () => {
  /** Document de quatre pages ; `annots` reçoit le contexte et les références des pages. */
  async function fourPages(annots: (ctx: PDFContext, pages: PDFRef[]) => Array<PDFObject[]>, catalog?: (ctx: PDFContext, pages: PDFRef[]) => Record<string, unknown>) {
    const doc = await PDFDocument.create();
    const pages = [1, 2, 3, 4].map(() => doc.addPage([200, 200]));
    const refs = pages.map((p) => p.ref);
    annots(doc.context, refs).forEach((list, i) => list.length && pages[i]!.node.set(name('Annots'), doc.context.obj(list)));
    for (const [key, value] of Object.entries(catalog?.(doc.context, refs) ?? {})) doc.catalog.set(name(key), doc.context.obj(value as never));
    return doc.save();
  }
  const link = (ctx: PDFContext, entries: Record<string, unknown>) => ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 10, 10], ...entries } as never));

  it('suite /Next partagée vers la page 4 : gardée par le lien de la page 2 quand la page 1 est retirée', async () => {
    const bytes = await fourPages((ctx, [, , p3, p4]) => {
      const shared = ctx.register(ctx.obj({ S: 'GoTo', D: [p4!, 'Fit'] }));
      const chain = () => ({ A: { S: 'GoTo', D: [p3!, 'Fit'], Next: shared } });
      return [[link(ctx, chain())], [link(ctx, chain())], [], []];
    });
    const out = await PDFDocument.load(await exportPages(bytes, [1, 2, 3]));
    const action = out.context.lookup(out.context.lookup(out.getPage(0).node.Annots()!.get(0), PDFDict).get(name('A')), PDFDict);
    expect(goToPage(out, action)).toBe(2);
    expect(goToPage(out, out.context.lookup(action.get(name('Next')), PDFDict))).toBe(3);
  });

  it('/Same (nom) et (Same) (chaîne) visent deux pages différentes : chacun garde la sienne', async () => {
    const bytes = await fourPages(
      (ctx) => [[link(ctx, { Dest: name('Same') }), link(ctx, { Dest: PDFString.of('Same') })], [], [], []],
      (_ctx, [, p2, p3]) => ({ Dests: { Same: [p2!, 'Fit'] }, Names: { Dests: { Names: [PDFString.of('Same'), [p3!, 'Fit']] } } }),
    );
    const out = await PDFDocument.load(await exportPages(bytes, [0, 1, 2, 3]));
    const targets = out.getPage(0).node.Annots()!.asArray().map((entry) => {
      const dest = out.context.lookup(out.context.lookup(entry, PDFDict).get(name('Dest')), PDFArray);
      return out.getPages().findIndex((p) => p.ref === dest.get(0)) + 1;
    });
    expect(targets).toEqual([2, 3]);
  });

  it('GoTo nommé dans /AA /O d’une page : résolu', async () => {
    const doc = await PDFDocument.create();
    const pages = [1, 2].map(() => doc.addPage([200, 200]));
    const ctx = doc.context;
    pages[0]!.node.set(name('AA'), ctx.obj({ O: { S: 'GoTo', D: PDFString.of('cible') } }));
    doc.catalog.set(name('Names'), ctx.obj({ Dests: { Names: [PDFString.of('cible'), [pages[1]!.ref, 'Fit']] } }));
    const out = await PDFDocument.load(await exportPages(await doc.save(), [0, 1]));
    const open = out.context.lookup(out.context.lookup(out.getPage(0).node.get(name('AA')), PDFDict).get(name('O')), PDFDict);
    expect(goToPage(out, open)).toBe(2);
  });

  it('GoTo nommé dans /AA /U et /AA /D d’une annotation : résolu comme /A', async () => {
    const bytes = await fourPages(
      (ctx) => [[link(ctx, { AA: { U: { S: 'GoTo', D: PDFString.of('cible') }, D: { S: 'GoTo', D: PDFString.of('cible') } } })], [], [], []],
      (_ctx, [, , p3]) => ({ Names: { Dests: { Names: [PDFString.of('cible'), [p3!, 'Fit']] } } }),
    );
    const out = await PDFDocument.load(await exportPages(bytes, [0, 2]));
    const aa = out.context.lookup(out.context.lookup(out.getPage(0).node.Annots()!.get(0), PDFDict).get(name('AA')), PDFDict);
    for (const key of ['U', 'D']) expect(goToPage(out, out.context.lookup(aa.get(name(key)), PDFDict)), key).toBe(2);
  });

  it('chaîne GoTo pages 1 → 2 → 3, page 2 retirée : chaîne intacte, étape 2 en [null /Fit], ouverte sans erreur par PDF.js', async () => {
    const bytes = await fourPages((ctx, [p1, p2, p3]) => [
      [],
      [],
      [],
      [link(ctx, { A: { S: 'GoTo', D: [p1!, 'Fit'], Next: { S: 'GoTo', D: [p2!, 'Fit'], Next: { S: 'GoTo', D: [p3!, 'Fit'] } } } })],
    ]);
    const exported = await exportPages(bytes, [0, 2, 3]);
    const out = await PDFDocument.load(exported);
    const action = out.context.lookup(out.context.lookup(out.getPage(2).node.Annots()!.get(0), PDFDict).get(name('A')), PDFDict);
    const second = out.context.lookup(action.get(name('Next')), PDFDict);
    expect(goToPage(out, action)).toBe(1);
    expect(out.context.lookup(second.get(name('D')), PDFArray).get(0)).toBe(PDFNull);
    expect(goToPage(out, out.context.lookup(second.get(name('Next')), PDFDict))).toBe(2);
    const pdf = await getDocument({ data: exported.slice(), verbosity: 0 }).promise;
    const links = await (await pdf.getPage(3)).getAnnotations();
    expect(links).toHaveLength(1);
    await pdf.loadingTask.destroy();
  });

  it('lien dont le premier GoTo vise une page retirée mais dont la suite vise une page gardée : gardé', async () => {
    const bytes = await fourPages((ctx, [p1, p2]) => [[], [], [link(ctx, { A: { S: 'GoTo', D: [p1!, 'Fit'], Next: { S: 'GoTo', D: [p2!, 'Fit'] } } })], []]);
    const out = await PDFDocument.load(await exportPages(bytes, [1, 2]));
    expect(out.getPage(1).node.Annots()?.size()).toBe(1);
  });

  it('lien direct (GoTo sans /Next ou /Dest) vers une page retirée : retiré', async () => {
    const bytes = await fourPages((ctx, [, p2]) => [[link(ctx, { A: { S: 'GoTo', D: [p2!, 'Fit'] } }), link(ctx, { Dest: [p2!, 'Fit'] })], [], [], []]);
    const out = await PDFDocument.load(await exportPages(bytes, [0]));
    expect(out.getPage(0).node.Annots()).toBeUndefined();
  });

  it('chaîne /Next cyclique : export terminé, chaîne conservée', async () => {
    const bytes = await fourPages((ctx, [, p2]) => {
      const a = ctx.obj({ S: 'GoTo', D: [p2!, 'Fit'] });
      const aRef = ctx.register(a);
      a.set(name('Next'), ctx.register(ctx.obj({ S: 'URI', URI: PDFString.of('https://exemple.invalid'), Next: aRef })));
      return [[link(ctx, { A: aRef })], [], [], []];
    });
    const out = await PDFDocument.load(await exportPages(bytes, [0, 1]));
    const action = out.context.lookup(out.context.lookup(out.getPage(0).node.Annots()!.get(0), PDFDict).get(name('A')), PDFDict);
    const next = out.context.lookup(action.get(name('Next')), PDFDict);
    expect(next.get(name('Next'))).toBeInstanceOf(PDFRef);
  });
});

describe('coût borné', () => {
  afterEach(() => vi.restoreAllMocks());

  it('destinations nommées : index construit une fois, coût linéaire en nombre de liens', async () => {
    const n = 1000;
    const doc = await PDFDocument.create();
    const page = doc.addPage();
    const ctx = doc.context;
    // Arbre /Names /Dests : 10 feuilles de 100 noms.
    const leaves = Array.from({ length: 10 }, (_, leaf) =>
      ctx.register(ctx.obj({ Names: Array.from({ length: 100 }, (_, i) => [PDFString.of(`d${leaf * 100 + i}`), ctx.obj([page.ref, 'Fit'])]).flat() })),
    );
    doc.catalog.set(name('Names'), ctx.obj({ Dests: ctx.obj({ Kids: leaves }) }));
    page.node.set(name('Annots'), ctx.obj(Array.from({ length: n }, (_, i) => ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 1, 1], Dest: PDFString.of(`d${i}`) }))));
    const loaded = await PDFDocument.load(await doc.save());
    const lookup = vi.spyOn(PDFContext.prototype, 'lookup');
    resolveNamedDestinations(loaded);
    expect(lookup.mock.calls.length).toBeLessThan(50 * n);
  });

  it('tableau /Next partagé par de nombreuses actions : traité une fois', async () => {
    const n = 1000;
    const doc = await PDFDocument.create();
    const page = doc.addPage();
    const ctx = doc.context;
    const shared = ctx.register(ctx.obj(Array.from({ length: n }, () => ctx.register(ctx.obj({ S: 'GoTo', D: [page.ref, 'Fit'] })))));
    page.node.set(name('Annots'), ctx.obj(Array.from({ length: n }, () => ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 1, 1], A: { S: 'URI', URI: PDFString.of('https://exemple.invalid'), Next: shared } }))));
    const bytes = await doc.save();
    const lookup = vi.spyOn(PDFContext.prototype, 'lookup');
    await exportPages(bytes, [0]);
    // Un parcours du tableau par action qui le cite : de l'ordre de n² lectures.
    expect(lookup.mock.calls.length).toBeLessThan(100 * n);
  });

  it('découpe d’un document de 2000 pages : le travail par PDF produit ne dépend pas du nombre de pages de la source', async () => {
    const doc = await PDFDocument.create();
    for (let i = 0; i < 2000; i++) doc.addPage([100, 100]);
    const src = await loadSource(await doc.save());
    const original = PDFObjectCopier.for;
    const copiers: PDFObjectCopier[] = [];
    vi.spyOn(PDFObjectCopier, 'for').mockImplementation((from, to) => {
      const copier = original(from, to);
      copiers.push(copier);
      return copier;
    });
    await buildPdf(new Map([[1, src]]), [{ doc: 1, index: 1000, rotation: 0 }]);
    // Entrées propres à cette sortie dans la table du copieur : pas les 2000 pages de la source.
    const sizes = copiers.map((c) => (c as unknown as { traversedObjects: Map<unknown, unknown> }).traversedObjects.size);
    expect(Math.max(...sizes)).toBeLessThan(200);
  });

  it('découpe page par page : la source n’est parcourue qu’une fois, pas une fois par PDF produit', async () => {
    const doc = await PDFDocument.create();
    for (let i = 0; i < 30; i++) doc.addPage([100, 100]);
    const src = await loadSource(await doc.save());
    const scan = vi.spyOn(src.context, 'enumerateIndirectObjects');
    for (let i = 0; i < 30; i++) await buildPdf(new Map([[1, src]]), [{ doc: 1, index: i, rotation: 0 }]);
    expect(scan.mock.calls.length).toBeLessThanOrEqual(1);
  });
});

describe('pièces jointes du document', () => {
  /** Une page, et une pièce jointe dans /Names /EmbeddedFiles. */
  const withAttachment = (content: string) =>
    makePdf((ctx, _page, doc) => {
      const file = ctx.register(ctx.stream(content, { Type: 'EmbeddedFile' }));
      const spec = ctx.register(ctx.obj({ Type: 'Filespec', F: PDFString.of('exemple.txt'), UF: PDFString.of('exemple.txt'), EF: { F: file } }));
      doc.catalog.set(name('Names'), ctx.obj({ EmbeddedFiles: { Names: [PDFString.of('exemple.txt'), spec] } }));
    });
  async function attachmentsOf(bytes: Uint8Array) {
    const pdf = await getDocument({ data: bytes.slice(), verbosity: 0 }).promise;
    const found = [...((await pdf.getAttachments()) ?? new Map()).entries()];
    const result: Record<string, [string, string]> = {};
    for (const [key, file] of found) result[key] = [file.filename, new TextDecoder().decode((await pdf.getAttachmentContent(key)) as Uint8Array)];
    await pdf.loadingTask.destroy();
    return result;
  }

  it('export d’une page : même fichier, mêmes octets', async () => {
    const bytes = await withAttachment('contenu A');
    expect(await attachmentsOf(bytes)).toEqual({ 'exemple.txt': ['exemple.txt', 'contenu A'] });
    expect(await attachmentsOf(await exportPages(bytes, [0]))).toEqual({ 'exemple.txt': ['exemple.txt', 'contenu A'] });
  });

  it('fusion avec le même nom : les deux fichiers gardés, clé suffixée, spécifications intactes', async () => {
    const merged = await merge(await withAttachment('contenu A'), await withAttachment('contenu B'));
    expect(await attachmentsOf(merged)).toEqual({ 'exemple.txt': ['exemple.txt', 'contenu A'], 'exemple_2.txt': ['exemple.txt', 'contenu B'] });
  });
});

describe('volume produit', () => {
  it('pièce jointe de 1 Mo recopiée dans 10 PDF, plafond de 5 Mo : refus avec un message clair', async () => {
    const doc = await PDFDocument.create();
    for (let i = 0; i < 10; i++) doc.addPage([100, 100]);
    const ctx = doc.context;
    const bytes = new Uint8Array(1024 * 1024).map((_, i) => (i * 7919) % 251);
    const file = ctx.register(ctx.stream(bytes, { Type: 'EmbeddedFile' }));
    const spec = ctx.register(ctx.obj({ Type: 'Filespec', F: PDFString.of('gros.bin'), UF: PDFHexString.fromText('gros.bin'), EF: { F: file } }));
    doc.catalog.set(name('Names'), ctx.obj({ EmbeddedFiles: { Names: [PDFString.of('gros.bin'), spec] } }));
    const src = await loadSource(await doc.save());
    const outputs = Array.from({ length: 10 }, (_, index) => ({ name: `p${index}.pdf`, pages: [{ doc: 1, index, rotation: 0 }] }));
    await expect(buildPdfs(new Map([[1, src]]), outputs, 5 * 1024 * 1024)).rejects.toThrow(
      'Les fichiers produits dépasseraient 5 Mo (les pièces jointes du document sont recopiées dans chaque PDF). Découpez en moins de parties.',
    );
    // Sous le plafond : les 10 PDF.
    expect(await buildPdfs(new Map([[1, src]]), outputs, 50 * 1024 * 1024)).toHaveLength(10);
  });
});

describe('plafond des PDF produits', () => {
  it.each([undefined, Number.NaN, Number.POSITIVE_INFINITY, -1, 0])('valeur invalide (%s) : plafond le plus bas, 150 Mo', (value) => {
    expect(effectiveMaxBytes(value as number)).toBe(150 * 1024 * 1024);
  });

  it('valeur valide gardée', () => {
    expect(effectiveMaxBytes(5 * 1024 * 1024)).toBe(5 * 1024 * 1024);
  });
});
