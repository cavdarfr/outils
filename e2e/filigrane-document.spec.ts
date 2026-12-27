import { readFile } from 'node:fs/promises';
import { deflateSync } from 'node:zlib';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { readMetadata } from '../src/tools/filigrane-document/logic';
import { gotoTool, guardNetwork, recordCspViolations } from './helpers';

const PDF = 'fixtures/document-exemple.pdf';
const JPG = 'fixtures/photo-exif-gps.jpg';
const PNG = 'fixtures/exemple.png';
const CORRUPT = 'fixtures/corrompu.pdf';
const FORM = 'fixtures/formulaire-exemple.pdf';
const TEXT = 'Copie pour l’agence Exemple\nle 26/11/2026 – dossier';

test.beforeEach(async ({ page }) => {
  await recordCspViolations(page);
});

/** Texte et pages d'un PDF, lus par PDF.js côté Node. */
async function readPdf(bytes: Uint8Array) {
  const task = getDocument({ data: bytes });
  const doc = await task.promise;
  const pages: Array<{ text: string; rotate: number }> = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    pages.push({ text: content.items.map((it) => ('str' in it ? it.str : '')).join(' '), rotate: page.rotate });
  }
  await task.destroy();
  return pages;
}

async function download(page: Page, index: number) {
  const item = page.locator('.file').nth(index);
  const [dl] = await Promise.all([page.waitForEvent('download'), item.getByRole('link', { name: 'Télécharger' }).click()]);
  return { name: dl.suggestedFilename(), bytes: new Uint8Array(await readFile(await dl.path())) };
}

test('la page se charge, accessible, sans requête externe', async ({ page, baseURL }) => {
  const guard = guardNetwork(page, baseURL!);
  await gotoTool(page, '/filigrane-document');
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
  await guard.assertClean();
});

test("un texte saisi dès l'activation de la page n'est pas remplacé par la date", async ({ page }) => {
  // Saisie au moment exact où l'îlot devient actif, avant les effets différés de Preact.
  await page.addInitScript((text) => {
    new MutationObserver((_, observer) => {
      const field = document.querySelector<HTMLTextAreaElement>('astro-island:not([ssr]) textarea');
      if (!field) return;
      observer.disconnect();
      field.value = text;
      field.dispatchEvent(new Event('input', { bubbles: true }));
      document.documentElement.dataset.saisie = 'faite';
    }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['ssr'] });
  }, TEXT);
  await gotoTool(page, '/filigrane-document');
  await expect(page.locator('html')).toHaveAttribute('data-saisie', 'faite');
  await page.waitForTimeout(500);
  await expect(page.getByLabel('Texte du filigrane')).toHaveValue(TEXT);
});

