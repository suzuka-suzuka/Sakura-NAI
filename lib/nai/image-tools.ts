import { DEFAULT_SETTINGS, type GenerationSettings } from "./types";
import { snapGenerationDimension } from "./dimensions";
import { isV5Model, maxSamples, migrateSmea } from "./models";
import { resolveEffortModel } from "./effort";
import { focusedRequestSettings } from "./focused-inpainting";
import { activePreciseReferences } from "./precise-reference";
import { activeVibes } from "./vibes";

export type EnhanceFactor = 1 | 1.5 | 2 | "max";
type ToolImage = { dataUrl: string; settings: GenerationSettings };
export type Enhancement = {
  source: ToolImage;
  factor: EnhanceFactor;
  magnitude: number;
  strength: number;
  noise: number;
  advanced: boolean;
};
export const ENHANCE_LEVELS = [
  { strength: 0.2, noise: 0 }, { strength: 0.4, noise: 0 },
  { strength: 0.5, noise: 0 }, { strength: 0.6, noise: 0 },
  { strength: 0.7, noise: 0.1 },
] as const;
export const MAX_ENHANCE_PIXELS = 3145728;
export const VARIATION_DEFAULTS = { strength: 0.8, noise: 0.1 };

/** floor(source × factor): the size the website's enhance step computes, used to choose the offered factors. */
function scaledSize(width: number, height: number, factor: EnhanceFactor) {
  const multiplier = factor === "max" ? 1 : factor;
  return { width: Math.floor(width * multiplier), height: Math.floor(height * multiplier) };
}

/** Request canvas. The website rounds every request's width and height to the nearest multiple of 64 just
 * before sending (ties go up), so 832 × 1216 at 1.5× is computed as 1248 × 1824 and sent as 1280 × 1856,
 * and Max sends the source size rounded the same way. */
function enhanceSize(width: number, height: number, factor: EnhanceFactor) {
  const size = scaledSize(width, height, factor);
  return { width: snapGenerationDimension(size.width), height: snapGenerationDimension(size.height) };
}

export function enhanceFactors(source: ToolImage, model: GenerationSettings["model"]): EnhanceFactor[] {
  const { width, height } = source.settings;
  const normalPortraitOrLandscape = Math.min(width, height) === 832 && Math.max(width, height) === 1216;
  const factors: EnhanceFactor[] = normalPortraitOrLandscape ? [1.5, 1] : ([2, 1.5, 1] as const).filter(factor => {
    const size = scaledSize(width, height, factor);
    return size.width * size.height <= MAX_ENHANCE_PIXELS && size.width % 64 === 0 && size.height % 64 === 0;
  });
  if (isV5Model(model) && width * height < MAX_ENHANCE_PIXELS * 0.8) factors.unshift("max");
  return factors;
}

export function resolveEnhanceFactor(enhancement: Enhancement, model: GenerationSettings["model"]): EnhanceFactor | undefined {
  const factors = enhanceFactors(enhancement.source, model);
  return factors.includes(enhancement.factor) ? enhancement.factor : factors[0];
}

/** NovelAI website's Max billing canvas: 2× on a 16 px source grid, then fitted to 3 MP on a 32 px grid. */
export function maxEnhanceBillingSize(width: number, height: number) {
  const w = Math.floor(width / 16) * 16 * 2, h = Math.floor(height / 16) * 16 * 2;
  const k = Math.min(1, Math.sqrt(MAX_ENHANCE_PIXELS / (w * h)));
  let bw = 32 * Math.round(w * k / 32), bh = 32 * Math.round(h * k / 32);
  if (bw * bh > MAX_ENHANCE_PIXELS) { bw = 32 * Math.floor(w * k / 32); bh = 32 * Math.floor(h * k / 32); }
  return { width: bw, height: bh };
}

/** The canvas the price is computed on: the request canvas, except Max, which bills its expanded canvas.
 * Focused inpainting already requests its detail canvas as `width` × `height`. */
