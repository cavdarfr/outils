import { describe, expect, it } from 'vitest';
import {
  checkPlanPages,
  openOrDestroy,
  baseName,
  createThumbQueue,
  docOrder,
  dropIndex,
  finalRotation,
  isPdf,
  move,
  normalizeRotation,
  orderByDocs,
  outputBase,
  pagesOf,
  parseRanges,
  planOutputs,
  type PageRef,
} from './logic';

const keys = (pages: PageRef[]) => pages.map((p) => p.key);

describe('rotations', () => {
  it('ramène les angles dans 0-270, y compris négatifs', () => {
    expect(normalizeRotation(0)).toBe(0);
    expect(normalizeRotation(450)).toBe(90);
    expect(normalizeRotation(-90)).toBe(270);
    expect(normalizeRotation(-360)).toBe(0);
  });

  it("cumule la rotation d'origine et celle ajoutée", () => {
    expect(finalRotation(90, 90)).toBe(180);
    expect(finalRotation(270, 180)).toBe(90);
    expect(finalRotation(0, -90)).toBe(270);
  });
});

describe('ordre des pages', () => {
  it('move déplace un élément et borne la destination', () => {
    expect(move(['a', 'b', 'c', 'd'], 0, 2)).toEqual(['b', 'c', 'a', 'd']);
    expect(move(['a', 'b', 'c'], 2, 0)).toEqual(['c', 'a', 'b']);
    expect(move(['a', 'b', 'c'], 1, 10)).toEqual(['a', 'c', 'b']);
    expect(move(['a', 'b'], 5, 0)).toEqual(['a', 'b']);
  });

  it('dropIndex : avant ou après la cible, dans les deux sens', () => {
    const list = ['a', 'b', 'c', 'd'];
    const drop = (from: number, target: number, side: 'before' | 'after') => move(list, from, dropIndex(from, target, side)).join('');
    expect(drop(0, 2, 'before')).toBe('bacd');
    expect(drop(0, 2, 'after')).toBe('bcad');
    expect(drop(3, 1, 'before')).toBe('adbc');
    expect(drop(3, 1, 'after')).toBe('abdc');
    expect(drop(1, 1, 'after')).toBe('abcd');
    expect(drop(1, 0, 'after')).toBe('abcd');
  });

  it('orderByDocs regroupe par fichier sans changer l’ordre interne', () => {
    const a = pagesOf(1, 3);
    const b = pagesOf(2, 2);
    // Pages mélangées par l'utilisateur, la page 1:2 avant 1:0.
    const mixed = [a[2]!, b[0]!, a[0]!, b[1]!, a[1]!];
    expect(keys(orderByDocs(mixed, [2, 1]))).toEqual(['2:0', '2:1', '1:2', '1:0', '1:1']);
    expect(docOrder(mixed)).toEqual([1, 2]);
  });
});

describe('parseRanges', () => {
  it('lit plages, pages seules et bornes ouvertes', () => {
    expect(parseRanges('1-3, 5, 8-', 10)).toEqual({ ok: true, ranges: [[1, 3], [5, 5], [8, 10]] });
    expect(parseRanges('-2; 4 – 6', 10)).toEqual({ ok: true, ranges: [[1, 2], [4, 6]] });
    expect(parseRanges('2 4', 5)).toEqual({ ok: true, ranges: [[2, 2], [4, 4]] });
  });

  it('refuse les saisies invalides avec un message', () => {
    const error = (input: string, count = 5) => {
      const r = parseRanges(input, count);
      return r.ok ? null : r.error;
    };
    expect(error('')).toContain('au moins une plage');
    expect(error('abc')).toContain('non comprise');
    expect(error('0-2')).toContain('à partir de 1');
    expect(error('4-9')).toContain('dernière page (5)');
    expect(error('4-2')).toContain('Écrivez 2-4');
    expect(error('-')).toContain('non comprise');
  });
});