test('lot PDF + photo : filigrane sur chaque page, métadonnées de la photo supprimées', async ({ page, baseURL }) => {
  const guard = guardNetwork(page, baseURL!);
  await gotoTool(page, '/filigrane-document');
  await page.getByLabel('Texte du filigrane').fill(TEXT);
  await page.getByTestId('file-input').setInputFiles([PDF, JPG]);

  // Aperçu de la première page du PDF.
  await expect(page.getByTestId('preview')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('figcaption')).toContainText('document-exemple.pdf (première page)');

  await page.getByRole('button', { name: /Appliquer le filigrane \(2 fichiers\)/ }).click();
  await expect(page.locator('.file[data-status="ok"]')).toHaveCount(2, { timeout: 60_000 });

  const pdf = await download(page, 0);
  expect(pdf.name).toBe('document-exemple-filigrane.pdf');
  await expect(page.locator('.file').nth(0).locator('.file-detail')).toContainText('3 pages');
  const pages = await readPdf(pdf.bytes);
  expect(pages.map((p) => p.rotate)).toEqual([0, 90, 0]);
  for (const p of pages) {
    expect(p.text).toContain('Copie pour l’agence Exemple');
    expect(p.text).toContain('le 26/11/2026 – dossier');
    // Le contenu d'origine est conservé.
    expect(p.text).toContain('Document d’exemple synthétique');
  }

  const jpg = await download(page, 1);
  expect(jpg.name).toBe('photo-exif-gps-filigrane.jpg');
  expect([...jpg.bytes.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
  const detail = page.locator('.file').nth(1).locator('.file-detail');
  // Orientation EXIF 6 appliquée : 640 × 480 devient 480 × 640.
  await expect(detail).toContainText('480 × 640 px');
  await expect(detail).toContainText('métadonnées d’origine non recopiées · position GPS détectée');
  // Le fichier produit ne contient plus de GPS ni l'EXIF d'origine (Safari peut ajouter un petit EXIF technique sans GPS).
  const meta = readMetadata(jpg.bytes);
  expect(meta.gps).toBe(false);
  expect(meta.xmp).toBe(false);
  expect(Buffer.from(jpg.bytes).includes(Buffer.from('Fictif'))).toBe(false);
  expect(Buffer.from(jpg.bytes).includes(Buffer.from('Appareil de test'))).toBe(false);

  const [zip] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Tout télécharger (ZIP)' }).click()]);
  expect(zip.suggestedFilename()).toBe('documents-filigrane.zip');

  await guard.assertClean();
});

test('image PNG : reste un PNG, aperçu mis à jour par les réglages au clavier', async ({ page, baseURL }) => {
  const guard = guardNetwork(page, baseURL!);
  await gotoTool(page, '/filigrane-document');
  await page.getByTestId('file-input').setInputFiles(PNG);
  const preview = page.getByTestId('preview');
  await expect(preview).toBeVisible({ timeout: 30_000 });
  const before = await preview.evaluate((c: HTMLCanvasElement) => c.toDataURL());

  // Réglages au clavier : flèches sur les curseurs et les groupes de boutons radio.
  await page.getByText('Apparence du filigrane').click();
  const angle = page.getByLabel(/^Angle/);
  await angle.focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByText('Angle 35°')).toBeVisible();
  await page.getByRole('radio', { name: 'Gris' }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('radio', { name: 'Noir' })).toBeChecked();
  await expect.poll(() => preview.evaluate((c: HTMLCanvasElement) => c.toDataURL())).not.toBe(before);

  await page.getByRole('button', { name: /Appliquer le filigrane/ }).focus();
  await page.keyboard.press('Enter');
  const item = page.locator('.file').first();
  await expect(item).toHaveAttribute('data-status', 'ok', { timeout: 30_000 });
  const png = await download(page, 0);
  expect(png.name).toBe('exemple-filigrane.png');
  expect([...png.bytes.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  await guard.assertClean();
});

test('signale un PDF endommagé et un fichier non pris en charge', async ({ page }) => {
  await gotoTool(page, '/filigrane-document');
  await page.getByTestId('file-input').setInputFiles(CORRUPT);
  await page.getByTestId('file-input').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('bonjour') });
  await expect(page.locator('.filigrane-preview [role="alert"]')).toContainText('Aperçu impossible', { timeout: 30_000 });
  await page.getByRole('button', { name: /Appliquer le filigrane/ }).click();
  await expect(page.locator('.file').nth(0)).toHaveAttribute('data-status', 'erreur', { timeout: 30_000 });
  await expect(page.locator('.file').nth(0).locator('.file-detail')).toContainText('PDF illisible ou endommagé');
  await expect(page.locator('.file').nth(1)).toHaveAttribute('data-status', 'erreur');
  await expect(page.locator('.file').nth(1).locator('.file-detail')).toContainText('Format non pris en charge');
});

test('caractère impossible à écrire dans un PDF : avertissement et erreur claire', async ({ page }) => {
  await gotoTool(page, '/filigrane-document');
  await page.getByTestId('file-input').setInputFiles(PDF);
  await page.getByLabel('Texte du filigrane').fill('Copie 😀');
  await expect(page.locator('.filigrane-options [role="alert"]')).toContainText('😀');
  await page.getByRole('button', { name: /Appliquer le filigrane/ }).click();
  const item = page.locator('.file').first();
  await expect(item).toHaveAttribute('data-status', 'erreur', { timeout: 30_000 });
  await expect(item.locator('.file-detail')).toContainText('impossible à écrire dans un PDF');
});

test('PDF avec formulaire : champs et annotations aplatis sous le filigrane', async ({ page, baseURL }) => {
  const guard = guardNetwork(page, baseURL!);
  await gotoTool(page, '/filigrane-document');
  await page.getByLabel('Texte du filigrane').fill(TEXT);
  await page.getByTestId('file-input').setInputFiles(FORM);
  await expect(page.getByTestId('preview')).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: /Appliquer le filigrane/ }).click();
  await expect(page.locator('.file').first()).toHaveAttribute('data-status', 'ok', { timeout: 30_000 });
  const pdf = await download(page, 0);

  const task = getDocument({ data: pdf.bytes });
  const doc = await task.promise;
  const first = await doc.getPage(1);
  // Seul le lien reste une annotation ; plus aucun champ de formulaire.
  expect((await first.getAnnotations()).map((a) => a.subtype)).toEqual(['Link']);
  expect(await doc.getFieldObjects()).toBeNull();
  // Le texte du champ et de la note fait maintenant partie de la page, comme le filigrane.
  const text = (await first.getTextContent()).items.map((it) => ('str' in it ? it.str : '')).join(' ');
  expect(text).toContain('Valeur fictive du champ');
  expect(text).toContain('Mention fictive');
  expect(text).toContain('Copie pour l’agence Exemple');
  await task.destroy();
  await guard.assertClean();
});

