import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { pixelBudget } from '../../lib/image';
import { previewBase } from './preview';

/** Fichier dont chaque lecture est comptée ; `onRead` peut déclencher l'annulation. */
class SpyFile extends File {
  reads = 0;
  constructor(bytes: Uint8Array, name: string, private readonly onRead: (n: number) => void) {
    super([bytes as Uint8Array<ArrayBuffer>], name);
  }
  override slice(...args: Parameters<File['slice']>): Blob {
    this.reads++;
    this.onRead(this.reads);
    return super.slice(...args);
  }
  override arrayBuffer(): Promise<ArrayBuffer> {
    this.reads++;
    this.onRead(this.reads);
    return super.arrayBuffer();
  }
}

describe('aperçu : annulation réelle', () => {
  it('arrête le parcours des blocs PNG dès l’annulation', async () => {
    const enc = (s: string) => [...s].map((c) => c.charCodeAt(0));
    const chunk = (type: string) => [0, 0, 0, 0, ...enc(type), 0, 0, 0, 0];
    const head = [0x89, ...enc('PNG\r\n\x1a\n'), 0, 0, 0, 13, ...enc('IHDR'), 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0, 0, 0, 0];
    const png = new Uint8Array([...head, ...Array.from({ length: 50 }, () => chunk('tEXt')).flat(), ...chunk('IEND')]);
    const controller = new AbortController();
    const file = new SpyFile(png, 'a.png', (n) => n === 3 && controller.abort());
    await expect(previewBase(file, pixelBudget(false), controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(file.reads).toBeLessThanOrEqual(4);
  });

  it('PDF : annulation pendant la lecture du fichier, PDF.js jamais lancé', async () => {
    const pdf = new Uint8Array(readFileSync('fixtures/document-exemple.pdf'));
    const controller = new AbortController();
    const file = new SpyFile(pdf, 'a.pdf', (n) => n === 2 && controller.abort());
    await expect(previewBase(file, pixelBudget(false), controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('limite de taille d’entrée avant lecture', () => {
  /** Faux fichier de taille annoncée énorme : toute lecture est comptée. */
  function hugeFile(name: string) {
    let reads = 0;
    const file = {
      name,
      size: 2_000_000_000,
      type: '',
      slice: () => {
        reads++;
        return new Blob([new Uint8Array(16)]);
      },
      arrayBuffer: () => {
        reads++;
        return Promise.resolve(new ArrayBuffer(16));
      },
    } as unknown as File;
    return { file, reads: () => reads };
  }

  it('aperçu : refus sans aucune lecture', async () => {
    const f = hugeFile('enorme.pdf');
    await expect(previewBase(f.file, pixelBudget(false), new AbortController().signal)).rejects.toThrow(/trop volumineux/);
    expect(f.reads()).toBe(0);
  });

  it('traitement : refus sans aucune lecture', async () => {
    const { watermarkFile } = await import('./worker');
    const f = hugeFile('enorme.pdf');
    await expect(
      watermarkFile({ file: f.file, pixelBudget: pixelBudget(false), settings: { text: 'x', opacity: 0.3, sizePercent: 5, angle: 30, color: '#808080', density: 'normal' } }),
    ).rejects.toThrow(/trop volumineux/);
    expect(f.reads()).toBe(0);
  });
});