export function imageToolBillingSize(s: GenerationSettings) {
  if (s.imageSource?.mode === "img2img") {
    // The website prices Max from the source image's own size, before rounding the request canvas.
    if (isV5Model(s.model) && s.imageSource.upscaledEnhance) return maxEnhanceBillingSize(s.imageSource.width, s.imageSource.height);
    if (s.imageSource.tool === "enhance")
      return { width: Math.round(s.width / 64) * 64, height: Math.round(s.height / 64) * 64 };
  }
  return { width: s.width, height: s.height };
}

/** Displayed and saved output size. Max sends the source canvas; like the NovelAI website, its result is
 * recorded at up to 2× the source, fitted to 3 MP with floored edges. Pricing uses imageToolBillingSize. */
export function imageToolOutputSize(s: GenerationSettings) {
  if (s.imageSource?.mode === "infill" && s.imageSource.focused)
    return { width: s.imageSource.width, height: s.imageSource.height };
  if (!isV5Model(s.model) || s.imageSource?.mode !== "img2img" || !s.imageSource.upscaledEnhance)
    return { width: s.width, height: s.height };
  const factor = Math.min(2, Math.sqrt(MAX_ENHANCE_PIXELS / (s.width * s.height)));
  return { width: Math.floor(s.width * factor), height: Math.floor(s.height * factor) };
}

export function activeGenerationSettings(settings: GenerationSettings, enhancement: Enhancement | null): GenerationSettings {
  const factor = enhancement && resolveEnhanceFactor(enhancement, settings.model);
  const effective = enhancement && factor
    ? imageToolSettings(enhancement.source, "enhance", { ...enhancement, factor, settings })
    : focusedRequestSettings(settings);
  return resolveEffortModel(effective);
}

/** Keep Enhance's visual tags outside a manual text-rendering block. */
export function enhancePrompt(prompt: string) {
  if (prompt.includes("upscaled, blurry")) return prompt;
  const addition = ", -2::upscaled, blurry::,";
  const match = /(?:^|[\n,])\s*text\s*:(?!:)/i.exec(prompt);
  const at = match?.index ?? prompt.length;
  return prompt.slice(0, at) + addition + prompt.slice(at);
}

/** Shared by the toolbar quote, options dialog and generation submission. */
export function imageToolSettings(source: ToolImage, kind: "enhance" | "variations", options: { factor?: EnhanceFactor; strength?: number; noise?: number; settings?: GenerationSettings } = {}): GenerationSettings {
  const variations = kind === "variations";
  const panel = options.settings ?? DEFAULT_SETTINGS;
  const settings = migrateSmea(variations ? source.settings : options.settings ?? source.settings);
  const factor = variations ? 1 : options.factor ?? 1;
  const { width, height } = source.settings;
  const result = resolveEffortModel({
    ...DEFAULT_SETTINGS, ...settings,
    prompt: !variations && factor !== "max" && (isV5Model(settings.model) || settings.model.includes("4-5")) ? enhancePrompt(settings.prompt) : settings.prompt,
    ...enhanceSize(width, height, factor),
    seed: -1, nSamples: variations ? Math.min(3, maxSamples(width, height)) : 1,
    ...(variations ? { vibe: panel.vibe, directorReference: panel.directorReference, normalizeReferenceStrength: panel.normalizeReferenceStrength } : {}),
    imageSource: { dataUrl: source.dataUrl, width, height, mode: "img2img", tool: kind,
      strength: options.strength ?? (variations ? VARIATION_DEFAULTS.strength : 0.5),
      noise: options.noise ?? (variations ? VARIATION_DEFAULTS.noise : 0), inpaintStrength: 1,
      ...(factor === "max" ? { upscaledEnhance: true } : {}) },
  });
  return variations ? { ...result, directorReference: activePreciseReferences(result), vibe: activeVibes(result) } : result;
}
