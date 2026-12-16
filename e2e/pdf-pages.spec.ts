import AxeBuilder from '@axe-core/playwright';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFString } from '@cantoo/pdf-lib';
import { readFile } from 'node:fs/promises';
import { unzipSync } from 'fflate';
import { expect, test, type Download, type Page } from '@playwright/test';
import { gotoTool, guardNetwork, recordCspViolations } from './helpers';
import { PDFJS_ASSETS } from '../src/tools/pdf-pages/vendor';

const A = 'fixtures/pdf-pages-a.pdf';
const B = 'fixtures/pdf-pages-b.pdf';

// Largeurs des pages des fixtures (scripts/make-pdf-pages-fixtures.mjs) : elles identifient chaque page produite.
const WIDTH = { A1: 595.28, A2: 419.53, A3: 595.28, B1: 841.89, B2: 612 };

/** Messages de console des pages et des workers : violations de CSP, erreurs. */
function watchConsole(page: Page) {
  const problems: string[] = [];
  page.on('console', (msg) => {
    const text = msg.text();
    if (/Content.Security.Policy|Refused to|CSP/i.test(text)) problems.push(text);
  });
  page.on('pageerror', (error) => problems.push(error.message));
  return problems;
}

/** Fichiers de pdf.js chargés pendant le test, avec leur statut HTTP. */
function watchAssets(page: Page) {
  const loaded = new Map<string, number>();
  page.on('response', (res) => {
    const path = new URL(res.url()).pathname;
    if (path.startsWith(PDFJS_ASSETS)) loaded.set(path.slice(PDFJS_ASSETS.length), res.status());
  });
  return loaded;
}

async function readPdf(source: Download | Uint8Array) {
  const doc = await PDFDocument.load(source instanceof Uint8Array ? source : await readFile(await source.path()));
  return doc.getPages().map((p) => ({ width: Math.round(p.getWidth() * 100) / 100, rotation: p.getRotation().angle }));
}

const tile = (page: Page, key: string) => page.locator(`[data-page-key="${key}"]`);

async function waitThumbnails(page: Page, count: number) {
  await expect(page.locator('.pdfp-page')).toHaveCount(count, { timeout: 30_000 });
  // Les miniatures ne sont rendues qu'à l'approche de l'écran : chaque page est amenée à l'écran.
  for (const item of await page.locator('.pdfp-page').all()) {
    await item.scrollIntoViewIfNeeded();
    await expect(item.locator('.pdfp-thumb img')).toHaveCount(1, { timeout: 30_000 });
  }
  // Toutes les miniatures décodées, aucune en échec.
  await expect
    .poll(() => page.locator('.pdfp-thumb img').evaluateAll((imgs) => imgs.every((i) => (i as HTMLImageElement).complete && (i as HTMLImageElement).naturalWidth > 0)))
    .toBe(true);
  await expect(page.getByText('Aperçu indisponible')).toHaveCount(0);
}

test.beforeEach(async ({ page }) => {
  await recordCspViolations(page);
});

test('la page se charge, accessible, sans requête externe', async ({ page, baseURL }) => {
  const guard = guardNetwork(page, baseURL!);
  await gotoTool(page, '/pdf-pages');
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
  await guard.assertClean();
});

