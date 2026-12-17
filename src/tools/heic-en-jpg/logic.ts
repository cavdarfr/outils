import { replaceExtension } from '../../lib/files';

export type OutputFormat = 'jpeg' | 'png';

export const MIME: Record<OutputFormat, string> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
};

const EXTENSION: Record<OutputFormat, string> = {
  jpeg: 'jpg',
  png: 'png',
};

/** Nom du fichier converti : même nom, extension du format de sortie. */
export function outputName(name: string, format: OutputFormat): string {
  return replaceExtension(name, EXTENSION[format]);
}

/**
 * Plafond de pixels décodés, pour éviter que le navigateur ferme l'onglet faute de mémoire.
 * Les iPhone et iPad disposent de beaucoup moins de mémoire par onglet qu'un ordinateur.
 */
export function pixelBudget(isAppleMobile: boolean): number {
  return isAppleMobile ? 50_000_000 : 120_000_000;
}
