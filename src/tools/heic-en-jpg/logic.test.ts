import { describe, expect, it } from 'vitest';
import { outputName } from './logic';

describe('outputName', () => {
  it("remplace l'extension", () => {
    expect(outputName('IMG_0001.HEIC', 'jpeg')).toBe('IMG_0001.jpg');
    expect(outputName('vacances.été.webp', 'png')).toBe('vacances.été.png');
  });

  it('ajoute une extension si absente', () => {
    expect(outputName('photo', 'jpeg')).toBe('photo.jpg');
    expect(outputName('.heic', 'jpeg')).toBe('fichier.jpg');
  });
});
