import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { PDFJS_VERSION } from './vendor';

it('PDFJS_VERSION correspond au paquet pdfjs-dist installé', () => {
  const pkg = JSON.parse(readFileSync('node_modules/pdfjs-dist/package.json', 'utf8')) as { version: string };
  expect(PDFJS_VERSION).toBe(pkg.version);
});
