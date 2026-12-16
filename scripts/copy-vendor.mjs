// Copie dans public/vendor/ des fichiers tiers servis tels que publiés sur npm (sans passer par Vite),
// à un chemin versionné.
import { copyFileSync, cpSync, mkdirSync, readFileSync, rmSync } from 'node:fs';

const version = (name) => JSON.parse(readFileSync(`node_modules/${name}/package.json`, 'utf8')).version;

// libheif-js : bibliothèque LGPL servie sans modification, dans un fichier séparé à adresse fixe.
const heif = `public/vendor/libheif-js/${version('libheif-js')}`;
mkdirSync(heif, { recursive: true });
copyFileSync('node_modules/libheif-js/libheif-wasm/libheif-bundle.mjs', `${heif}/libheif-bundle.mjs`);
copyFileSync('node_modules/libheif-js/LICENSE', `${heif}/LICENSE.txt`);
// Licence de libheif compilé dans le bundle (LGPL-3.0, avec le texte de la GPL-3.0 qu'elle complète).
copyFileSync('node_modules/libheif-js/libheif-wasm/LICENSE', `${heif}/LICENSE-libheif.txt`);

// pdfjs-dist : fichiers que pdf.js charge lui-même à la demande (décodeurs wasm JPEG 2000, JBIG2 et
// gestion des couleurs, polices standard, CMap, profil ICC), avec leurs licences. Le moteur JavaScript
// de formulaires (quickjs) n'est pas copié : l'outil ne l'utilise pas.
const pdfjs = `public/vendor/pdfjs-dist/${version('pdfjs-dist')}`;
rmSync(pdfjs, { recursive: true, force: true });
mkdirSync(pdfjs, { recursive: true });
copyFileSync('node_modules/pdfjs-dist/LICENSE', `${pdfjs}/LICENSE.txt`);
cpSync('node_modules/pdfjs-dist/wasm', `${pdfjs}/wasm`, { recursive: true, filter: (src) => !/quickjs/i.test(src) });
for (const dir of ['standard_fonts', 'cmaps', 'iccs']) cpSync(`node_modules/pdfjs-dist/${dir}`, `${pdfjs}/${dir}`, { recursive: true });
