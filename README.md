# outils.cavdar.dev

Suite d’outils gratuits pour les images et les documents PDF, exécutés intégralement dans le navigateur : aucun fichier envoyé, aucun compte, aucune publicité, aucun cookie.

**En ligne :** https://outils.cavdar.dev

## Outils en ligne

- [Ajouter un filigrane à un document](https://outils.cavdar.dev/filigrane-document) — filigrane texte sur PDF, carte d’identité ou photo (photo : orientation EXIF appliquée et métadonnées retirées ; PDF : annotations aplaties, les images intégrées peuvent garder leurs métadonnées).
- [Convertir HEIC, WebP, AVIF en JPG ou PNG](https://outils.cavdar.dev/heic-en-jpg) — conversion par lots et export ZIP, décodeur WASM `libheif-js` chargé uniquement en repli du décodage natif, suppression des données GPS/EXIF.
- [Fusionner, découper et organiser des PDF](https://outils.cavdar.dev/pdf-pages) — fusion multi-PDF, découpe, rotation, réordonnancement et suppression de pages avec nettoyage des références internes.

## Garanties et choix techniques

- **Confidentialité vérifiée automatiquement :** site statique sur Cloudflare Workers sans serveur applicatif ; politique CSP stricte (`connect-src 'self'`) appliquée au document **et** aux Web Workers (`public/_headers`), bloquant les requêtes réseau (fetch, images, scripts) vers tout autre domaine ; tests Playwright d’exfiltration qui échouent si une requête tente de sortir.
- **Traitements hors du thread principal :** file sérialisée de Web Workers (`src/lib/jobs.ts`) avec délai d’expiration, remplacement d’un worker planté, annulation et révocation des URL `blob:`.
- **Chaîne d’images partagée et budgets mémoire iOS :** lecture sans dépendance des dimensions d’en-tête (HEIF, JPEG, PNG, WebP) avant décodage (`src/lib/image.ts`), plafonds dédiés iPhone/iPad (25 Mpx décodés / 16 Mpx canvas) pour éviter la fermeture d’onglet sur Safari iOS.
- **Manipulation PDF bas niveau :** `@cantoo/pdf-lib` + `pdfjs-dist` servis en même origine (sans `quickjs`), neutralisation auto-testée des références vers les pages retirées (`src/tools/pdf-pages/copy.ts`) et réécriture des liens internes.
- **Qualité, accessibilité et licences :** tests unitaires Vitest, E2E Playwright sur Chromium, Firefox, WebKit et Mobile Safari, audit `@axe-core/playwright` sur toutes les pages du sitemap, déploiement exact de l’artefact testé, et vérification automatisée des licences tierces (dont `libheif-js` LGPL servi intact).

## Développement

Prérequis : Node 24+ et pnpm.

```bash
pnpm install
pnpm dev        # http://localhost:4321
pnpm check      # types (astro check), tests unitaires (Vitest), build
pnpm e2e        # Playwright sur Chromium, Firefox, WebKit et iPhone émulé
pnpm new-tool   # génère le squelette d'un nouvel outil
```

Stack : Astro 7 (sortie statique), îlots Preact, TypeScript, Web Workers, WebAssembly (`libheif-js`, `pdfjs-dist`), `@cantoo/pdf-lib`, Cloudflare Workers. Voir [AGENTS.md](AGENTS.md) pour les conventions.

## Licence

MIT. Les bibliothèques tierces gardent leur licence ; voir la page [Licences](https://outils.cavdar.dev/licences).
