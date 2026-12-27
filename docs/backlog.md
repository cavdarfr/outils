# Backlog

Plan complet : voir `PLAN.md` hors dépôt (revue du 2026-11-20). Statuts : idée, prévu, en cours, en ligne, abandonné.

**Projet gelé depuis le 27 décembre 2026 :** maintenance et sécurité des trois outils en ligne seulement, aucun nouvel outil. Les lignes « prévu » et « idée » ci-dessous sont conservées pour mémoire.

| Outil | Phase | Statut |
| --- | --- | --- |
| HEIC/WebP/AVIF → JPG/PNG | 0 | en ligne |
| Filigrane de document (lot, PDF multipages, suppression EXIF) | 1 | en ligne |
| PDF : fusion, découpe, rotation, réordonnancement, suppression de pages | 1 | en ligne |
| Emoji animés Slack/Discord | 1 | prévu |
| Supprimer les EXIF/GPS d'une photo (reprend la logique EXIF du filigrane, extraite dans `src/lib/` à ce 2e usage) | 1 | prévu |
| Compresser et redimensionner des images (`/compresser-image`, avec poids maximal ; chaîne d'images extraite d'abord dans `src/lib/` ; promesse dans `PLAN.md`) | 1 | abandonné (branche `tool/compresser-image` conservée) |
| Photo d'identité au format réglementaire + planche 10×15 | 2 | idée (prototype dans `labs/` d'abord) |
| Mini-jeux sous `/jeux/` | 3 | idée |
| Générateur de mèmes (modèles libres de droits) | 3 | idée |
| QR code Wi-Fi, salaire brut/net (taux à mettre à jour chaque année, risque de résultat faux) | 3 | idée |
| Signer un PDF (signature dessinée ou importée) | 3 | idée |
| PDF en JPG, JPG en PDF | 3 | idée |
| Scanner un document (4 coins, redressement de perspective, export PDF) | 3 | idée |
| Caviarder un PDF (page rastérisée, sinon le texte masqué reste extractible : le dire sur la page) | 3 | idée |
| Calcul HT/TTC | 3 | idée |
| Compteur de mots et de caractères | 3 | idée |
| Générateur de mots de passe | 3 | idée |
| Jours ouvrés entre deux dates (jours fériés français calculés) | 3 | idée |
| Jeux `/jeux/` (créations originales uniquement) : sudoku, nonogrammes, mots mêlés générés, jeu quotidien des départements, test de vitesse de frappe | 3 | idée |
| Compression PDF réelle | 4 | idée |
| Convertisseur JPEG XL (.jxl) ↔ JPG/PNG | à définir | idée |
| Facture simple (portage de FastFacture, sans serveur) | à définir | idée, décision en attente |
| Devis (même formulaire et PDF que la facture) | à définir | idée |
| Tirage au sort, roue à choix | à définir | idée |
| Jeu de mots quotidien en français (sous `/jeux/`) | à définir | idée |

## Features du site

| Feature | Statut |
| --- | --- |
| Pages de catégorie | idée (prévu par le plan) |
| Image OG par outil, générée au build depuis `meta.ts` | idée (prévu par le plan) |
| IndexNow au déploiement | idée (prévu par le plan) |
| Recherche et filtre sur l'accueil | idée (utile vers 10 outils) |
| PWA installable et hors ligne, avec cible de partage Android | idée |
| Coller une image (Ctrl+V) dans `Dropzone` | idée |
| Version anglaise | à décider (contredit le public francophone du plan) |

## Convertisseur JPEG XL

Référence : https://jpegxl.info/. Ajout à la feuille de route demandé le 26 novembre 2026 ; développement non commencé.

- Étudier la conversion JXL vers JPG/PNG et JPG/PNG vers JXL, entièrement dans le navigateur, sans envoi des fichiers à un serveur.
- Vérifier séparément le décodage et l'encodage WebAssembly : afficher du JXL n'implique pas de pouvoir en produire avec les API natives du navigateur.
- Choisir un codec compatible avec les licences du projet, servi depuis la même origine et chargé à la demande dans un worker ; mesurer le poids, la mémoire et le temps de traitement sur mobile.
- Préserver les originaux et préciser les effets de chaque conversion sur la qualité, la transparence, les couleurs/HDR et les métadonnées ; ne pas annoncer une conversion réversible pour tous les parcours.
- Avant réalisation, tester des images synthétiques, les fichiers invalides, les limites de taille et le parcours sur iPhone ; définir le périmètre selon les résultats.

## Propositions du 10 décembre 2026

Idées tirées d'une comparaison avec bored.com, retenues seulement si elles tiennent entièrement dans le navigateur, sans service tiers. Ordre proposé selon l'utilité et l'effort ; demande en France non mesurée. Celles qui recoupent une ligne du tableau (compression et redimensionnement, QR code, signature, calculateurs) n'y sont pas dupliquées.

- **Compresser et redimensionner des images** : même chaîne que le convertisseur HEIC (`Dropzone`, worker, canvas). Retenue le 16 décembre, abandonnée le 27 : voir le tableau.
- **Générateur de QR code** : lien, texte et Wi-Fi ; englobe la partie QR Wi-Fi de la ligne « QR code Wi-Fi, salaire brut/net ».
- **Signer un PDF** : signature dessinée, placée sur une page, avec `pdf-lib` ; complète la fusion et la découpe PDF. Ajoute une signature sans modifier les valeurs du document.
- **Facture simple** : portage de FastFacture (formulaire, modèle fixe, numérotation locale, PDF, sauvegarde JSON). Sans serveur, il perd le lien temporaire et son QR code, et le registre d'empreintes ; le PDF se partage par la feuille de partage du téléphone. Ne rien promettre sur la facturation électronique obligatoire entre professionnels (septembre 2027).
- **Devis** : même formulaire et même PDF que la facture, une fois celle-ci portée.
- **Calculateurs** : HT/TTC et TVA, pourcentages, jours ouvrés entre deux dates ; logique pure, une page par calculateur.
- **Tirage au sort, roue à choix** : petit outil ludique.
- **Jeu de mots quotidien** : rendez-vous quotidien, à rattacher aux mini-jeux `/jeux/`.

Écartés : charges de micro-entrepreneur et salaire brut/net tant que personne ne s'engage à mettre les taux à jour chaque année ; annuaire de liens, multijoueur, IA, radios et actualités (service tiers ou serveur).
