import { crc32, deflateSync } from 'node:zlib';
import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { exifTags, gotoTool, guardNetwork, recordCspViolations } from './helpers';

const HEIC = 'fixtures/exemple.heic';
const PNG = 'fixtures/exemple.png';

test.beforeEach(async ({ page }) => {
  await recordCspViolations(page);
});

test('convertit un HEIC en JPG sans rien envoyer', async ({ page, baseURL }) => {
  const guard = guardNetwork(page, baseURL!);
  await gotoTool(page, '/heic-en-jpg');
  await page.getByTestId('file-input').setInputFiles(HEIC);

  const item = page.locator('.file').first();
  await expect(item).toHaveAttribute('data-status', 'ok', { timeout: 30_000 });
  await expect(item.locator('.file-detail')).toContainText('640 × 480 px');

  const [download] = await Promise.all([page.waitForEvent('download'), item.getByRole('link', { name: 'Télécharger' }).click()]);
  expect(download.suggestedFilename()).toBe('exemple.jpg');
  const bytes = await readFile(await download.path());
  expect([...bytes.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
  // Safari ajoute un petit bloc EXIF technique ; aucune position GPS (0x8825), marque (0x010f) ni modèle (0x0110).
  const tags = exifTags(bytes);
  expect(tags).not.toContain(0x8825);
  expect(tags).not.toContain(0x010f);
  expect(tags).not.toContain(0x0110);

  await guard.assertClean();
});

test('convertit un PNG en PNG redimensionné', async ({ page, baseURL }) => {
  const guard = guardNetwork(page, baseURL!);
  await gotoTool(page, '/heic-en-jpg');
  await page.getByText('PNG', { exact: true }).click();
  await page.getByLabel('Taille').selectOption({ label: '1080 px max' });
  await page.getByTestId('file-input').setInputFiles(PNG);

  const item = page.locator('.file').first();
  await expect(item).toHaveAttribute('data-status', 'ok', { timeout: 30_000 });
  // 640 px est déjà sous la limite : taille inchangée.
  await expect(item.locator('.file-detail')).toContainText('640 × 480 px');
  await expect(item.locator('.file-name')).toHaveText('exemple.png');
  await guard.assertClean();
});

test("une archive en préparation n'est pas téléchargée après « Effacer »", async ({ page }) => {
  await gotoTool(page, '/heic-en-jpg');
  await page.getByTestId('file-input').setInputFiles([PNG, PNG]);
  await expect(page.locator('.file[data-status="ok"]')).toHaveCount(2, { timeout: 30_000 });
  // La lecture des résultats pour le ZIP attend un signal de la page : on efface pendant ce temps.
  await page.evaluate(() => {
    const original = Blob.prototype.arrayBuffer;
    const w = window as unknown as { releaseZip: () => void; zipReads: number };
    const gate = new Promise<void>((resolve) => (w.releaseZip = resolve));
    w.zipReads = 0;
    Blob.prototype.arrayBuffer = async function (this: Blob) {
      await gate;
      const buffer = await original.call(this);
      w.zipReads++;
      return buffer;
    };
  });
  let downloads = 0;
  page.on('download', () => downloads++);
  await page.getByRole('button', { name: 'Tout télécharger (ZIP)' }).click();
  await expect(page.getByRole('button', { name: 'Préparation…' })).toBeVisible();
  await page.getByRole('button', { name: 'Effacer' }).click();
  await expect(page.locator('.file')).toHaveCount(0);
  await page.evaluate(() => (window as unknown as { releaseZip: () => void }).releaseZip());
  // Les deux résultats ont été lus : l'archive est prête, son téléchargement aurait eu lieu maintenant.
  await page.waitForFunction(() => (window as unknown as { zipReads: number }).zipReads === 2);
  await page.waitForTimeout(500);
  expect(downloads).toBe(0);
});

test('plusieurs fichiers : archive ZIP', async ({ page, baseURL }) => {
  const guard = guardNetwork(page, baseURL!);
  await gotoTool(page, '/heic-en-jpg');
  await page.getByTestId('file-input').setInputFiles([HEIC, PNG]);
  await expect(page.locator('.file[data-status="ok"]')).toHaveCount(2, { timeout: 30_000 });

  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Tout télécharger (ZIP)' }).click()]);
  expect(download.suggestedFilename()).toBe('images-converties.zip');
  const bytes = await readFile(await download.path());
  expect([...bytes.subarray(0, 2)]).toEqual([0x50, 0x4b]);
  // Deux fichiers « exemple.jpg » : le second est renommé.
  expect(bytes.includes(Buffer.from('exemple (2).jpg'))).toBe(true);
  await guard.assertClean();
});

test("signale un fichier qui n'est pas une image", async ({ page }) => {
  await gotoTool(page, '/heic-en-jpg');
  await page.getByTestId('file-input').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('bonjour') });
  const item = page.locator('.file').first();
  await expect(item).toHaveAttribute('data-status', 'erreur', { timeout: 15_000 });
  await expect(item.locator('.file-detail')).toContainText('Format non reconnu');
});

