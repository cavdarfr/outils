import { describe, expect, it } from 'vitest';
import {
  MIN_SIDE,
  QUALITY_FLOOR,
  WEIGHTS,
  batchSummary,
  fitWeight,
  outputName,
  resultDetail,
  startSize,
  weightChange,
  weightError,
  weightLabel,
  type Attempt,
} from './logic';

describe('noms et libellés', () => {
  it('ajoute -compresse et l’extension du format produit', () => {
    expect(outputName('vacances.HEIC', 'jpeg')).toBe('vacances-compresse.jpg');
    expect(outputName('scan.v2.png', 'webp')).toBe('scan.v2-compresse.webp');
    expect(outputName('.png', 'png')).toBe('fichier.png');
  });

  it('libellés de poids en unités décimales', () => {
    expect(weightLabel(2_000_000)).toBe('2 Mo');
    expect(weightLabel(1_500_000)).toBe('1,5 Mo');
    expect(weightLabel(500_000)).toBe('500 Ko');
    expect(WEIGHTS.map((w) => w.value)).toEqual([null, 2_000_000, 1_000_000, 500_000, 300_000, 200_000]);
  });

  it('écart de poids signé', () => {
    expect(weightChange(1000, 280)).toBe('−72 %');
    expect(weightChange(1000, 1050)).toBe('+5 %');
    expect(weightChange(1000, 996)).toBe('0 %');
  });
});

describe('dimensions de départ', () => {
  it('taille maximale choisie, jamais d’agrandissement', () => {
    expect(startSize(4032, 3024, 2048, 16_000_000)).toEqual({ width: 2048, height: 1536, device: false });
    expect(startSize(800, 600, 2048, 16_000_000)).toEqual({ width: 800, height: 600, device: false });
  });

  it('plafond de l’appareil appliqué après la taille choisie, et signalé', () => {
    const r = startSize(5712, 4284, null, 16_000_000);
    expect(r.device).toBe(true);
    expect(r.width * r.height).toBeLessThanOrEqual(16_000_000);
    expect(r.width / r.height).toBeCloseTo(5712 / 4284, 2);
    expect(startSize(5712, 4284, 2048, 16_000_000).device).toBe(false);
  });
});