test('fusionne deux PDF : rotation, suppression, réordonnancement au clavier', async ({ page, baseURL }) => {
  const guard = guardNetwork(page, baseURL!);
  const problems = watchConsole(page);
  const assets = watchAssets(page);
  await gotoTool(page, '/pdf-pages');
  await page.getByTestId('file-input').setInputFiles([A, B]);
  await waitThumbnails(page, 5);
  await expect(page.locator('.file[data-status="ok"]')).toHaveCount(2);

  // Les fixtures obligent pdf.js à charger ses ressources, toutes depuis le site : JPEG 2000,
  // couleurs CMJN (wasm + profil ICC), police standard non incorporée, CMap prédéfinie.
  for (const asset of ['wasm/openjpeg.wasm', 'wasm/qcms_bg.wasm', 'iccs/CGATS001Compat-v2-micro.icc', 'standard_fonts/LiberationSans-Regular.ttf', 'cmaps/UniGB-UCS2-H.bcmap']) {
    expect(assets.get(asset), asset).toBe(200);
  }
  // Les modules wasm se compilent sous la CSP des workers ('wasm-unsafe-eval') : pdf.js ne s'est pas
  // rabattu sur ses décodeurs JavaScript. Le profil ICC n'est lu qu'une fois qcms compilé.
  expect([...assets.keys()].filter((a) => a.includes('nowasm'))).toEqual([]);

  // L'interface avec des pages affichées reste accessible.
  const axe = await new AxeBuilder({ page }).include('.tool').analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);

  // Rotation de A2, suppression de A3.
  await tile(page, '1:1').getByRole('button', { name: /Tourner la page 2/ }).click();
  await expect(tile(page, '1:1').locator('.pdfp-thumb')).toHaveClass(/rot-90/);
  await tile(page, '1:2').getByRole('button', { name: /Supprimer la page 3/ }).click();
  await expect(page.locator('.pdfp-page')).toHaveCount(4);

  // B2 (dernière) remonte de deux places au clavier ; le focus reste sur son bouton.
  const before = tile(page, '2:1').locator('[data-action="before"]');
  await before.focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await expect(page.locator('.pdfp-page').nth(1)).toHaveAttribute('data-page-key', '2:1');
  await expect.poll(() => page.evaluate(() => document.activeElement?.closest('[data-page-key]')?.getAttribute('data-page-key'))).toBe('2:1');
  await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-action'))).toBe('before');
  await expect(page.getByRole('status')).toContainText('déplacée en position 2 sur 4');

  // B1 (déjà tournée de 90° dans son fichier) sélectionnée puis tournée : 180° au total.
  await tile(page, '2:0').getByRole('checkbox').check();
  await page.getByRole('button', { name: '↻ Tourner à droite' }).click();

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    (async () => {
      await page.getByRole('button', { name: 'Créer le PDF' }).click();
      await page.locator('.results .file[data-status="ok"]').getByRole('link', { name: 'Télécharger' }).click();
    })(),
  ]);
  expect(download.suggestedFilename()).toBe('fusion.pdf');
  expect(await readPdf(download)).toEqual([
    { width: WIDTH.A1, rotation: 0 },
    { width: WIDTH.B2, rotation: 0 },
    { width: WIDTH.A2, rotation: 90 },
    { width: WIDTH.B1, rotation: 180 },
  ]);

  await guard.assertClean();
  expect(problems).toEqual([]);
});

