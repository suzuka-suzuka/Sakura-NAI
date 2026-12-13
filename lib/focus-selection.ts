import type { Frame, Point } from "./editor-geometry";

export const DEFAULT_CONTEXT = 96;
const GRID = 8;
const MAX_AREA = 768 * 768;
const snap = (value: number) => Math.round(value / GRID) * GRID;
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n)) || 0;

/** Match the focus tool's latent grid and area limit, regardless of drag direction. */
export function selectFocus(start: Point, end: Point, width: number, height: number): Frame | null {
  const x = clamp(snap(start.x), 0, width), y = clamp(snap(start.y), 0, height);
  const dx = clamp(snap(end.x), 0, width) - x, dy = clamp(snap(end.y), 0, height) - y;
  const scale = Math.min(1, Math.sqrt(MAX_AREA / Math.abs(dx * dy)));
  const w = Math.floor(Math.abs(dx) * scale / GRID) * GRID;
  const h = Math.floor(Math.abs(dy) * scale / GRID) * GRID;
  if (w < 4 * GRID || h < 4 * GRID) return null;
  return { x: dx < 0 ? x - w : x, y: dy < 0 ? y - h : y, width: w, height: h };
}

/** Context may hang off an image edge so the editable area can reach the last pixel. */
export function moveFocus(box: Frame, delta: Point, width: number, height: number, context: number): Frame {
  return { ...box,
    x: clamp(box.x + snap(delta.x), -context, width - box.width + context),
    y: clamp(box.y + snap(delta.y), -context, height - box.height + context),
  };
}

export function focusAreas(box: Frame, context: number, width: number, height: number) {
  const clip = (padding: number) => {
    const x = Math.max(0, box.x + padding), y = Math.max(0, box.y + padding);
    return { x, y,
      width: Math.max(0, Math.min(width, box.x + box.width - padding) - x),
      height: Math.max(0, Math.min(height, box.y + box.height - padding) - y),
    };
  };
  return { crop: clip(0), inner: clip(context) };
}

/** Clip the merged transparent brush layer before exporting it as opaque grayscale.
 * An empty inner selection means "inpaint the whole interior", not a saved brush stroke. */
export function applyFocusMask(data: Uint8ClampedArray, width: number, inner: Frame) {
  if (!inner.width || !inner.height) throw new Error("Empty focus area");
  const { x, y, width: w, height: h } = inner;
  let painted = false;
  for (let row = 0; row < data.length / (4 * width); row++) {
    const start = row * width * 4;
    if (row < y || row >= y + h) {
      data.fill(0, start, start + width * 4);
      continue;
    }
    data.fill(0, start, start + x * 4);
    data.fill(0, start + (x + w) * 4, start + width * 4);
    for (let i = start + x * 4 + 3; !painted && i < start + (x + w) * 4; i += 4)
      painted = data[i] !== 0;
  }
  if (!painted) for (let row = y; row < y + h; row++)
    data.fill(255, (row * width + x) * 4, (row * width + x + w) * 4);
  return !painted;
}
