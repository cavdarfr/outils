import { useEffect, useRef, useState } from 'preact/hooks';
import Dropzone from '../../components/Dropzone';
import ResultList from '../../components/ResultList';
import { formatBytes, isAppleMobile } from '../../lib/files';
import { pixelBudget } from '../../lib/image';
import { useFileJobs } from '../../lib/useFileJobs';
import { drawWatermark } from './draw';
import {
  MAX_TEXT_LENGTH,
  frenchDate,
  metadataSummary,
  outputName,
  textLines,
  unencodableChars,
  type Density,
  type WatermarkSettings,
} from './logic';
import type { PreviewBase } from './preview';
import type { Payload, Result } from './worker';
import './tool.css';

const COLORS = [
  { value: '#808080', label: 'Gris', className: 'swatch-gris' },
  { value: '#000000', label: 'Noir', className: 'swatch-noir' },
  { value: '#c00000', label: 'Rouge', className: 'swatch-rouge' },
  { value: '#1f4fbf', label: 'Bleu', className: 'swatch-bleu' },
] as const;

const DENSITIES: Array<{ value: Density; label: string }> = [
  { value: 'espace', label: 'Espacée' },
  { value: 'normal', label: 'Normale' },
  { value: 'dense', label: 'Dense' },
];

const createWorker = () => new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });

type Preview =
  | { status: 'none' }
  | { status: 'loading'; file: File }
  | { status: 'ready'; file: File; base: PreviewBase }
  | { status: 'error'; file: File; message: string };

function looksLikePdf(file: File): boolean {
  return file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
}