test('image géante refusée avant décodage, aperçu compris', async ({ page }) => {
  await gotoTool(page, '/filigrane-document');
  // En-tête PNG annonçant 20 000 × 20 000 px (400 mégapixels), sans données d'image.
  const header = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0x4e, 0x20, 0, 0, 0x4e, 0x20, 8, 6, 0, 0, 0, 0, 0, 0, 0]);
  await page.getByTestId('file-input').setInputFiles({ name: 'geante.png', mimeType: 'image/png', buffer: header });
  await expect(page.locator('.filigrane-preview [role="alert"]')).toContainText('Image trop grande pour cet appareil (400 mégapixels)', { timeout: 15_000 });
  // Aperçu en échec : aucune légende « Aperçu : … ».
  await expect(page.locator('.filigrane-preview figcaption')).toHaveCount(0);
  await page.getByRole('button', { name: /Appliquer le filigrane/ }).click();
  const item = page.locator('.file').first();
  await expect(item).toHaveAttribute('data-status', 'erreur', { timeout: 15_000 });
  await expect(item.locator('.file-detail')).toContainText('Image trop grande pour cet appareil (400 mégapixels)');
});

test('PNG transparent : aperçu sur damier, sortie transparente', async ({ page }) => {
  await gotoTool(page, '/filigrane-document');
  await page.getByTestId('file-input').setInputFiles(PNG);
  const preview = page.getByTestId('preview');
  await expect(preview).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('figcaption')).toContainText('damier');
  // Bande transparente à gauche de la fixture : l'aperçu y montre le damier (deux gris différents).
  const colors = await preview.evaluate((c: HTMLCanvasElement) => {
    const ctx = c.getContext('2d')!;
    return [ctx.getImageData(2, 2, 1, 1).data[0], ctx.getImageData(14, 2, 1, 1).data[0]];
  });
  expect(new Set(colors).size).toBe(2);

  await page.getByRole('button', { name: /Appliquer le filigrane/ }).click();
  await expect(page.locator('.file').first()).toHaveAttribute('data-status', 'ok', { timeout: 30_000 });
  const png = await download(page, 0);
  // Pixel (2, 2) de la sortie toujours transparent.
  const alpha = await page.evaluate(async (bytes) => {
    const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: 'image/png' }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(bitmap, 0, 0);
    return ctx.getImageData(2, 2, 1, 1).data[3];
  }, [...png.bytes]);
  expect(alpha).toBe(0);
});

