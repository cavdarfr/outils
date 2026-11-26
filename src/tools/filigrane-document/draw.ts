import { LINE_HEIGHT, fontSizeFor, mosaic, textLines, type WatermarkSettings } from './logic';

type Context2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** Police système uniquement : aucune police n'est téléchargée. */
const FONT_FAMILY = 'Helvetica, Arial, sans-serif';

/**
 * Dessine le filigrane en mosaïque sur toute la surface `width` × `height` d'un canvas déjà rempli.
 * Sert au traitement des images (worker) et à l'aperçu (page).
 */
export function drawWatermark(ctx: Context2D, width: number, height: number, settings: WatermarkSettings): void {
  const lines = textLines(settings.text);
  if (lines.length === 0) return;
  const size = fontSizeFor(width, height, settings.sizePercent);
  ctx.save();
  ctx.font = `bold ${size}px ${FONT_FAMILY}`;
  ctx.fillStyle = settings.color;
  ctx.globalAlpha = settings.opacity;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const blockWidth = Math.max(...lines.map((l) => ctx.measureText(l).width));
  const lineStep = size * LINE_HEIGHT;
  const blockHeight = lineStep * lines.length;
  const rad = (settings.angle * Math.PI) / 180;
  for (const p of mosaic({ width, height, blockWidth, blockHeight, angle: settings.angle, density: settings.density })) {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    // La mosaïque est calculée y vers le haut ; le canvas a y vers le bas.
    ctx.translate(p.x, height - p.y);
    ctx.rotate(-rad);
    lines.forEach((line, k) => ctx.fillText(line, 0, (k - (lines.length - 1) / 2) * lineStep));
  }
  ctx.restore();
}