export default function Tool() {
  const [settings, setSettings] = useState<WatermarkSettings>({
    text: `Copie le ${frenchDate(new Date())}`,
    opacity: 0.3,
    sizePercent: 5,
    angle: 30,
    color: '#808080',
    density: 'normal',
  });
  const [selection, setSelection] = useState<File[]>([]);
  const [selected, setSelected] = useState<File | null>(null);
  const [preview, setPreview] = useState<Preview>({ status: 'none' });
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const jobs = useFileJobs<Payload, Result>(createWorker);

  const [notice, setNotice] = useState<string | null>(null);

  /**
   * Résultats obtenus avec d'autres réglages ou une autre sélection : retirés et leurs URL révoquées, dans le
   * gestionnaire même du changement (un ancien filigrane, « agence A », ne doit plus être téléchargeable).
   * Pendant un traitement, les réglages et la sélection sont verrouillés.
   */
  function invalidate() {
    if (jobs.items.length > 0) jobs.clear();
  }

  const set = <K extends keyof WatermarkSettings>(key: K, value: WatermarkSettings[K]) => {
    setSettings((s) => ({ ...s, [key]: value }));
    invalidate();
  };

  function changeSelection(files: File[]) {
    if (jobs.busy) {
      setNotice('Traitement en cours : ajoutez ou retirez des fichiers une fois terminé.');
      return;
    }
    setNotice(null);
    setSelection(files);
    if (!selected || !files.includes(selected)) setSelected(files[0] ?? null);
    invalidate();
  }

  // Date du jour côté navigateur (la page est construite à l'avance). Cet effet passe après l'activation de la page :
  // un texte saisi entre-temps est conservé.
  const initialText = settings.text;
  useEffect(() => setSettings((s) => (s.text === initialText ? { ...s, text: `Copie le ${frenchDate(new Date())}` } : s)), []);

  // Aperçu : rendu du fichier choisi, chargé une fois par fichier, jamais pendant un traitement
  // (mémoire : l'image décodée de l'aperçu ne s'ajoute pas à celles du worker).
  const previewFile = preview.status === 'none' ? null : preview.file;
  useEffect(() => {
    if (!selected) {
      setPreview({ status: 'none' });
      return;
    }
    if (previewFile === selected && preview.status !== 'loading') return;
    setPreview({ status: 'loading', file: selected });
    if (jobs.busy) return; // repris à la fin du traitement
    // Annulation réelle quand la sélection change : lectures et rendu PDF arrêtés, décodage non lancé.
    const controller = new AbortController();
    const { signal } = controller;
    import('./preview')
      .then(({ previewBase }) => previewBase(selected, pixelBudget(isAppleMobile()), signal))
      .then(
        (base) => !signal.aborted && setPreview({ status: 'ready', file: selected, base }),
        (error: unknown) => !signal.aborted && setPreview({ status: 'error', file: selected, message: error instanceof Error ? error.message : String(error) }),
      );
    return () => controller.abort();
  }, [selected, jobs.busy]);

  // Filigrane redessiné sur l'aperçu à chaque réglage.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const base = preview.status === 'ready' ? preview.base.canvas : null;
    canvas.width = base?.width ?? 780;
    canvas.height = base?.height ?? 540;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    if (base) ctx.drawImage(base, 0, 0);
    else {
      ctx.fillStyle = '#fffefa';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    drawWatermark(ctx, canvas.width, canvas.height, settings);
  }, [preview, settings]);

  const lines = textLines(settings.text);
  const badChars = unencodableChars(settings.text);
  const hasPdf = selection.some(looksLikePdf) || (previewFile === selected && preview.status === 'ready' && preview.base.kind === 'pdf');
  const preparing = !!selected && (previewFile !== selected || preview.status === 'loading');

  function apply() {
    if (selection.length === 0 || lines.length === 0 || jobs.busy || preparing) return;
    const budget = pixelBudget(isAppleMobile());
    const snapshot = { ...settings };
    jobs.clear();
    jobs.process(
      selection,
      (file) => ({ file, settings: snapshot, pixelBudget: budget }),
      (file, res) => {
        if (res.kind === 'pdf') {
          const notes = [`${res.pages} page${res.pages > 1 ? 's' : ''}`, formatBytes(res.blob.size), 'Le PDF peut conserver les images et leurs données GPS'];
          return { blob: res.blob, name: outputName(file.name, 'pdf'), detail: notes.join(' · ') };
        }
        const notes = [`${res.width} × ${res.height} px`, formatBytes(res.blob.size), metadataSummary(res.metadata, res.analyzed)];
        if (res.reduced) notes.push('réduite pour la mémoire de cet appareil');
        if (res.fallback) notes.push('enregistrée en PNG (WebP non pris en charge par ce navigateur)');
        return { blob: res.blob, name: outputName(file.name, res.format), detail: notes.join(' · ') };
      },
    );
  }

  return (
    <div class="tool filigrane">
      <div class="filigrane-layout">
        <div class="source">
          <Dropzone
            onFiles={(files) => changeSelection([...selection, ...files])}
            accept="application/pdf,.pdf,image/jpeg,image/png,image/webp,.heic,.heif"
            title={selection.length ? 'Ajouter des documents' : 'Choisir des documents'}
            hint="PDF, JPG, PNG ou WebP"
          />
          {notice && <p class="warning" role="status">{notice}</p>}
          {selected && (
            <div class="selection">
              <select aria-label="Fichier à prévisualiser" disabled={jobs.busy} value={selection.indexOf(selected)}
                onChange={(e) => setSelected(selection[Number(e.currentTarget.value)]!)}>
                {selection.map((file, i) => <option key={i} value={i}>{i + 1} / {selection.length} · {file.name}</option>)}
              </select>
              {selection.length > 1 && (
                <button type="button" class="button" disabled={jobs.busy} onClick={() => changeSelection(selection.filter((file) => file !== selected))}>
                  Retirer
                </button>
              )}
              <button type="button" class="reset" onClick={() => changeSelection([])} disabled={jobs.busy}>Vider la sélection</button>
            </div>
          )}
        </div>

        <fieldset class="options filigrane-options" disabled={jobs.busy}>
          <legend class="visually-hidden">Texte de la copie</legend>
          <label class="option option-text">
            <span class="option-label">Texte du filigrane</span>
            <textarea
              rows={2}
              maxLength={MAX_TEXT_LENGTH}
              value={settings.text}
              aria-describedby="filigrane-text-hint"
              onInput={(e) => set('text', (e.target as HTMLTextAreaElement).value)}
            />
          </label>
          <p class="hint" id="filigrane-text-hint">
            Précisez le destinataire et l’usage, par exemple « Pour l’agence du Parc, dossier de location ».
          </p>
          {badChars.length > 0 && (
            <p class="warning" role="alert">
              {hasPdf ? 'Ces caractères ne peuvent pas être écrits dans un PDF' : 'Ces caractères ne pourront pas être écrits dans un PDF'} : {badChars.join(' ')}
            </p>
          )}
        </fieldset>

        <figure class="filigrane-preview">
          {!selected && (
            <>
              <canvas ref={canvasRef} role="img" aria-label="Exemple de filigrane sur papier vierge" />
              <figcaption>Exemple sur papier vierge</figcaption>
            </>
          )}
          {preparing && <p class="preview-empty">{jobs.busy ? 'Aperçu après le traitement en cours…' : 'Préparation de l’aperçu…'}</p>}
          {selected && !preparing && preview.status === 'error' && (
            <p class="preview-empty warning" role="alert">
              {preview.message}
              {preview.message.includes('HEIC') && <> <a href="/heic-en-jpg">Convertir en JPG</a></>}
            </p>
          )}
          {selected && !preparing && preview.status === 'ready' && <canvas ref={canvasRef} role="img" aria-label={`Aperçu du filigrane sur ${preview.file.name}`} data-testid="preview" />}
          {selected && !preparing && preview.status === 'ready' && (
            <figcaption>
              Aperçu : {preview.file.name}
              {preview.base.kind === 'pdf' ? ' (première page)' : ''}
              {preview.base.transparent ? ' · damier : zones transparentes conservées' : ''}
              {preview.base.kind === 'pdf' && isAppleMobile()
                ? ' · sur cet appareil, les images de plus de 16 mégapixels ne sont pas montrées dans l’aperçu ; elles sont conservées dans le PDF produit'
                : preview.base.kind === 'pdf' ? ' · Les images de plus de 64 mégapixels ne sont pas affichées.' : ''}
            </figcaption>
          )}
        </figure>

        <details class="appearance">
          <summary>Apparence du filigrane</summary>
          <fieldset class="options filigrane-options" disabled={jobs.busy}>
            <legend class="visually-hidden">Réglages du filigrane</legend>
            <label class="option">
              <span class="option-label">Opacité {Math.round(settings.opacity * 100)} %</span>
              <input type="range" min={0.1} max={0.8} step={0.05} value={settings.opacity} onInput={(e) => set('opacity', Number((e.target as HTMLInputElement).value))} />
            </label>
            <label class="option">
              <span class="option-label">Taille {String(settings.sizePercent).replace('.', ',')} %</span>
              <input type="range" min={2} max={15} step={0.5} value={settings.sizePercent} onInput={(e) => set('sizePercent', Number((e.target as HTMLInputElement).value))} />
            </label>
            <label class="option">
              <span class="option-label">Angle {settings.angle}°</span>
              <input type="range" min={-90} max={90} step={5} value={settings.angle} onInput={(e) => set('angle', Number((e.target as HTMLInputElement).value))} />
            </label>
            <div class="option">
              <span class="option-label" id="filigrane-color-label">
                Couleur
              </span>
              <div class="segmented" role="radiogroup" aria-labelledby="filigrane-color-label">
                {COLORS.map((c) => (
                  <label key={c.value} class={settings.color === c.value ? 'active' : ''}>
                    <input type="radio" name="filigrane-color" value={c.value} checked={settings.color === c.value} onChange={() => set('color', c.value)} />
                    <span class={`swatch ${c.className}`} aria-hidden="true" />
                    {c.label}
                  </label>
                ))}
              </div>
            </div>
            <div class="option">
              <span class="option-label" id="filigrane-density-label">
                Répétition
              </span>
              <div class="segmented" role="radiogroup" aria-labelledby="filigrane-density-label">
                {DENSITIES.map((d) => (
                  <label key={d.value} class={settings.density === d.value ? 'active' : ''}>
                    <input type="radio" name="filigrane-density" value={d.value} checked={settings.density === d.value} onChange={() => set('density', d.value)} />
                    {d.label}
                  </label>
                ))}
              </div>
            </div>
          </fieldset>
        </details>

        <div class="apply">
          {hasPdf && (
            <p class="pdf-notice">
              <strong>PDF</strong> · Le filigrane peut être retiré. Les images d’origine et leurs données GPS peuvent rester accessibles.
            </p>
          )}
          <button type="button" class="button primary" onClick={apply} disabled={!selected || !lines.length || jobs.busy || preparing}>
            {jobs.busy ? 'Traitement…' : `Appliquer le filigrane${selection.length > 0 ? ` (${selection.length} fichier${selection.length > 1 ? 's' : ''})` : ''}`}
          </button>
          <p class="hint">Vous téléchargez une copie. L’original reste intact.</p>
        </div>
      </div>

      <ResultList
        items={jobs.items}
        doneCount={jobs.doneCount}
        busy={jobs.busy}
        zipping={jobs.zipping}
        onDownloadAll={() => jobs.downloadAll('documents-filigrane.zip')}
        onClear={jobs.clear}
        doneLabel="traités"
      />
    </div>
  );
}
