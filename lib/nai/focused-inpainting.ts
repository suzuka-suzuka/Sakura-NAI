import type { GenerationSettings } from "./types";
import { snapGenerationDimension } from "./dimensions";
import { focusedCrop, type Frame } from "../editor-geometry";
import { focusAreas } from "../focus-selection";
import { prepareInpainting } from "./image-input";
import { compositeInpainting } from "./inpainting-composite";
import { throwIfAborted } from "./abort";

const FOCUSED_SCALE_THRESHOLD = 0.8 * 1048576;

/** The website quotes a large crop before rounding; small crops are resized on the 64-pixel grid. */
export function focusedQuoteSize(width: number, height: number) {
  const area = width * height;
  if (area >= FOCUSED_SCALE_THRESHOLD) return { width, height };
  const ratio = Math.sqrt(1048576 / area);
  const edge = (value: number) => Math.max(64, Math.floor(Math.floor(value * ratio) / 64) * 64);
  return { width: edge(width), height: edge(height) };
}

export function focusedRequestSize(width: number, height: number) {
  if (width * height < FOCUSED_SCALE_THRESHOLD) return focusedQuoteSize(width, height);
  return { width: snapGenerationDimension(width), height: snapGenerationDimension(height) };
}

export function focusedRequestSettings(s: GenerationSettings): GenerationSettings {
  const source = s.imageSource;
  return source?.mode === "infill" && source.focused && source.focusedRegion
    ? { ...s, ...focusedRequestSize(source.focusedRegion.width, source.focusedRegion.height) } : s;
}

async function decode(url: string, signal?: AbortSignal) {
  const image = new Image();
  image.src = url;
  await image.decode();
  throwIfAborted(signal);
  return image;
}

function canvas(width: number, height: number) {
  const c = document.createElement("canvas");
  c.width = width; c.height = height;
  const ctx = c.getContext("2d");
  if (!ctx) throw new Error("Unable to prepare inpainting image");
  return { c, ctx };
}

export async function resolveFocusedRegion(s: GenerationSettings, signal?: AbortSignal): Promise<GenerationSettings> {
  throwIfAborted(signal);
  const source = s.imageSource;
  if (source?.mode !== "infill" || !source.focused || source.focusedRegion) return s;
  if (!source.mask) throw new Error("Draw an inpainting mask first");
  const image = await decode(source.mask, signal);
  const mask = canvas(source.width, source.height);
  mask.ctx.drawImage(image, 0, 0, source.width, source.height);
  const region = focusedCrop(mask.ctx.getImageData(0, 0, source.width, source.height).data, source.width, source.height);
  if (!region) throw new Error("Draw an inpainting mask first");
  return { ...s, imageSource: { ...source, focusedRegion: region } };
}

export function charactersInFocusedRegion(characters: GenerationSettings["characters"], source: { width: number; height: number }, crop: Frame) {
  const clamp = (value: number) => Math.max(0, Math.min(1, value));
  return characters.map(character => ({ ...character, center: {
    x: clamp((character.center.x * source.width - crop.x) / crop.width),
    y: clamp((character.center.y * source.height - crop.y) / crop.height),
  } }));
}

/** Prepare a detail crop with the same soft composite mask as ordinary inpainting. */
export async function prepareFocusedInpainting(s: GenerationSettings, signal?: AbortSignal) {
  s = focusedRequestSettings(await resolveFocusedRegion(s, signal));
  const source = s.imageSource;
  if (source?.mode !== "infill" || !source.focused) return null;
  throwIfAborted(signal);
  const crop = source.focusedRegion;
  if (!source.mask || !crop) throw new Error("Draw an inpainting mask first");
  const selection = source.focusSelection;
  const inner = selection
    ? focusAreas(selection.box, selection.context, source.width, source.height).inner
    : crop;
  const [original, maskImage] = await Promise.all([decode(source.dataUrl, signal), decode(source.mask, signal)]);
  const mask = canvas(source.width, source.height);
  mask.ctx.drawImage(maskImage, 0, 0, source.width, source.height);
  const maskPixels = mask.ctx.getImageData(0, 0, source.width, source.height);
  const input = canvas(s.width, s.height), inputMask = canvas(s.width, s.height);
  input.ctx.drawImage(original, crop.x, crop.y, crop.width, crop.height, 0, 0, s.width, s.height);
  if (selection) inputMask.ctx.imageSmoothingEnabled = false;
  inputMask.ctx.drawImage(mask.c, crop.x, crop.y, crop.width, crop.height, 0, 0, s.width, s.height);
  const prepared: GenerationSettings = {
    ...s, characters: charactersInFocusedRegion(s.characters, source, crop),
    imageSource: { ...source, focusedRegion: undefined, dataUrl: input.c.toDataURL("image/png"), mask: inputMask.c.toDataURL("image/png"), width: s.width, height: s.height },
  };
  const inpainting = await prepareInpainting(prepared, signal);
  if (!inpainting.compositeMask) throw new Error("Unable to prepare inpainting mask");
  const blend = canvas(crop.width, crop.height);
  blend.ctx.drawImage(inpainting.compositeMask, 0, 0, crop.width, crop.height);
  const blendPixels = blend.ctx.getImageData(0, 0, crop.width, crop.height);
  const sourceCanvas = canvas(source.width, source.height);
  sourceCanvas.ctx.drawImage(original, 0, 0, source.width, source.height);
  const cropBase = sourceCanvas.ctx.getImageData(crop.x, crop.y, crop.width, crop.height);
  for (let y = 0; y < crop.height; y++) for (let x = 0; x < crop.width; x++) {
    const full = ((crop.y + y) * source.width + crop.x + x) * 4, local = (y * crop.width + x) * 4;
    if (cropBase.data[local + 3] === 0 && maskPixels.data[full] * maskPixels.data[full + 3] / 255 > 155)
      blendPixels.data[local + 3] = 255;
  }
  const compose = async (generatedUrl: string) => {
    const generated = await decode(generatedUrl, signal);
    const patch = canvas(crop.width, crop.height);
    patch.ctx.drawImage(generated, 0, 0, crop.width, crop.height);
    const replacement = patch.ctx.getImageData(0, 0, crop.width, crop.height);
    const result = canvas(source.width, source.height);
    result.ctx.drawImage(sourceCanvas.c, 0, 0);
    replacement.data.set(compositeInpainting(cropBase.data, replacement.data, blendPixels.data));
    // The minimum context area is input only, even when the soft mask extends into it.
    result.ctx.putImageData(replacement, crop.x, crop.y, inner.x - crop.x, inner.y - crop.y, inner.width, inner.height);
    return result.c.toDataURL("image/png");
  };
  throwIfAborted(signal);
  return { settings: inpainting.settings, compose };
}