describe('poids maximal', () => {
  /** Encodeur factice : poids proportionnel à la surface (et à la qualité pour un format avec perte). */
  function encoder(bytesPerPixel: (a: Attempt) => number) {
    const attempts: Attempt[] = [];
    const encode = async (a: Attempt) => {
      attempts.push(a);
      return { size: Math.round(a.width * a.height * bytesPerPixel(a)) };
    };
    return { attempts, encode };
  }
  const lossy = (a: Attempt) => a.quality;
  const start = { width: 1000, height: 1000, quality: 0.8 };

  it('déjà sous la limite : un seul encodage, réglages inchangés', async () => {
    const e = encoder(lossy);
    const r = await fitWeight(start, true, 900_000, e.encode);
    expect(r?.attempt).toEqual(start);
    expect(e.attempts).toHaveLength(1);
  });

  it('baisse d’abord la qualité, la plus haute qui tient, sans toucher à la taille', async () => {
    const e = encoder(lossy);
    const r = await fitWeight(start, true, 600_000, e.encode);
    expect(r).not.toBeNull();
    expect(r!.blob.size).toBeLessThanOrEqual(600_000);
    expect(r!.attempt).toMatchObject({ width: 1000, height: 1000 });
    expect(r!.attempt.quality).toBeGreaterThanOrEqual(QUALITY_FLOOR);
    expect(r!.attempt.quality).toBeLessThan(0.8);
    // Au-dessus de la plancher : la dichotomie a trouvé mieux que 0,5.
    expect(r!.attempt.quality).toBeGreaterThan(QUALITY_FLOOR);
  });

  it('puis réduit la taille, proportions gardées, jamais au-delà du départ', async () => {
    const e = encoder(lossy);
    const r = await fitWeight({ width: 1600, height: 1200, quality: 0.8 }, true, 100_000, e.encode);
    expect(r).not.toBeNull();
    expect(r!.blob.size).toBeLessThanOrEqual(100_000);
    expect(r!.attempt.width).toBeLessThan(1600);
    expect(r!.attempt.width / r!.attempt.height).toBeCloseTo(4 / 3, 1);
    for (const a of e.attempts) {
      expect(a.width).toBeLessThanOrEqual(1600);
      expect(a.quality).toBeGreaterThanOrEqual(QUALITY_FLOOR);
    }
  });

  it('PNG : seule la taille baisse', async () => {
    const e = encoder(() => 3);
    const r = await fitWeight(start, false, 1_000_000, e.encode);
    expect(r!.blob.size).toBeLessThanOrEqual(1_000_000);
    expect(r!.attempt.width).toBeLessThan(1000);
    expect(new Set(e.attempts.map((a) => a.quality))).toEqual(new Set([0.8]));
  });

  it('qualité demandée déjà à la plancher : pas d’essai de qualité, la taille baisse', async () => {
    const e = encoder(lossy);
    const r = await fitWeight({ ...start, quality: QUALITY_FLOOR }, true, 300_000, e.encode);
    expect(r!.attempt.quality).toBe(QUALITY_FLOOR);
    expect(r!.attempt.width).toBeLessThan(1000);
  });

  it('impossible même au côté minimal : échec, aucun encodage plus petit', async () => {
    const e = encoder(lossy);
    expect(await fitWeight(start, true, 1000, e.encode)).toBeNull();
    for (const a of e.attempts) expect(Math.max(a.width, a.height)).toBeGreaterThanOrEqual(MIN_SIDE);
    expect(e.attempts.at(-1)).toEqual({ width: MIN_SIDE, height: MIN_SIDE, quality: QUALITY_FLOOR });
  });

  it('côté minimal essayé avant de renoncer, même si la réduction calculée passe en dessous', async () => {
    const e = encoder(lossy);
    // 256 × 256 à la qualité plancher tient tout juste ; la réduction estimée depuis 400 px viserait 243 px.
    const r = await fitWeight({ width: 400, height: 400, quality: 0.8 }, true, MIN_SIDE * MIN_SIDE * QUALITY_FLOOR, e.encode);
    expect(r?.attempt).toMatchObject({ width: MIN_SIDE, height: MIN_SIDE });
  });

  it('poids qui baisse à peine avec la taille : la recherche se termine, au côté minimal', async () => {
    const e = encoder(() => 0);
    const slow = async (a: Attempt) => ({ size: 2_000_000 + (await e.encode(a)).size + a.width });
    expect(await fitWeight({ width: 100_000, height: 60_000, quality: 0.8 }, true, 1_000_000, slow)).toBeNull();
    // Au plus deux encodages par tour, et au moins 10 % de côté en moins à chaque tour.
    expect(e.attempts.length).toBeLessThanOrEqual(2 * Math.ceil(Math.log(MIN_SIDE / 100_000) / Math.log(0.9)) + 2);
    expect(Math.max(e.attempts.at(-1)!.width, e.attempts.at(-1)!.height)).toBe(MIN_SIDE);
  });

  it('image déjà plus petite que le côté minimal : échec sans agrandissement, message juste', async () => {
    const e = encoder(lossy);
    expect(await fitWeight({ width: 200, height: 100, quality: 0.8 }, true, 10, e.encode)).toBeNull();
    expect(e.attempts.map((a) => [a.width, a.height, a.quality])).toEqual([[200, 100, 0.8], [200, 100, QUALITY_FLOOR]]);
    expect(weightError(200_000, 'png')).toBe(
      'Impossible de passer sous 200 Ko, même à 256 px de côté ou moins : aucun fichier produit. Choisissez un poids plus élevé, ou le JPG.',
    );
    expect(weightError(500_000, 'webp')).toMatch(/sous 500 Ko,.*ou le JPG\.$/);
    expect(weightError(2_000_000, 'jpeg')).toBe(
      'Impossible de passer sous 2 Mo, même à 256 px de côté ou moins : aucun fichier produit. Choisissez un poids plus élevé.',
    );
  });
});

describe('affichage', () => {
  const base = { width: 1600, height: 1200, before: 4_404_019, after: 389_120, quality: 0.8, qualityLowered: false, sizeLowered: false, deviceLimited: false, maxBytes: null };

  it('dimensions et poids avant → après', () => {
    expect(resultDetail(base)).toBe('1600 × 1200 px · 4,2 Mo → 380 Ko (−91 %)');
  });

  it('résultat plus lourd signalé', () => {
    expect(resultDetail({ ...base, before: 20_480, after: 25_600 })).toBe('1600 × 1200 px · 20 Ko → 25 Ko (+25 %) · plus lourd que l’original');
  });

  it('réglages abaissés pour le poids maximal, et plafond de l’appareil', () => {
    expect(resultDetail({ ...base, quality: 0.62, qualityLowered: true, sizeLowered: true, maxBytes: 500_000 })).toContain(
      'qualité abaissée à 62 % et taille réduite pour tenir sous 500 Ko',
    );
    expect(resultDetail({ ...base, sizeLowered: true, maxBytes: 2_000_000 })).toContain('taille réduite pour tenir sous 2 Mo');
    expect(resultDetail({ ...base, deviceLimited: true })).toContain('réduite à la taille maximale de cet appareil');
  });

  it('total du lot à partir de deux images', () => {
    expect(batchSummary([{ before: 2_097_152, after: 1_048_576 }])).toBeNull();
    expect(batchSummary([{ before: 2_097_152, after: 1_048_576 }, { before: 2_097_152, after: 1_048_576 }])).toBe('Lot de 2 images : 4,0 Mo → 2,0 Mo (−50 %)');
  });
});