test('glisser-déposer une page à la souris', async ({ page, isMobile }) => {
  test.skip(isMobile, 'Souris uniquement ; le toucher passe par les mêmes événements pointeur.');
  await gotoTool(page, '/pdf-pages');
  await page.getByTestId('file-input').setInputFiles(A);
  await waitThumbnails(page, 3);
  const handle = tile(page, '1:2').locator('.pdfp-handle');
  await handle.hover();
  // Après le survol : la page a pu défiler.
  const target = await tile(page, '1:0').boundingBox();
  await page.mouse.down();
  await page.mouse.move(target!.x + 10, target!.y + target!.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect(page.locator('.pdfp-page').first()).toHaveAttribute('data-page-key', '1:2');
  await expect(page.getByRole('status')).toContainText('déplacée en position 1 sur 3');
});

test('découpe : un PDF par page en ZIP, puis par plages', async ({ page, baseURL }) => {
  const guard = guardNetwork(page, baseURL!);
  await gotoTool(page, '/pdf-pages');
  await page.getByTestId('file-input').setInputFiles(A);
  await waitThumbnails(page, 3);

  await page.getByText('Un PDF par page', { exact: true }).click();
  await page.getByRole('button', { name: 'Créer 3 PDF' }).click();
  await expect(page.locator('.results .file[data-status="ok"]')).toHaveCount(3, { timeout: 30_000 });
  const [zip] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Tout télécharger (ZIP)' }).click()]);
  expect(zip.suggestedFilename()).toBe('pdf-pages-a.zip');
  const entries = unzipSync(new Uint8Array(await readFile(await zip.path())));
  expect(Object.keys(entries).sort()).toEqual(['pdf-pages-a-page-1.pdf', 'pdf-pages-a-page-2.pdf', 'pdf-pages-a-page-3.pdf']);
  const second = await PDFDocument.load(entries['pdf-pages-a-page-2.pdf']!);
  expect(second.getPageCount()).toBe(1);
  expect(Math.round(second.getPage(0).getWidth() * 100) / 100).toBe(WIDTH.A2);

  await page.getByText('Par plages', { exact: true }).click();
  const ranges = page.getByRole('textbox', { name: /Plages de pages/ });
  await ranges.fill('2-1');
  await expect(page.getByText(/Plage à l.envers/)).toBeVisible();
  await expect(page.getByRole('button', { name: /Créer/ })).toBeDisabled();
  await ranges.fill('1-2, 3');
  await page.getByRole('button', { name: 'Créer 2 PDF' }).click();
  const results = page.locator('.results .file[data-status="ok"]');
  await expect(results).toHaveCount(2, { timeout: 30_000 });
  await expect(results.locator('.file-name')).toHaveText(['pdf-pages-a-pages-1-2.pdf', 'pdf-pages-a-page-3.pdf']);
  const [first] = await Promise.all([page.waitForEvent('download'), results.first().getByRole('link', { name: 'Télécharger' }).click()]);
  expect((await readPdf(first)).map((p) => p.width)).toEqual([WIDTH.A1, WIDTH.A2]);
  await guard.assertClean();
});

test('signale les fichiers illisibles, protégés ou qui ne sont pas des PDF', async ({ page, baseURL }) => {
  const guard = guardNetwork(page, baseURL!);
  await gotoTool(page, '/pdf-pages');
  const fixture = async (path: string) => ({ name: path.split('/').pop()!, mimeType: 'application/pdf', buffer: await readFile(path) });
  await page.getByTestId('file-input').setInputFiles([
    await fixture('fixtures/pdf-pages-corrompu.pdf'),
    await fixture('fixtures/pdf-pages-protege.pdf'),
    { name: 'notes.pdf', mimeType: 'application/pdf', buffer: Buffer.from('bonjour, je ne suis pas un PDF') },
  ]);
  const files = page.locator('.file');
  await expect(files.nth(0)).toHaveAttribute('data-status', 'erreur', { timeout: 30_000 });
  await expect(files.nth(0).locator('.file-detail')).toContainText('PDF illisible ou endommagé');
  await expect(files.nth(1)).toHaveAttribute('data-status', 'erreur', { timeout: 30_000 });
  await expect(files.nth(1).locator('.file-detail')).toContainText('protégé par un mot de passe');
  await expect(files.nth(2)).toHaveAttribute('data-status', 'erreur', { timeout: 30_000 });
  await expect(files.nth(2).locator('.file-detail')).toContainText("n'est pas un PDF");
  await expect(page.locator('.pdfp-page')).toHaveCount(0);

  // Un PDF valide ajouté ensuite fonctionne normalement.
  await page.getByTestId('file-input').setInputFiles(B);
  await waitThumbnails(page, 2);
  await guard.assertClean();
});

test('les fichiers de pdf.js sont servis sans modification', async ({ request }) => {
  for (const file of ['wasm/openjpeg.wasm', 'wasm/jbig2.wasm', 'wasm/qcms_bg.wasm', 'standard_fonts/FoxitSerif.pfb', 'cmaps/UniGB-UCS2-H.bcmap']) {
    const served = Buffer.from(await (await request.get(`${PDFJS_ASSETS}${file}`)).body());
    expect(served.equals(await readFile(`node_modules/pdfjs-dist/${file}`)), file).toBe(true);
  }
  expect(await (await request.get(`${PDFJS_ASSETS}LICENSE.txt`)).text()).toContain('Apache License');
  // Polices Liberation : texte de la licence servi à côté des polices, lien depuis la page des licences.
  expect(await (await request.get(`${PDFJS_ASSETS}standard_fonts/LICENSE_LIBERATION`)).text()).toContain('LIBERATION FONT SOFTWARE');
  const licences = await (await request.get('/licences')).text();
  expect(licences).toContain(`${PDFJS_ASSETS}standard_fonts/LICENSE_LIBERATION`);
  expect(licences).toContain('https://github.com/liberationfonts/liberation-fonts');
  expect(licences).toContain('https://deb.debian.org/debian/pool/main/f/fonts-liberation/fonts-liberation_1.07.4.orig.tar.gz');
});

test('une modification retire les PDF déjà créés', async ({ page }) => {
  await gotoTool(page, '/pdf-pages');
  await page.getByTestId('file-input').setInputFiles(A);
  await waitThumbnails(page, 3);
  await page.getByRole('button', { name: 'Créer le PDF' }).click();
  const results = page.locator('.results .file[data-status="ok"]');
  await expect(results).toHaveCount(1, { timeout: 30_000 });

  await tile(page, '1:0').getByRole('button', { name: /Tourner la page 1/ }).click();
  await expect(page.locator('.results')).toHaveCount(0);
  await expect(page.getByRole('status')).toContainText('Les PDF créés avant cette modification sont retirés');

  // Même chose en changeant le mode de découpe.
  await page.getByRole('button', { name: 'Créer le PDF' }).click();
  await expect(results).toHaveCount(1, { timeout: 30_000 });
  await page.getByText('Un PDF par page', { exact: true }).click();
  await expect(page.locator('.results')).toHaveCount(0);
});

test('liens internes : rattachés aux pages gardées, retirés vers une page supprimée', async ({ page }) => {
  await gotoTool(page, '/pdf-pages');
  await page.getByTestId('file-input').setInputFiles('fixtures/pdf-pages-liens.pdf');
  await waitThumbnails(page, 3);
  await tile(page, '1:2').getByRole('button', { name: /Supprimer la page 3/ }).click();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    (async () => {
      await page.getByRole('button', { name: 'Créer le PDF' }).click();
      await page.locator('.results .file[data-status="ok"]').getByRole('link', { name: 'Télécharger' }).click();
    })(),
  ]);
  const doc = await PDFDocument.load(await readFile(await download.path()));
  const pageObjects = doc.context.enumerateIndirectObjects().filter(([, obj]) => obj instanceof PDFDict && obj.get(PDFName.of('Type')) === PDFName.of('Page'));
  // Aucune page supprimée recopiée en douce par un lien : 2 objets page, 2 pages.
  expect(pageObjects).toHaveLength(2);
  // Page 1 : seul le lien GoTo vers la page 2 reste (les deux liens vers la page 3 sont retirés).
  const annots = doc.getPage(0).node.Annots()!.asArray().map((e) => doc.context.lookup(e, PDFDict));
  expect(annots).toHaveLength(1);
  const action = doc.context.lookup(annots[0]!.get(PDFName.of('A')), PDFDict);
  const target = doc.context.lookup(action.get(PDFName.of('D')), PDFArray).get(0);
  expect(target).toBe(doc.getPage(1).ref);
  // La note de la page 2 suit sa page.
  expect(doc.getPage(1).node.Annots()!.size()).toBe(1);
});

