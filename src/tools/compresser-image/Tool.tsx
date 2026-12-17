import { useEffect, useState } from 'preact/hooks';
import Dropzone from '../../components/Dropzone';
import ResultList from '../../components/ResultList';
import { isAppleMobile } from '../../lib/files';
import { pixelBudget, type ImageFormat } from '../../lib/image';
import { useFileJobs } from '../../lib/useFileJobs';
import { FORMAT_LABEL, SIZES, WEIGHTS, batchSummary, outputName, resultDetail } from './logic';
import type { Payload, Result } from './worker';

const createWorker = () => new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });

/** Vrai si le navigateur sait enregistrer en WebP (Safari rend un PNG à la place). */
function canEncodeWebp(): boolean {
  try {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    return canvas.toDataURL('image/webp').startsWith('data:image/webp');
  } catch {
    return false;
  }
}

const FORMAT_HINT: Record<ImageFormat, string> = {
  jpeg: 'JPG : accepté partout ; la transparence devient un fond blanc.',
  webp: 'WebP : plus léger, mais refusé par certains sites.',
  png: 'PNG : sans perte et non optimisé ; pour l’alléger, réduisez sa taille.',
};

/** Retrouve l'option d'une liste à partir de la valeur d'un `<select>` (chaîne vide : null). */
function optionValue(raw: string): number | null {
  return raw ? Number(raw) : null;
}

export default function Tool() {
  const [format, setFormat] = useState<ImageFormat>('jpeg');
  const [quality, setQuality] = useState(0.8);
  const [maxSide, setMaxSide] = useState<number | null>(null);
  const [maxBytes, setMaxBytes] = useState<number | null>(null);
  // Inconnu au rendu du serveur : détecté après le chargement de la page.
  const [webp, setWebp] = useState<boolean | null>(null);
  const jobs = useFileJobs<Payload, Result>(createWorker);

  useEffect(() => setWebp(canEncodeWebp()), []);

  const settings = { format, quality, maxSide, maxBytes };
  const [applied, setApplied] = useState(settings);
  const [mixed, setMixed] = useState(false);
  const changed = applied.format !== format || applied.quality !== quality || applied.maxSide !== maxSide || applied.maxBytes !== maxBytes;

  function addFiles(files: File[], replace = false) {
    if (replace) jobs.clear();
    setMixed(!replace && jobs.items.length > 0 && (mixed || changed));
    setApplied(settings);
    const budget = pixelBudget(isAppleMobile());
    jobs.process(
      files,
      (file) => ({ file, format, quality, maxSide, maxBytes, pixelBudget: budget }),
      (file, res) => ({
        blob: res.blob,
        name: outputName(file.name, format),
        detail: resultDetail({ ...res, before: file.size, after: res.blob.size, maxBytes }),
      }),
    );
  }

  const formats: ImageFormat[] = webp ? ['jpeg', 'webp', 'png'] : ['jpeg', 'png'];
  const summary = batchSummary(jobs.items.flatMap((it) => (it.status === 'ok' && it.blob ? [{ before: it.file.size, after: it.blob.size }] : [])));

  return (
    <div class="tool converter">
      <fieldset class="options">
        <legend class="visually-hidden">Réglages de compression</legend>
        <div class="option">
          <span class="option-label" id="format-label">
            Format
          </span>
          <div class="segmented" role="radiogroup" aria-labelledby="format-label">
            {formats.map((f) => (
              <label key={f} class={format === f ? 'active' : ''}>
                <input type="radio" name="format" value={f} checked={format === f} onChange={() => setFormat(f)} />
                {FORMAT_LABEL[f]}
              </label>
            ))}
          </div>
        </div>
        {format !== 'png' && (
          <label class="option">
            <span class="option-label">Qualité {Math.round(quality * 100)} %</span>
            <input
              type="range"
              min={0.5}
              max={1}
              step={0.05}
              value={quality}
              onInput={(e) => setQuality(Number((e.target as HTMLInputElement).value))}
            />
          </label>
        )}
        <label class="option">
          <span class="option-label">Taille</span>
          <select value={maxSide ?? ''} onChange={(e) => setMaxSide(optionValue((e.target as HTMLSelectElement).value))}>
            {SIZES.map((s) => (
              <option key={s.label} value={s.value ?? ''}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
        <label class="option">
          <span class="option-label">Poids maximal</span>
          <select value={maxBytes ?? ''} onChange={(e) => setMaxBytes(optionValue((e.target as HTMLSelectElement).value))}>
            {WEIGHTS.map((w) => (
              <option key={w.label} value={w.value ?? ''}>
                {w.label}
              </option>
            ))}
          </select>
        </label>
      </fieldset>
      <p class="hint">
        {FORMAT_HINT[format]}
        {webp === false && ' WebP indisponible : ce navigateur ne sait pas l’enregistrer.'}
      </p>

      <Dropzone
        onFiles={addFiles}
        accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp,.heic,.heif"
        title="Choisir des images"
        hint="JPG, PNG ou WebP (HEIC si votre navigateur le lit)"
      />
      {jobs.items.length > 0 && (changed || mixed) ? (
        <div class="reconvert">
          <p>Les nouveaux réglages s’appliquent aux prochaines images. Les résultats existants restent inchangés.</p>
          <button type="button" class="button" disabled={jobs.busy || jobs.zipping} onClick={() => addFiles(jobs.items.map((item) => item.file), true)}>
            Recompresser le lot
          </button>
        </div>
      ) : (
        <p class="hint">Compression automatique dès l’ajout des images. Aucune métadonnée (EXIF, GPS) n’est recopiée.</p>
      )}
      {summary && <p class="batch-summary">{summary}</p>}

      <ResultList
        items={jobs.items}
        doneCount={jobs.doneCount}
        busy={jobs.busy}
        zipping={jobs.zipping}
        onDownloadAll={() => jobs.downloadAll('images-compressees.zip')}
        onClear={jobs.clear}
        doneLabel="compressées"
      />
    </div>
  );
}
