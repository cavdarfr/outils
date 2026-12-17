import { readFile } from 'node:fs/promises';
import { crc32, deflateSync } from 'node:zlib';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { exifTags, gotoTool, guardNetwork, recordCspViolations } from './helpers';

const JPG = 'fixtures/photo-exif-gps.jpg';
const PNG = 'fixtures/exemple.png';
const HEIC = 'fixtures/exemple.heic';

/**
 * PNG synthétique de bruit pseudo-aléatoire (incompressible), en RVB ou en RVBA (alpha de 192 à 255,
 * environ 3,5 octets par pixel une fois réencodé), avec un bloc acTL en option (PNG animé).
 */
function noisePng(width: number, height: number, { animated = false, alpha = false } = {}): Buffer {
  const channels = alpha ? 4 : 3;
  const row = width * channels + 1;
  const raw = Buffer.alloc(row * height);
  let seed = 1;
  for (let y = 0; y < height; y++) {
    for (let i = 1; i < row; i++) {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      raw[y * row + i] = alpha && i % 4 === 0 ? 192 + (seed >>> 26) : seed >>> 24;
    }
  }
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([head, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = alpha ? 6 : 2;
  const actl = Buffer.alloc(8);
  actl.writeUInt32BE(2, 0);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    ...(animated ? [chunk('acTL', actl)] : []),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

async function download(page: Page, index: number): Promise<{ name: string; bytes: Buffer }> {
  const item = page.locator('.file').nth(index);
  const [file] = await Promise.all([page.waitForEvent('download'), item.getByRole('link', { name: /^Télécharger/ }).click()]);
  return { name: file.suggestedFilename(), bytes: await readFile(await file.path()) };
}

test.beforeEach(async ({ page }) => {
  await recordCspViolations(page);
});

test('la page se charge, accessible, sans requête externe', async ({ page, baseURL }) => {
  const guard = guardNetwork(page, baseURL!);
  await gotoTool(page, '/compresser-image');
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
  await guard.assertClean();
});

test('compresse une photo en JPG : orientation appliquée, métadonnées retirées, poids avant et après', async ({ page, baseURL }) => {
  const guard = guardNetwork(page, baseURL!);
  await gotoTool(page, '/compresser-image');
  await page.getByTestId('file-input').setInputFiles(JPG);
  const item = page.locator('.file').first();
  await expect(item).toHaveAttribute('data-status', 'ok', { timeout: 30_000 });
  const detail = item.locator('.file-detail');
  // Orientation EXIF 6 appliquée : 640 × 480 devient 480 × 640.
  await expect(detail).toContainText('480 × 640 px');
  await expect(detail).toContainText('24 Ko →');

  const jpg = await download(page, 0);
  expect(jpg.name).toBe('photo-exif-gps-compresse.jpg');
  expect([...jpg.bytes.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
  // Safari peut ajouter un petit EXIF technique : ni GPS (0x8825), ni marque (0x010f), ni modèle (0x0110).
  const tags = exifTags(jpg.bytes);
  expect(tags).not.toContain(0x8825);
  expect(tags).not.toContain(0x010f);
  expect(tags).not.toContain(0x0110);
  expect(jpg.bytes.includes(Buffer.from('Fictif'))).toBe(false);
  await guard.assertClean();
});

test('poids maximal : la qualité puis la taille baissent jusqu’à passer sous la limite', async ({ page, baseURL }) => {
  const guard = guardNetwork(page, baseURL!);
  await gotoTool(page, '/compresser-image');
  await page.getByLabel('Poids maximal').selectOption({ label: '200 Ko max' });
  await page.getByTestId('file-input').setInputFiles({ name: 'bruit.png', mimeType: 'image/png', buffer: noisePng(1200, 900) });
  const item = page.locator('.file').first();
  await expect(item).toHaveAttribute('data-status', 'ok', { timeout: 60_000 });
  await expect(item.locator('.file-detail')).toContainText('pour tenir sous 200 Ko');
  const jpg = await download(page, 0);
  expect(jpg.name).toBe('bruit-compresse.jpg');
  expect(jpg.bytes.length).toBeLessThanOrEqual(200_000);
  await guard.assertClean();
});

test('poids maximal impossible à tenir : échec, rien à télécharger', async ({ page }) => {
  await gotoTool(page, '/compresser-image');
  await page.getByRole('radio', { name: 'PNG' }).check();
  await page.getByLabel('Poids maximal').selectOption({ label: '200 Ko max' });
  // Bruit incompressible avec transparence en PNG : 256 × 256 px pèsent encore plus de 200 Ko.
  await page.getByTestId('file-input').setInputFiles({ name: 'bruit.png', mimeType: 'image/png', buffer: noisePng(400, 400, { alpha: true }) });
  const item = page.locator('.file').first();
  await expect(item).toHaveAttribute('data-status', 'erreur', { timeout: 60_000 });
  await expect(item.locator('.file-detail')).toContainText('Impossible de passer sous 200 Ko, même à 256 px de côté ou moins');
  await expect(item.getByRole('link', { name: /^Télécharger/ })).toHaveCount(0);
});

test('ne jamais agrandir ; réglages changés : « Recompresser le lot » remplace les résultats', async ({ page, baseURL }) => {
  const guard = guardNetwork(page, baseURL!);
  await gotoTool(page, '/compresser-image');
  await page.getByLabel('Taille').selectOption({ label: '1080 px max' });
  await page.getByTestId('file-input').setInputFiles(PNG);
  const item = page.locator('.file').first();
  await expect(item).toHaveAttribute('data-status', 'ok', { timeout: 30_000 });
  // 640 px est déjà sous la limite : taille inchangée.
  await expect(item.locator('.file-detail')).toContainText('640 × 480 px');
  await expect(item.locator('.file-name')).toHaveText('exemple-compresse.jpg');

  await page.getByRole('radio', { name: 'PNG' }).check();
  await expect(page.locator('a[download]').first()).toHaveAttribute('download', 'exemple-compresse.jpg');
  await page.getByRole('button', { name: 'Recompresser le lot' }).click();
  await expect(item.locator('.file-name')).toHaveText('exemple-compresse.png', { timeout: 30_000 });
  await expect(page.getByRole('button', { name: 'Recompresser le lot' })).toHaveCount(0);
  await guard.assertClean();
});

test('WebP proposé seulement si le navigateur sait l’enregistrer', async ({ page, baseURL, browserName }) => {
  const guard = guardNetwork(page, baseURL!);
  await gotoTool(page, '/compresser-image');
  const supported = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    return canvas.toDataURL('image/webp').startsWith('data:image/webp');
  });
  if (browserName === 'chromium') expect(supported).toBe(true);
  const webp = page.getByRole('radio', { name: 'WebP' });
  if (!supported) {
    await expect(page.getByText('WebP indisponible')).toBeVisible();
    await expect(webp).toHaveCount(0);
    return;
  }
  await webp.check();
  await page.getByTestId('file-input').setInputFiles(PNG);
  await expect(page.locator('.file').first()).toHaveAttribute('data-status', 'ok', { timeout: 30_000 });
  await expect(page.locator('a[download]').first()).toHaveAttribute('download', 'exemple-compresse.webp');
  await guard.assertClean();
  // Firefox enregistre le .webp puis l'ouvre dans un onglet, sans événement « download » pour Playwright.
  if (browserName === 'firefox') return;
  const out = await download(page, 0);
  expect(out.bytes.toString('ascii', 0, 4)).toBe('RIFF');
  expect(out.bytes.toString('ascii', 8, 12)).toBe('WEBP');
});

test('lot de deux images : total avant et après, archive ZIP', async ({ page, baseURL }) => {
  const guard = guardNetwork(page, baseURL!);
  await gotoTool(page, '/compresser-image');
  await page.getByTestId('file-input').setInputFiles([JPG, PNG]);
  await expect(page.locator('.file[data-status="ok"]')).toHaveCount(2, { timeout: 30_000 });
  await expect(page.getByText(/^Lot de 2 images : .+ → .+ \(/)).toBeVisible();
  const [zip] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Tout télécharger (ZIP)' }).click()]);
  expect(zip.suggestedFilename()).toBe('images-compressees.zip');
  const bytes = await readFile(await zip.path());
  expect([...bytes.subarray(0, 2)]).toEqual([0x50, 0x4b]);
  await guard.assertClean();
});

test('refus : image animée, fichier qui n’est pas une image', async ({ page }) => {
  await gotoTool(page, '/compresser-image');
  await page.getByTestId('file-input').setInputFiles([
    { name: 'anime.png', mimeType: 'image/png', buffer: noisePng(10, 10, { animated: true }) },
    { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('bonjour') },
  ]);
  const items = page.locator('.file');
  await expect(items.nth(0)).toHaveAttribute('data-status', 'erreur', { timeout: 15_000 });
  await expect(items.nth(0).locator('.file-detail')).toContainText('Image animée non prise en charge');
  await expect(items.nth(1)).toHaveAttribute('data-status', 'erreur', { timeout: 15_000 });
  await expect(items.nth(1).locator('.file-detail')).toContainText('Format non pris en charge');
});

test('HEIC non lu par le navigateur : renvoi vers l’outil HEIC', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Lecture du HEIC propre à chaque navigateur.');
  await gotoTool(page, '/compresser-image');
  await page.getByTestId('file-input').setInputFiles(HEIC);
  const item = page.locator('.file').first();
  await expect(item).toHaveAttribute('data-status', 'erreur', { timeout: 15_000 });
  await expect(item.locator('.file-detail')).toContainText('/heic-en-jpg');
});