/** Objets /Type /Page du fichier : un de plus que de pages signifie une page écartée restée dans le fichier. */
function pageObjects(doc: PDFDocument) {
  return doc.context.enumerateIndirectObjects().filter(([, obj]) => obj instanceof PDFDict && obj.get(PDFName.of('Type')) === PDFName.of('Page')).length;
}

async function createAndDownload(page: Page) {
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    (async () => {
      await page.getByRole('button', { name: 'Créer le PDF' }).click();
      await page.locator('.results .file[data-status="ok"]').getByRole('link', { name: 'Télécharger' }).click();
    })(),
  ]);
  return PDFDocument.load(await readFile(await download.path()));
}

test('cas limites : chaîne de liens, action partagée, champ dont un widget est sur une page écartée', async ({ page }) => {
  await gotoTool(page, '/pdf-pages');
  await page.getByTestId('file-input').setInputFiles('fixtures/pdf-pages-pieges.pdf');
  await waitThumbnails(page, 4);
  // Pages 3 et 4 écartées : la page 3 est visée par un /Next, la page 4 porte l'autre widget du champ.
  await tile(page, '1:3').getByRole('button', { name: /Supprimer la page 4/ }).click();
  await tile(page, '1:2').getByRole('button', { name: /Supprimer la page 3/ }).click();
  const doc = await createAndDownload(page);
  const name = PDFName.of;
  expect(doc.getPageCount()).toBe(2);
  expect(pageObjects(doc)).toBe(2);
  // Lien 1 : GoTo page 2 gardé (sa suite vers la page 3 ne mène plus nulle part). Liens 2 et 3 (action partagée) : page 2.
  const links = doc.getPage(0).node.Annots()!.asArray().map((e) => doc.context.lookup(e, PDFDict));
  const targets = links.slice(0, 3).map((link) => doc.context.lookup(doc.context.lookup(link.get(name('A')), PDFDict).get(name('D')), PDFArray).get(0));
  expect(targets).toEqual([doc.getPage(1).ref, doc.getPage(1).ref, doc.getPage(1).ref]);
  // Plus de formulaire : le widget de la page 2 devient un /Stamp avec son apparence.
  expect(doc.catalog.has(name('AcroForm'))).toBe(false);
  const stamps = (doc.getPage(1).node.Annots()?.asArray() ?? []).map((e) => doc.context.lookup(e, PDFDict)).filter((a) => a.get(name('Subtype')) === name('Stamp'));
  expect(stamps).toHaveLength(1);
  expect(stamps[0]!.has(name('AP'))).toBe(true);
  expect(stamps[0]!.has(name('Parent'))).toBe(false);
});

