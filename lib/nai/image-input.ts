import { Model, type GenerationPayload } from "./protocol";
import type { GenerationSettings } from "./types";
import { isV5Model, V5_CURATED, V5_FULL, V5_FULL_MEDIUM, type GenerationModel } from "./models";
import { compositeInpainting, prepareInpaintingMasks } from "./inpainting-composite";
import { throwIfAborted } from "./abort";

const imageBytes = (url: string) => url.replace(/^data:image\/[^;]+;base64,/, "");

const INPAINTING_MODELS: Record<GenerationModel, string> = {
  [Model.V3]: "nai-diffusion-3-inpainting",
  [Model.FURRY]: "nai-diffusion-furry-3-inpainting",
  [Model.V4]: "nai-diffusion-4-full-inpainting",
  [Model.V4_CUR]: "nai-diffusion-4-curated-inpainting",
  [Model.V4_5]: "nai-diffusion-4-5-full-inpainting",
  [Model.V4_5_CUR]: "nai-diffusion-4-5-curated-inpainting",
  [V5_FULL]: "nai-diffusion-5-full-inpainting",
  [V5_FULL_MEDIUM]: "nai-diffusion-5-full-medium-inpainting",
  [V5_CURATED]: "nai-diffusion-4-5-curated-inpainting",
};

/** NovelAI uses V4.5 Curated for V5 Curated inpainting. */
export function effectiveInpaintingSettings<T extends Pick<GenerationSettings, "model" | "imageSource">>(s: T): T {
  return s.model === V5_CURATED && s.imageSource?.mode === "infill" ? { ...s, model: Model.V4_5_CUR } : s;
}

/** Image and mask data are submitted explicitly; website-only cache keys are never needed. */
export function applyImageInput(payload: GenerationPayload, s: GenerationSettings, seed: number): GenerationPayload {
  const image = s.imageSource;
  if (!image) return payload;
  if (!image.dataUrl || !Number.isFinite(image.strength) || image.strength < 0 || image.strength > 1 ||
    !Number.isFinite(image.noise) || image.noise < 0 || image.noise > 1)
    throw new Error("Invalid image strength or noise");
  const p = payload.parameters;
  if (image.upscaledEnhance) {
    if (image.mode !== "img2img" || !isV5Model(s.model)) throw new Error("Max enhancement requires V5 Image2Image");
    p.upscaled_enhance = true;
  }
  payload.action = image.mode;
  Object.assign(p, { image: imageBytes(image.dataUrl), strength: image.strength, noise: image.noise,
    extra_noise_seed: (seed - 1) >>> 0, add_original_image: image.mode !== "infill", color_correct: false });
  if (image.mode === "infill") {
    if (!image.mask) throw new Error("Draw an inpainting mask first");
    if (![image.width, image.height].every(n => Number.isInteger(n) && n > 0)) throw new Error("Invalid source image dimensions");
    if (!Number.isFinite(image.inpaintStrength) || image.inpaintStrength < 0 || image.inpaintStrength > 1)
      throw new Error("Invalid inpainting strength");
    payload.model = INPAINTING_MODELS[s.model];
    p.mask = imageBytes(image.mask);
    p.inpaintImg2ImgStrength = image.inpaintStrength;
    if (image.inpaintStrength !== 1 && (isV5Model(s.model) || s.model.includes("diffusion-4")))
      p.img2img = { strength: image.inpaintStrength, color_correct: true };
  }
  return payload;
}

/** Match the base image to the request canvas; resize infill mask coverage alongside it. */
export async function prepareImageInput(s: GenerationSettings, signal?: AbortSignal): Promise<GenerationSettings> {
  throwIfAborted(signal);
  const source = s.imageSource;
  if (!source || (source.width === s.width && source.height === s.height)) return s;
  const resize = async (url: string) => {
    const image = new Image(); image.src = url; await image.decode();
    throwIfAborted(signal);
    const canvas = document.createElement("canvas"); canvas.width = s.width; canvas.height = s.height;
    const ctx = canvas.getContext("2d"); if (!ctx) throw new Error("Unable to prepare image input");
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(image, 0, 0, s.width, s.height);
    return canvas.toDataURL("image/png");
  };
  if (source.mode === "infill" && !source.mask) throw new Error("Draw an inpainting mask first");
  const [dataUrl, mask] = await Promise.all([
    resize(source.dataUrl),
    source.mode === "infill" ? resize(source.mask!) : source.mask,
  ]);
  throwIfAborted(signal);
  return { ...s, imageSource: { ...source, dataUrl, mask, width: s.width, height: s.height } };
}

/** Infill returns a generated canvas; blend its patch and preserve pixels beyond the soft mask. */
export async function prepareInpainting(s: GenerationSettings, signal?: AbortSignal) {
  const settings = await prepareImageInput(s, signal), source = settings.imageSource;
  if (source?.mode !== "infill") return { settings };
  if (!source.mask) throw new Error("Draw an inpainting mask first");
  const decode = async (url: string) => {
    const image = new Image(); image.src = url; await image.decode(); throwIfAborted(signal); return image;
  };
  const canvas = () => {
    const c = document.createElement("canvas"); c.width = settings.width; c.height = settings.height;
    const ctx = c.getContext("2d"); if (!ctx) throw new Error("Unable to prepare inpainting image");
    return { c, ctx };
  };
  const [original, maskImage] = await Promise.all([decode(source.dataUrl), decode(source.mask)]);
  if (original.naturalWidth !== settings.width || original.naturalHeight !== settings.height ||
    maskImage.naturalWidth !== settings.width || maskImage.naturalHeight !== settings.height)
    throw new Error("Inpainting image and mask dimensions must match the generation canvas");
  const mask = canvas(); mask.ctx.drawImage(maskImage, 0, 0);
  const maskPixels = mask.ctx.getImageData(0, 0, settings.width, settings.height);
  const result = canvas(); result.ctx.drawImage(original, 0, 0);
  const base = result.ctx.getImageData(0, 0, settings.width, settings.height);
  const masks = prepareInpaintingMasks(maskPixels.data, settings.width, settings.height, base.data);
  const requestPixels = mask.ctx.createImageData(settings.width, settings.height);
  requestPixels.data.set(masks.requestMask);
  mask.ctx.putImageData(requestPixels, 0, 0);
  const blend = canvas(), blendPixels = blend.ctx.createImageData(settings.width, settings.height);
  blendPixels.data.set(masks.compositeMask); blend.ctx.putImageData(blendPixels, 0, 0);
  const compose = async (url: string) => {
    const image = await decode(url);
    const patch = canvas(); patch.ctx.drawImage(image, 0, 0, settings.width, settings.height);
    const pixels = patch.ctx.getImageData(0, 0, settings.width, settings.height);
    pixels.data.set(compositeInpainting(base.data, pixels.data, masks.compositeMask));
    patch.ctx.putImageData(pixels, 0, 0);
    return patch.c.toDataURL("image/png");
  };
  return { settings: { ...settings, imageSource: { ...source, mask: mask.c.toDataURL("image/png") } }, compose, compositeMask: blend.c };
}