test("convertit un GIF, dont les dimensions ne sont pas lues dans l'en-tête", async ({ page, baseURL }) => {
  const guard = guardNetwork(page, baseURL!);
  await gotoTool(page, '/heic-en-jpg');
  const gif = Buffer.from('R0lGODdhAQABAIAAAP///////ywAAAAAAQABAAACAkQBADs=', 'base64');
  await page.getByTestId('file-input').setInputFiles({ name: 'point.gif', mimeType: 'image/gif', buffer: gif });
  const item = page.locator('.file').first();
  await expect(item).toHaveAttribute('data-status', 'ok', { timeout: 15_000 });
  await expect(item.locator('.file-detail')).toContainText('1 × 1 px');
  await guard.assertClean();
});

test("refuse avant décodage une image dont l'en-tête annonce trop de pixels", async ({ page }) => {
  await gotoTool(page, '/heic-en-jpg');
  // En-tête PNG seul, 20 000 × 20 000 px : sans contrôle préalable, l'erreur serait « Format non reconnu ».
  const png = Buffer.alloc(33);
  png.write('\x89PNG\r\n\x1a\n', 0, 'latin1');
  png.writeUInt32BE(13, 8);
  png.write('IHDR', 12, 'latin1');
  png.writeUInt32BE(20_000, 16);
  png.writeUInt32BE(20_000, 20);
  await page.getByTestId('file-input').setInputFiles({ name: 'geante.png', mimeType: 'image/png', buffer: png });
  const item = page.locator('.file').first();
  await expect(item).toHaveAttribute('data-status', 'erreur', { timeout: 15_000 });
  await expect(item.locator('.file-detail')).toContainText('400 mégapixels');
});

test('réduit une image de 20 mégapixels sur iPhone et le signale', async ({ page, isMobile }) => {
  // PNG noir de 5000 × 4000 px, 1 bit par pixel.
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(5000, 0);
  ihdr.writeUInt32BE(4000, 4);
  ihdr[8] = 1;
  const png = Buffer.concat([
    Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.alloc(4000 * (1 + 625)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  await gotoTool(page, '/heic-en-jpg');
  await page.getByTestId('file-input').setInputFiles({ name: 'grande.png', mimeType: 'image/png', buffer: png });
  const item = page.locator('.file').first();
  await expect(item).toHaveAttribute('data-status', 'ok', { timeout: 30_000 });
  const detail = item.locator('.file-detail');
  if (isMobile) {
    await expect(detail).toContainText('4472 × 3577 px');
    await expect(detail).toContainText('réduite pour la mémoire de cet appareil');
  } else {
    await expect(detail).toContainText('5000 × 4000 px');
    await expect(detail).not.toContainText('réduite');
  }
});

test("la file reprend après l'échec d'un envoi au worker", async ({ page }) => {
  // Le premier envoi au worker échoue ; le fichier suivant doit quand même être converti.
  await page.addInitScript(() => {
    const original = Worker.prototype.postMessage;
    let calls = 0;
    Worker.prototype.postMessage = function (this: Worker, ...args: Parameters<Worker['postMessage']>) {
      calls++;
      if (calls === 1) throw new DOMException('échec simulé', 'DataCloneError');
      return original.apply(this, args);
    } as Worker['postMessage'];
  });
  await gotoTool(page, '/heic-en-jpg');
  await page.getByTestId('file-input').setInputFiles([PNG, HEIC]);
  await expect(page.locator('.file').nth(0)).toHaveAttribute('data-status', 'erreur', { timeout: 15_000 });
  await expect(page.locator('.file').nth(1)).toHaveAttribute('data-status', 'ok', { timeout: 30_000 });
});

test('libheif est servi sans modification', async ({ request }) => {
  const { readFile } = await import('node:fs/promises');
  const { LIBHEIF_URL } = await import('../src/tools/heic-en-jpg/vendor');
  const served = Buffer.from(await (await request.get(LIBHEIF_URL)).body());
  const original = await readFile('node_modules/libheif-js/libheif-wasm/libheif-bundle.mjs');
  expect(served.equals(original)).toBe(true);
  const license = await (await request.get(LIBHEIF_URL.replace('libheif-bundle.mjs', 'LICENSE.txt'))).text();
  expect(license).toContain('GNU LESSER GENERAL PUBLIC LICENSE');
  const libheifLicense = await (await request.get(LIBHEIF_URL.replace('libheif-bundle.mjs', 'LICENSE-libheif.txt'))).text();
  expect(libheifLicense).toContain('GNU LESSER GENERAL PUBLIC LICENSE');
  expect(libheifLicense).toContain('GNU GENERAL PUBLIC LICENSE');
});

test('noms distincts et reconversion explicite de tout le lot', async ({ page, baseURL }) => {
  const guard = guardNetwork(page, baseURL!);
  await gotoTool(page, '/heic-en-jpg');
  await page.getByTestId('file-input').setInputFiles([HEIC, PNG]);
  const names = page.locator('.file-name');
  await expect(names).toHaveText(['exemple.jpg', 'exemple (2).jpg'], { timeout: 30_000 });
  await page.getByRole('radio', { name: 'PNG' }).check();
  await expect(page.locator('a[download]').last()).toHaveAttribute('download', 'exemple (2).jpg');
  await page.getByRole('button', { name: 'Reconvertir le lot' }).click();
  await expect(names).toHaveText(['exemple.png', 'exemple (2).png'], { timeout: 30_000 });
  await expect(page.locator('a[download]').last()).toHaveAttribute('download', 'exemple (2).png');
  await guard.assertClean();
});