test('un formulaire dont l’affichage dépend du lecteur est refusé à la création ; l’erreur disparaît quand le plan change', async ({ page }) => {
  // PDF synthétique : un champ texte sans apparence enregistrée, /NeedAppearances vrai.
  const doc = await PDFDocument.create();
  const pdfPage = doc.addPage([300, 200]);
  const widget = doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Widget', FT: 'Tx', V: PDFString.of('valeur'), Rect: [20, 80, 280, 110], P: pdfPage.ref }));
  pdfPage.node.set(PDFName.of('Annots'), doc.context.obj([widget]));
  doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: [widget], NeedAppearances: true }));
  await gotoTool(page, '/pdf-pages');
  await page.getByTestId('file-input').setInputFiles({ name: 'formulaire.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await doc.save()) });
  await waitThumbnails(page, 1);
  await page.getByRole('button', { name: 'Créer le PDF' }).click();
  await expect(page.getByText("formulaire.pdf : Ce PDF contient un formulaire dont l'affichage dépend du lecteur ; il ne peut pas être traité sans risque de perdre des valeurs.")).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.locator('.results')).toHaveCount(0);
  await tile(page, '1:0').getByRole('button', { name: /Tourner la page 1/ }).click();
  await expect(page.getByText("Ce PDF contient un formulaire dont l'affichage dépend du lecteur")).toHaveCount(0);
});

test('un calque masqué reste masqué', async ({ page }) => {
  await gotoTool(page, '/pdf-pages');
  await page.getByTestId('file-input').setInputFiles(['fixtures/pdf-pages-calques.pdf', A]);
  await waitThumbnails(page, 4);
  const doc = await createAndDownload(page);
  const props = doc.context.lookup(doc.catalog.get(PDFName.of('OCProperties')), PDFDict);
  const config = doc.context.lookup(props.get(PDFName.of('D')), PDFDict);
  const off = doc.context.lookup(config.get(PDFName.of('OFF')), PDFArray).asArray();
  expect(off).toHaveLength(1);
  // Le calque caché est celui que cite la page (même objet), sous le nom « Masqué ».
  const cited = doc.getPage(0).node.Resources()!.lookup(PDFName.of('Properties'), PDFDict).get(PDFName.of('Cache'));
  expect(cited).toBe(off[0]);
  expect(doc.context.lookup(off[0]!, PDFDict).lookup(PDFName.of('Name'), PDFString).decodeText()).toBe('Masqué');
});

test('un fichier déposé pendant la création rend le résultat périmé', async ({ page }) => {
  // La création attend le module d'écriture des PDF, retardé ici : B est déposé pendant la création.
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.context().route(/\/_astro\/copy-[^/]+\.js$/, async (route) => {
    await held;
    await route.continue();
  });
  await gotoTool(page, '/pdf-pages');
  await page.getByTestId('file-input').setInputFiles(A);
  await waitThumbnails(page, 3);
  await page.getByRole('button', { name: 'Créer le PDF' }).click();
  await expect(page.getByRole('button', { name: /Création/ })).toBeVisible();
  await page.getByTestId('file-input').setInputFiles(B);
  await expect(page.locator('.file[data-status="chargement"]')).toHaveCount(1);
  release();
  await expect(page.getByText('Les pages ont changé pendant la création')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('.results')).toHaveCount(0);
  await expect(page.locator('.pdfp-page')).toHaveCount(5, { timeout: 30_000 });
  await expect(page.locator('.results')).toHaveCount(0);
});

