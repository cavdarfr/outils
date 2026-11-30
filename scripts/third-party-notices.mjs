// Rassemble dans public/licences-tierces.txt (adresse non versionnée, donc hors du cache immuable de /vendor/) le texte de licence (copyright compris) de chaque
// bibliothèque servie au navigateur et de ses dépendances. Les licences MIT, BSD, Apache exigent cette
// notice dans les copies distribuées ; le code minifié ne la contient plus.
import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Paquets dont du code part dans le navigateur, avec leurs dépendances. Tout nouveau paquet de `dependencies` doit y figurer (test). */
export const CLIENT_PACKAGES = ['preact', 'fflate', '@cantoo/pdf-lib', 'pdfjs-dist', 'libheif-js'];
/**
 * Paquets dont seul un petit runtime client part dans le navigateur (îlots Astro, signaux Preact, préchargement
 * de Vite) : notice du paquet seul, sans ses dépendances (serveur). `[nom, paquet depuis lequel le résoudre]`.
 */
export const CLIENT_RUNTIME_ONLY = [
  ['astro'],
  ['@astrojs/preact'],
  ['@astrojs/preact-renderer', '@astrojs/preact'],
  ['@astrojs/runtime', '@astrojs/preact-renderer'],
  ['@preact/signals', '@astrojs/preact-renderer'],
  ['@preact/signals-core', '@preact/signals'],
  ['vite', 'astro'],
];
/** Licences propres à des composants inclus dans un paquet (code intégré ou fichiers que les outils peuvent servir). */
const NESTED_LICENSE_DIRS = {
  '@cantoo/pdf-lib': ['src/packages/standard-fonts', 'src/packages/upng'],
  'pdfjs-dist': ['cmaps', 'iccs', 'standard_fonts', 'wasm'],
};
/** Seule la partie de la licence qui concerne le code servi : celle de Vite liste ensuite ses dépendances côté Node. */
const EXCERPTS = { vite: (text) => text.split('# Licenses of bundled dependencies')[0] };

/**
 * Code tiers servi sans paquet npm propre : runtime Embind d'Emscripten et libde265 compilés dans le bundle libheif,
 * helpers Babel précompilés dans le runtime client d'Astro. Textes copiés des sources amont dans scripts/notices/.
 * `pkg` / `version` : paquet qui les apporte, pour que le test signale une mise à jour à vérifier.
 */
export const STATIC_NOTICES = [
  { key: 'emscripten@3.1.61', license: 'MIT OR NCSA', file: 'emscripten-3.1.61.txt', pkg: 'libheif-js', version: '1.23.5', note: 'Runtime JavaScript (Embind) compilé dans libheif-bundle.mjs' },
  { key: 'libde265@1.0.15', license: 'LGPL-3.0-or-later', file: 'libde265-1.0.15.txt', pkg: 'libheif-js', version: '1.23.5', note: 'Décodeur H.265 compilé dans libheif-bundle.mjs' },
  { key: '@babel/helpers', license: 'MIT', file: 'babel-helpers.txt', pkg: '@astrojs/runtime', note: 'Helpers précompilés dans le runtime client d’Astro' },
];

const LICENSE_FILE = /^(licen[cs]e|copying|notice)/i;

/** Résolution façon Node : premier `node_modules/<nom>` en remontant depuis `fromDir` (liens pnpm suivis). */
function packageDir(name, fromDir) {
  for (let dir = fromDir; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return realpathSync(candidate);
    if (dirname(dir) === dir) throw new Error(`Paquet introuvable : ${name} depuis ${fromDir}`);
  }
}

function licenseFiles(dir, sub = '') {
  return readdirSync(join(dir, sub))
    .filter((f) => LICENSE_FILE.test(f))
    .sort()
    .map((f) => join(sub, f));
}

export function collectNotices(roots = CLIENT_PACKAGES, shallow = CLIENT_RUNTIME_ONLY, cwd = process.cwd()) {
  const seen = new Map();
  const dirs = new Map();
  const visit = (name, fromDir, recurse = true) => {
    const dir = packageDir(name, fromDir);
    dirs.set(name, dir);
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    const key = `${pkg.name}@${pkg.version}`;
    if (seen.has(key)) return;
    const files = licenseFiles(dir);
    if (files.length === 0) throw new Error(`Aucun fichier de licence pour ${key} (${dir})`);
    for (const sub of NESTED_LICENSE_DIRS[name] ?? []) {
      const nested = licenseFiles(dir, sub);
      if (nested.length === 0) throw new Error(`Aucun fichier de licence dans ${key}/${sub}`);
      files.push(...nested);
    }
    const excerpt = EXCERPTS[name] ?? ((t) => t);
    const texts = files.map((f, i) => {
      const text = readFileSync(join(dir, f), 'utf8');
      return `${i === 0 ? '' : `--- ${f}\n\n`}${(i === 0 ? excerpt(text) : text).trim()}`;
    });
    seen.set(key, { key, license: pkg.license ?? '?', texts });
    if (recurse) for (const dep of Object.keys(pkg.dependencies ?? {})) visit(dep, dir);
  };
  for (const root of roots) visit(root, cwd);
  for (const [name, via] of shallow) {
    if (via && !dirs.has(via)) throw new Error(`${via} doit précéder ${name} dans la liste`);
    visit(name, via ? dirs.get(via) : cwd, false);
  }
  for (const n of STATIC_NOTICES) {
    const text = readFileSync(new URL(`notices/${n.file}`, import.meta.url), 'utf8').trim();
    seen.set(n.key, { key: n.key, license: n.license, texts: [`${n.note}.\n\n${text}`] });
  }
  return [...seen.values()].sort((a, b) => a.key.localeCompare(b.key));
}

export function renderNotices(notices) {
  const header = 'Licences des bibliothèques tierces servies par outils.cavdar.dev\n';
  return header + notices.map((n) => `\n${'='.repeat(72)}\n${n.key} (${n.license})\n${'='.repeat(72)}\n\n${n.texts.join('\n\n')}\n`).join('');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  writeFileSync('public/licences-tierces.txt', renderNotices(collectNotices()));
}
