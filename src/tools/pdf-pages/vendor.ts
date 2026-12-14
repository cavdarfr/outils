/**
 * Fichiers de pdfjs-dist que pdf.js charge à la demande (wasm, polices standard, CMap, profil ICC),
 * copiés tels que publiés par scripts/copy-vendor.mjs. La version doit correspondre au paquet installé :
 * un test le vérifie.
 */
export const PDFJS_VERSION = '6.5.438';
export const PDFJS_ASSETS = `/vendor/pdfjs-dist/${PDFJS_VERSION}/`;