describe('planOutputs', () => {
  const pages: PageRef[] = [...pagesOf(1, 2), ...pagesOf(2, 1)];
  pages[1] = { ...pages[1]!, rotation: 90 };
  const intrinsic = (p: PageRef) => (p.doc === 2 ? 90 : 0);

  it('fusion : un seul PDF, rotations finales', () => {
    expect(planOutputs(pages, intrinsic, 'merge', 'fusion')).toEqual([
      {
        name: 'fusion.pdf',
        pages: [
          { doc: 1, index: 0, rotation: 0 },
          { doc: 1, index: 1, rotation: 90 },
          { doc: 2, index: 0, rotation: 90 },
        ],
      },
    ]);
  });

  it('un PDF par page, numérotation triable', () => {
    const many = pagesOf(1, 12);
    const names = planOutputs(many, () => 0, 'each', 'rapport').map((o) => o.name);
    expect(names[0]).toBe('rapport-page-01.pdf');
    expect(names[11]).toBe('rapport-page-12.pdf');
  });

  it('par plages, dans la liste en cours', () => {
    const out = planOutputs(pages, intrinsic, 'ranges', 'doc', [[1, 2], [3, 3]]);
    expect(out.map((o) => o.name)).toEqual(['doc-pages-1-2.pdf', 'doc-page-3.pdf']);
    expect(out[1]!.pages).toEqual([{ doc: 2, index: 0, rotation: 90 }]);
  });

  it('aucune page, aucune sortie', () => {
    expect(planOutputs([], () => 0, 'merge', 'x')).toEqual([]);
  });
});

describe('noms', () => {
  it('baseName retire l’extension PDF', () => {
    expect(baseName('Contrat signé.PDF')).toBe('Contrat signé');
    expect(baseName('.pdf')).toBe('document');
  });

  it('outputBase : le fichier seul ou « fusion »', () => {
    const names = new Map([
      [1, 'a.pdf'],
      [2, 'b.pdf'],
    ]);
    expect(outputBase(pagesOf(1, 2), names)).toBe('a');
    expect(outputBase([...pagesOf(1, 1), ...pagesOf(2, 1)], names)).toBe('fusion');
  });
});

describe('isPdf', () => {
  const bytes = (s: string) => new TextEncoder().encode(s);
  it('reconnaît la signature, même après un préambule', () => {
    expect(isPdf(bytes('%PDF-1.7\n'))).toBe(true);
    expect(isPdf(bytes('\r\n  %PDF-1.4'))).toBe(true);
    expect(isPdf(bytes('PK\u0003\u0004'))).toBe(false);
    expect(isPdf(new Uint8Array(0))).toBe(false);
  });
});

describe('createThumbQueue', () => {
  const tick = () => new Promise((r) => setTimeout(r, 0));

  it('rend une miniature à la fois, dans l’ordre demandé', async () => {
    const todo = ['a', 'b', 'c'];
    const order: string[] = [];
    let active = 0;
    let maxActive = 0;
    const queue = createThumbQueue(
      () => todo.shift(),
      async (item) => {
        active++;
        maxActive = Math.max(maxActive, active);
        await tick();
        order.push(item);
        active--;
      },
    );
    queue.pump();
    queue.pump();
    await tick();
    await tick();
    await tick();
    await tick();
    expect(order).toEqual(['a', 'b', 'c']);
    expect(maxActive).toBe(1);
  });

  it('continue après un rendu devenu inutile ou en échec (fichier retiré pendant le rendu)', async () => {
    const todo = ['retiré', 'échec', 'visible'];
    const done: string[] = [];
    const queue = createThumbQueue(
      () => todo.shift(),
      async (item) => {
        await tick();
        if (item === 'échec') throw new Error('rendu impossible');
        // « retiré » : le rendu se termine, son résultat est ignoré, sans rien enregistrer.
        if (item === 'visible') done.push(item);
      },
    );
    queue.pump();
    for (let i = 0; i < 6; i++) await tick();
    expect(done).toEqual(['visible']);
  });

  it('après reset, la fin du rendu abandonné ne relance pas la file', async () => {
    const todo = ['ancien', 'suivant'];
    const started: string[] = [];
    let finish: () => void = () => {};
    const queue = createThumbQueue(
      () => todo.shift(),
      (item) => {
        started.push(item);
        return new Promise<void>((r) => (finish = r));
      },
    );
    queue.pump();
    queue.reset();
    finish();
    await tick();
    expect(started).toEqual(['ancien']);
    queue.pump();
    expect(started).toEqual(['ancien', 'suivant']);
  });
});