test('WebP : reste un WebP, ou PNG annoncé pour ce fichier si le navigateur ne sait pas l’encoder', async ({ page, browserName }) => {
  await gotoTool(page, '/filigrane-document');
  await page.getByTestId('file-input').setInputFiles('fixtures/exemple.webp');
  await expect(page.getByTestId('preview')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('figcaption')).toContainText('damier');
  await page.getByRole('button', { name: /Appliquer le filigrane/ }).click();
  const item = page.locator('.file').first();
  await expect(item).toHaveAttribute('data-status', 'ok', { timeout: 30_000 });
  const name = await item.locator('.file-name').textContent();
  const detail = item.locator('.file-detail');
  const png = name === 'exemple-filigrane.png';
  if (png) await expect(detail).toContainText('enregistrée en PNG (WebP non pris en charge par ce navigateur)');
  else {
    expect(name).toBe('exemple-filigrane.webp');
    await expect(detail).not.toContainText('enregistrée en PNG');
  }
  // Firefox sous Playwright n'émet pas d'événement de téléchargement pour un blob WebP : octets vérifiés ailleurs.
  if (browserName !== 'firefox') {
    const out = await download(page, 0);
    expect(out.name).toBe(name);
    if (png) expect([...out.bytes.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    else expect(Buffer.from(out.bytes.subarray(8, 12)).toString('latin1')).toBe('WEBP');
  }
});

/** PNG 64 × 48 généré pour le test : RGB sans alpha ni tRNS, ou RGBA entièrement opaque. */
function rgbPng(alpha = false): Buffer {
  const w = 64;
  const h = 48;
  const bpp = alpha ? 4 : 3;
  const raw = Buffer.alloc((w * bpp + 1) * h, 0x80);
  for (let y = 0; y < h; y++) {
    raw[y * (w * bpp + 1)] = 0;
    if (alpha) for (let x = 0; x < w; x++) raw[y * (w * bpp + 1) + 1 + x * 4 + 3] = 255;
  }
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b: Buffer) => {
    let c = 0xffffffff;
    for (const v of b) c = table[(c ^ v) & 255]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = alpha ? 6 : 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

test('PNG sans transparence : pas de damier ni de mention', async ({ page }) => {
  await gotoTool(page, '/filigrane-document');
  await page.getByTestId('file-input').setInputFiles({ name: 'opaque.png', mimeType: 'image/png', buffer: rgbPng() });
  await expect(page.getByTestId('preview')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('figcaption')).toHaveText('Aperçu : opaque.png');
});

test('PNG RGBA entièrement opaque : pas de damier ni de mention', async ({ page }) => {
  await gotoTool(page, '/filigrane-document');
  await page.getByTestId('file-input').setInputFiles({ name: 'opaque-rgba.png', mimeType: 'image/png', buffer: rgbPng(true) });
  await expect(page.getByTestId('preview')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('figcaption')).toHaveText('Aperçu : opaque-rgba.png');
});

test('un réglage ou la sélection qui change invalide et révoque les anciens téléchargements', async ({ page }) => {
  await page.addInitScript(() => {
    const revoked: string[] = [];
    (window as unknown as { __revoked: string[] }).__revoked = revoked;
    const original = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = (url: string) => {
      revoked.push(url);
      original(url);
    };
  });
  await gotoTool(page, '/filigrane-document');
  await page.getByLabel('Texte du filigrane').fill('Copie pour agence A');
  await page.getByTestId('file-input').setInputFiles(PNG);
  await expect(page.getByTestId('preview')).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: /Appliquer le filigrane/ }).click();
  const link = page.locator('.file').first().getByRole('link', { name: 'Télécharger' });
  await expect(link).toBeVisible({ timeout: 30_000 });
  const first = await link.getAttribute('href');

  // Changement de texte : le résultat « agence A » n'est plus téléchargeable et son URL est révoquée.
  await page.getByLabel('Texte du filigrane').fill('Copie pour agence B');
  await expect(page.locator('.file')).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __revoked: string[] }).__revoked)).toContain(first);

  // Même chose quand la sélection change.
  await page.getByRole('button', { name: /Appliquer le filigrane/ }).click();
  await expect(link).toBeVisible({ timeout: 30_000 });
  const second = await link.getAttribute('href');
  await page.getByRole('button', { name: 'Vider la sélection' }).click();
  await expect(page.locator('.file')).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __revoked: string[] }).__revoked)).toContain(second);
});