test('une modification pendant la préparation du ZIP annule son téléchargement', async ({ page }) => {
  await gotoTool(page, '/pdf-pages');
  await page.getByTestId('file-input').setInputFiles(A);
  await waitThumbnails(page, 3);
  await page.getByText('Un PDF par page', { exact: true }).click();
  await page.getByRole('button', { name: 'Créer 3 PDF' }).click();
  await expect(page.locator('.results .file[data-status="ok"]')).toHaveCount(3, { timeout: 30_000 });
  // Lecture des PDF ralentie pour l'archive : la modification arrive pendant sa préparation.
  await page.evaluate(() => {
    const read = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = function () {
      return new Promise((resolve) => setTimeout(resolve, 800)).then(() => read.call(this));
    };
  });
  let downloads = 0;
  page.on('download', () => downloads++);
  await page.getByRole('button', { name: 'Tout télécharger (ZIP)' }).click();
  await tile(page, '1:0').getByRole('button', { name: /Tourner la page 1/ }).click();
  await expect(page.getByRole('status')).toContainText('Archive abandonnée', { timeout: 10_000 });

  // Même chose avec « Tout effacer ».
  await page.getByRole('button', { name: 'Créer 3 PDF' }).click();
  await expect(page.locator('.results .file[data-status="ok"]')).toHaveCount(3, { timeout: 30_000 });
  await page.getByRole('button', { name: 'Tout télécharger (ZIP)' }).click();
  await page.getByRole('button', { name: 'Tout effacer' }).click();
  await expect(page.getByRole('status')).toContainText('Archive abandonnée', { timeout: 10_000 });
  await page.waitForTimeout(500);
  expect(downloads).toBe(0);
});

