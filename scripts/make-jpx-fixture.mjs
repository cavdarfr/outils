// Source synthétique, sans métadonnées personnelles. Exécuter sur macOS après make-fixtures.mjs.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'jpx-'));
try {
  const rgb = join(dir, 'motif.jpg');
  const jp2 = join(dir, 'motif.jp2');
  execFileSync('sips', ['-s', 'format', 'jpeg', '-Z', '320', 'fixtures/exemple.png', '--out', rgb]);
  execFileSync('sips', ['-s', 'format', 'jp2', rgb, '--out', jp2]);
  writeFileSync('fixtures/motif.jp2', readFileSync(jp2));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
