import { replaceExtension } from '../../lib/files';

export type OutputFormat = 'jpeg' | 'png';

const EXTENSION: Record<OutputFormat, string> = {
  jpeg: 'jpg',
  png: 'png',
};

/** Nom du fichier converti : même nom, extension du format de sortie. */
export function outputName(name: string, format: OutputFormat): string {
  return replaceExtension(name, EXTENSION[format]);
}