describe('openOrDestroy', () => {
  it('détruit la tâche quand l’ouverture échoue (corrompu, protégé) et relaie l’erreur', async () => {
    let destroyed = 0;
    const error = Object.assign(new Error('mot de passe'), { name: 'PasswordException' });
    const task = { promise: Promise.reject(error), destroy: async () => void destroyed++ };
    await expect(openOrDestroy(task)).rejects.toBe(error);
    expect(destroyed).toBe(1);
  });

  it('ne détruit rien quand l’ouverture réussit', async () => {
    let destroyed = 0;
    await expect(openOrDestroy({ promise: Promise.resolve('pdf'), destroy: async () => void destroyed++ })).resolves.toBe('pdf');
    expect(destroyed).toBe(0);
  });

  it('une destruction qui échoue ne masque pas l’erreur d’ouverture', async () => {
    const error = new Error('corrompu');
    await expect(openOrDestroy({ promise: Promise.reject(error), destroy: () => Promise.reject(new Error('x')) })).rejects.toBe(error);
  });

  it('détruit aussi la tâche quand une étape après l’ouverture échoue (métadonnées, page)', async () => {
    let destroyed = 0;
    const error = new Error('getMetadata');
    const task = { promise: Promise.resolve('pdf'), destroy: async () => void destroyed++ };
    await expect(openOrDestroy(task, async () => Promise.reject(error))).rejects.toBe(error);
    expect(destroyed).toBe(1);
    await expect(openOrDestroy(task, async (pdf) => `${pdf} prêt`)).resolves.toBe('pdf prêt');
    expect(destroyed).toBe(1);
  });
});

describe('checkPlanPages', () => {
  it('refuse une même page deux fois dans un plan', () => {
    expect(() =>
      checkPlanPages([
        { doc: 1, index: 0, rotation: 0 },
        { doc: 1, index: 0, rotation: 90 },
      ]),
    ).toThrow(/en double/);
  });

  it('accepte la même position dans deux documents différents', () => {
    expect(() =>
      checkPlanPages([
        { doc: 1, index: 0, rotation: 0 },
        { doc: 2, index: 0, rotation: 0 },
      ]),
    ).not.toThrow();
  });
});

describe('plafonds de la découpe par plages', () => {
  it('« 1- » répété 50 fois sur 10 pages : refusé (plus de PDF que de pages)', () => {
    const result = parseRanges(Array.from({ length: 50 }, () => '1-').join(', '), 10);
    expect(result.ok).toBe(false);
  });

  it('total de pages produites au-delà du plafond : refusé', () => {
    // 3 plages complètes de 10 pages : 30 pages produites pour 10 pages, plus du double.
    expect(parseRanges('1-, 1-, 1-', 10).ok).toBe(false);
  });

  it('découpe page par page de 300 pages : acceptée', () => {
    const result = parseRanges(Array.from({ length: 300 }, (_, i) => String(i + 1)).join(', '), 300);
    expect(result.ok && result.ranges.length).toBe(300);
  });

  it('plages qui se chevauchent un peu : acceptées', () => {
    expect(parseRanges('1-6, 5-10', 10).ok).toBe(true);
    expect(parseRanges('1-, 1-', 10).ok).toBe(true);
  });
});