test('HEIC non lu par le navigateur : message qui renvoie vers la conversion', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Chromium ne lit pas le HEIC ; Safari peut le lire.');
  await gotoTool(page, '/filigrane-document');
  await page.getByTestId('file-input').setInputFiles('fixtures/exemple.heic');
  await expect(page.locator('.filigrane-preview [role="alert"]')).toContainText('HEIC', { timeout: 30_000 });
  await page.getByRole('button', { name: /Appliquer le filigrane/ }).click();
  const item = page.locator('.file').first();
  await expect(item).toHaveAttribute('data-status', 'erreur', { timeout: 30_000 });
  await expect(item.locator('.file-detail')).toContainText('/heic-en-jpg');
});

test('ZIP en préparation puis changement du destinataire : aucun téléchargement de l’ancien filigrane', async ({ page }) => {
  // Lecture des blobs suspendue (préparation du ZIP) jusqu'à `__release()`.
  await page.addInitScript(() => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const w = window as unknown as { __release: () => void; __hold: boolean };
    w.__release = release;
    w.__hold = false;
    const original = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = async function (this: Blob) {
      if (w.__hold) await gate;
      return original.call(this);
    };
  });
  const downloads: string[] = [];
  page.on('download', (d) => downloads.push(d.suggestedFilename()));
  await gotoTool(page, '/filigrane-document');
  await page.getByLabel('Texte du filigrane').fill('Copie pour agence A');
  await page.getByTestId('file-input').setInputFiles([PDF, PNG]);
  await expect(page.getByTestId('preview')).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: /Appliquer le filigrane/ }).click();
  await expect(page.locator('.file[data-status="ok"]')).toHaveCount(2, { timeout: 60_000 });

  await page.evaluate(() => ((window as unknown as { __hold: boolean }).__hold = true));
  await page.getByRole('button', { name: 'Tout télécharger (ZIP)' }).click();
  await page.getByLabel('Texte du filigrane').fill('Copie pour agence B');
  await page.evaluate(() => (window as unknown as { __release: () => void }).__release());
  await page.waitForTimeout(2000);
  expect(downloads).toEqual([]);
});

test('aperçu PDF : image de 18 Mpx masquée et signalée sur iPhone, affichée ailleurs', async ({ page }, testInfo) => {
  const { PDFDocument, PDFName } = await import('@cantoo/pdf-lib');
  const w = 4500;
  const h = 4000;
  const raw = Buffer.alloc(w * h * 3);
  for (let i = 0; i < raw.length; i += 3) raw[i] = 255; // rouge uni
  const doc = await PDFDocument.create();
  const p = doc.addPage([200, 200]);
  const img = doc.context.register(
    doc.context.flateStream(raw, { Type: 'XObject', Subtype: 'Image', Width: w, Height: h, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 }),
  );
  p.node.set(PDFName.of('Resources'), doc.context.obj({ XObject: { Im: img } }));
  p.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream('q 200 0 0 200 0 0 cm /Im Do Q')));
  const bytes = Buffer.from(await doc.save());

  await gotoTool(page, '/filigrane-document');
  await page.getByTestId('file-input').setInputFiles({ name: 'grande-image.pdf', mimeType: 'application/pdf', buffer: bytes });
  const preview = page.getByTestId('preview');
  await expect(preview).toBeVisible({ timeout: 60_000 });
  const center = await preview.evaluate((c: HTMLCanvasElement) => [...c.getContext('2d')!.getImageData(c.width / 2, c.height / 2, 1, 1).data]);
  const caption = page.locator('figcaption');
  const mention = 'sur cet appareil, les images de plus de 16 mégapixels ne sont pas montrées dans l’aperçu ; elles sont conservées dans le PDF produit';
  if (testInfo.project.name === 'mobile-safari') {
    // iPhone : limite de 16 Mpx, image non décodée (centre blanc) et mention fixe dans la légende de tout aperçu PDF.
    expect(center[1]).toBeGreaterThan(150);
    await expect(caption).toContainText(mention);
  } else {
    // Ordinateur : limite de 64 Mpx, l'image rouge est affichée, sans mention.
    expect(center[0]).toBeGreaterThan(150);
    expect(center[1]).toBeLessThan(100);
    await expect(caption).not.toContainText(mention);
  }
});