test('monter un fichier en tête garde le focus sur ses boutons', async ({ page }) => {
  await gotoTool(page, '/pdf-pages');
  await page.getByTestId('file-input').setInputFiles([A, B]);
  await expect(page.locator('.pdfp-page')).toHaveCount(5, { timeout: 30_000 });
  await page.getByRole('button', { name: 'Monter pdf-pages-b.pdf' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.pdfp-page').first()).toHaveAttribute('data-page-key', '2:0');
  // « Monter » est désactivé en tête : le focus passe à « Descendre » du même fichier.
  await expect(page.getByRole('button', { name: 'Descendre pdf-pages-b.pdf' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('.pdfp-page').first()).toHaveAttribute('data-page-key', '1:0');
  await expect(page.getByRole('button', { name: 'Monter pdf-pages-b.pdf' })).toBeFocused();
});

test('une modification révoque aussitôt le lien de l’ancien PDF, sans attendre l’affichage', async ({ page }) => {
  await gotoTool(page, '/pdf-pages');
  await page.getByTestId('file-input').setInputFiles(A);
  await waitThumbnails(page, 3);
  const result = page.locator('.results .file[data-status="ok"]');
  await page.evaluate(() => {
    const revoked: string[] = [];
    (window as unknown as { revoked: string[] }).revoked = revoked;
    const revoke = URL.revokeObjectURL;
    URL.revokeObjectURL = (url: string) => {
      revoked.push(url);
      revoke.call(URL, url);
    };
  });
  /** Dans une seule tâche : modification par `act`, puis état immédiat de l'ancien lien. */
  const linkAfter = (act: string) =>
    page.evaluate((act) => {
      const href = document.querySelector<HTMLAnchorElement>('.results .file[data-status="ok"] a')!.href;
      if (act === 'rotate') document.querySelector<HTMLButtonElement>('[data-page-key="1:0"] [data-action="rotate"]')!.click();
      if (act === 'mode') document.querySelector<HTMLInputElement>('input[name="pdfp-mode"][value="each"]')!.click();
      if (act === 'ranges') {
        const input = document.querySelector<HTMLInputElement>('.pdfp-output input[type="text"]')!;
        input.value = '1-2';
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
      // La CSP interdit de relire un lien blob: par fetch : les révocations sont relevées à la source.
      return (window as unknown as { revoked: string[] }).revoked.includes(href) ? 'révoqué' : 'actif';
    }, act);

  await page.getByRole('button', { name: 'Créer le PDF' }).click();
  await expect(result).toHaveCount(1, { timeout: 30_000 });
  expect(await linkAfter('rotate')).toBe('révoqué');

  await page.getByRole('button', { name: 'Créer le PDF' }).click();
  await expect(result).toHaveCount(1, { timeout: 30_000 });
  expect(await linkAfter('mode')).toBe('révoqué');

  await page.getByText('Par plages', { exact: true }).click();
  await page.locator('.pdfp-output input[type="text"]').fill('1');
  await page.getByRole('button', { name: /^Créer/ }).click();
  await expect(result).toHaveCount(1, { timeout: 30_000 });
  expect(await linkAfter('ranges')).toBe('révoqué');
});

test('une modification au moment du ZIP empêche son téléchargement, sans délai artificiel', async ({ page }) => {
  await gotoTool(page, '/pdf-pages');
  await page.getByTestId('file-input').setInputFiles(A);
  await waitThumbnails(page, 3);
  await page.getByText('Un PDF par page', { exact: true }).click();
  let downloads = 0;
  page.on('download', () => downloads++);
  const results = page.locator('.results .file[data-status="ok"]');
  // Dans une seule tâche, sans laisser l'interface se mettre à jour : modification puis ZIP, et l'inverse.
  for (const steps of [['rotate', 'zip'], ['zip', 'rotate']]) {
    await page.getByRole('button', { name: 'Créer 3 PDF' }).click();
    await expect(results).toHaveCount(3, { timeout: 30_000 });
    await page.evaluate((steps) => {
      for (const step of steps) {
        if (step === 'rotate') document.querySelector<HTMLButtonElement>('[data-page-key="1:0"] [data-action="rotate"]')!.click();
        else [...document.querySelectorAll('button')].find((b) => b.textContent!.includes('Tout télécharger'))!.click();
      }
    }, steps);
    await expect(page.locator('.results')).toHaveCount(0);
  }
  // Une archive démarrée se termine en quelques millisecondes : au-delà, rien ne doit être arrivé.
  await page.waitForTimeout(1000);
  expect(downloads).toBe(0);
});

test('l’aide ne promet pas d’assainir le fichier', async ({ page }) => {
  await gotoTool(page, '/pdf-pages');
  const help = page.locator('main');
  await expect(help).toContainText("Ne l'utilisez pas pour retirer une information confidentielle");
  await expect(help).toContainText("Une page retirée n'est plus dans le document");
  // Formulaires : l'aspect conservé est celui enregistré dans le PDF, que certains lecteurs redessinent.
  await expect(help).toContainText("L'aspect conservé est celui qui est enregistré dans le PDF");
  await expect(help).toContainText('certains lecteurs, comme celui de Safari, redessinent les champs à leur manière');
  // Plafond des PDF produits (pièces jointes recopiées).
  await expect(help).toContainText('ne peuvent dépasser, ensemble, 300 Mo sur un ordinateur et 150 Mo sur iPhone et iPad');
  // Plafonds de la découpe par plages.
  await expect(help).toContainText('il ne peut y avoir plus de plages que de pages');
  await expect(help).toContainText('dans la limite de 5 000 pages');
  // Aucune promesse de retrait des pièces jointes ou des scripts.
  const text = await help.innerText();
  expect(text).not.toMatch(/pièces jointes sont retirées/i);
  expect(text).not.toMatch(/scripts?[^.]*sont retirés/i);
});

test('une nouvelle création au moment du ZIP empêche le téléchargement de l’ancienne archive', async ({ page }) => {
  await gotoTool(page, '/pdf-pages');
  await page.getByTestId('file-input').setInputFiles(A);
  await waitThumbnails(page, 3);
  await page.getByText('Un PDF par page', { exact: true }).click();
  let downloads = 0;
  page.on('download', () => downloads++);
  const results = page.locator('.results .file[data-status="ok"]');
  await page.getByRole('button', { name: 'Créer 3 PDF' }).click();
  await expect(results).toHaveCount(3, { timeout: 30_000 });
  // Dans une seule tâche : ZIP de l'ancien résultat, puis nouvelle création.
  await page.evaluate(() => {
    const button = (label: string) => [...document.querySelectorAll('button')].find((b) => b.textContent!.includes(label))!;
    button('Tout télécharger').click();
    button('Créer 3 PDF').click();
  });
  await expect(results).toHaveCount(3, { timeout: 30_000 });
  await page.waitForTimeout(1000);
  expect(downloads).toBe(0);
});

test('annexe signalée, suppression annulable, aucun retour des pages après retrait du fichier', async ({ page, baseURL }) => {
  const guard = guardNetwork(page, baseURL!);
  await gotoTool(page, '/pdf-pages');
  const doc = await PDFDocument.create();
  doc.addPage();
  doc.addPage();
  await doc.attach(new TextEncoder().encode('Exemple'), 'annexe.txt');
  await page.getByTestId('file-input').setInputFiles({ name: 'dossier.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await doc.save()) });
  await expect(page.locator('.pdfp-notice')).toContainText('1 pièce jointe détectée', { timeout: 30_000 });
  await tile(page, '1:0').locator('[data-action=delete]').click();
  await expect(page.locator('.pdfp-page')).toHaveCount(1);
  await expect(page.locator('.pdfp-notice')).toContainText('1 pièce jointe détectée');
  await page.getByRole('button', { name: 'Créer le PDF' }).click();
  await expect(page.locator('.results a')).toHaveCount(1);
  const undo = page.getByRole('button', { name: 'Annuler la suppression' });
  await undo.click();
  await expect(page.locator('.results a')).toHaveCount(0);
  await expect(page.locator('.pdfp-page')).toHaveCount(2);
  await expect(page.locator('.pdfp-page').first()).toHaveAttribute('data-page-key', '1:0');
  await tile(page, '1:0').locator('[data-action=delete]').click();
  await page.getByRole('button', { name: 'Retirer dossier.pdf' }).click();
  await expect(undo).toHaveCount(0);
  await page.getByTestId('file-input').setInputFiles(A);
  await expect(page.locator('.pdfp-page')).toHaveCount(3);
  await expect(undo).toHaveCount(0);
  await guard.assertClean();
});

test('fusion, annulation et retour à l’éditeur après téléchargement du PDF puis du ZIP', async ({ page, baseURL }) => {
  const guard = guardNetwork(page, baseURL!);
  await gotoTool(page, '/pdf-pages');
  await page.getByTestId('file-input').setInputFiles([A, B]);
  await waitThumbnails(page, 5);
  const third = tile(page, '1:2');
  await third.locator('[data-action=rotate]').click();
  await third.locator('[data-action=delete]').click();
  await expect(page.locator('.pdfp-page')).toHaveCount(4);
  await page.getByRole('button', { name: 'Annuler la suppression' }).click();
  await expect(third.locator('[data-action=rotate]')).toBeFocused();
  await expect(third.locator('.pdfp-thumb')).toHaveClass(/rot-90/);

  const expected = [
    { width: WIDTH.A1, rotation: 0 },
    { width: WIDTH.A2, rotation: 0 },
    { width: WIDTH.A3, rotation: 90 },
    { width: WIDTH.B1, rotation: 90 },
    { width: WIDTH.B2, rotation: 0 },
  ];
  const toExport = page.getByRole('link', { name: 'Aller à l’export' });
  const toEditor = page.getByRole('link', { name: 'Retour à l’éditeur' });
  await toExport.click();
  await page.getByRole('button', { name: 'Créer le PDF' }).click();
  const [pdf] = await Promise.all([page.waitForEvent('download'), page.locator('.results a').click()]);
  expect(pdf.suggestedFilename()).toBe('fusion.pdf');
  expect(await readPdf(pdf)).toEqual(expected);
  await toEditor.click();
  await expect(page.locator('#pdfp-pages')).toBeInViewport();
  await expect(page.locator('.pdfp-page')).toHaveCount(5);
  await expect(third.locator('.pdfp-thumb')).toHaveClass(/rot-90/);

  await toExport.click();
  await page.getByText('Un PDF par page', { exact: true }).click();
  await expect(page.locator('.results')).toHaveCount(0);
  await page.getByRole('button', { name: 'Créer 5 PDF' }).click();
  const [zip] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Tout télécharger (ZIP)' }).click()]);
  expect(zip.suggestedFilename()).toBe('fusion.zip');
  const entries = unzipSync(new Uint8Array(await readFile(await zip.path())));
  expect(Object.keys(entries).sort()).toEqual(expected.map((_, i) => `fusion-page-${i + 1}.pdf`));
  for (const [i, info] of expected.entries()) {
    expect(await readPdf(entries[`fusion-page-${i + 1}.pdf`]!)).toEqual([info]);
  }
  await toEditor.click();
  await expect(page.locator('#pdfp-pages')).toBeInViewport();
  await expect(page.locator('.pdfp-page')).toHaveCount(5);
  await third.locator('[data-action=rotate]').click();
  await expect(third.locator('.pdfp-thumb')).toHaveClass(/rot-180/);
  await expect(page.locator('.results')).toHaveCount(0);
  await guard.assertClean();
});