async function pdfWithJpx(image: Uint8Array) {
  const { PDFDocument, PDFName } = await import('@cantoo/pdf-lib');
  const doc = await PDFDocument.create();
  const page = doc.addPage([320, 240]);
  const img = doc.context.register(doc.context.stream(image, { Type: 'XObject', Subtype: 'Image', Width: 320, Height: 240, Filter: 'JPXDecode' }));
  page.node.set(PDFName.of('Resources'), doc.context.obj({ XObject: { Im: img } }));
  page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream('q 320 0 0 240 0 0 cm /Im Do Q')));
  return { name: 'motif.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await doc.save()) };
}

test('JPEG 2000 dans un PDF : motif coloré visible et limite GPS explicite avant export', async ({ page, baseURL }) => {
  const guard = guardNetwork(page, baseURL!);
  await gotoTool(page, '/filigrane-document');
  await page.getByTestId('file-input').setInputFiles(await pdfWithJpx(await readFile('fixtures/motif.jp2')));
  const preview = page.getByTestId('preview');
  await expect(preview).toBeVisible({ timeout: 30_000 });
  // Un canevas blanc avec seulement le filigrane gris ne doit pas satisfaire le test.
  const colored = await preview.evaluate((c: HTMLCanvasElement) => {
    const data = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
    let count = 0;
    for (let i = 0; i < data.length; i += 4) if (Math.abs(data[i]! - data[i + 1]!) > 40) count++;
    return count / (c.width * c.height);
  });
  expect(colored).toBeGreaterThan(0.25);
  await expect(page.locator('.pdf-notice')).toContainText('GPS');
  await guard.assertClean();
});

test('JPEG 2000 illisible : ne pas valider un aperçu vide', async ({ page }) => {
  await gotoTool(page, '/filigrane-document');
  await page.getByTestId('file-input').setInputFiles(await pdfWithJpx(new Uint8Array(32)));
  await expect(page.locator('.filigrane-preview [role=alert]')).toContainText('Aperçu', { timeout: 30_000 });
  await expect(page.getByTestId('preview')).toHaveCount(0);
});

test('le choix de l’aperçu conserve le lot, retirer un fichier invalide les résultats', async ({ page }) => {
  await gotoTool(page, '/filigrane-document');
  await page.getByTestId('file-input').setInputFiles([PDF, PNG]);
  await expect(page.locator('figcaption')).toContainText('document-exemple.pdf', { timeout: 30_000 });
  await page.getByRole('button', { name: /Appliquer le filigrane/ }).click();
  await expect(page.locator('.results a')).toHaveCount(2, { timeout: 30_000 });
  await page.getByLabel('Fichier à prévisualiser').selectOption('1');
  await expect(page.locator('figcaption')).toContainText('exemple.png');
  await expect(page.locator('.pdf-notice')).toBeVisible();
  await expect(page.locator('.results a')).toHaveCount(2);
  await page.getByRole('button', { name: 'Retirer' }).click();
  await expect(page.locator('.results a')).toHaveCount(0);
  await expect(page.locator('figcaption')).toContainText('document-exemple.pdf');
});
