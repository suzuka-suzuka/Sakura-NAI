import { effectiveInpaintingSettings } from "./image-input";
import { isV5Model, supportsPreciseReference } from "./models";
import type { GenerationSettings, ReferenceImage } from "./types";

/** V4.5 supports precise references during inpainting; V5 Full / Medium do not.
 * V5 Curated inpainting falls back to V4.5 Curated, so it follows V4.5 rules. */
export function supportsPreciseReferenceSettings(s: Pick<GenerationSettings, "model" | "imageSource">) {
  const effective = effectiveInpaintingSettings(s);
  if (!supportsPreciseReference(effective.model)) return false;
  return effective.imageSource?.mode !== "infill" || !isV5Model(effective.model);
}

export function activePreciseReferences(s: GenerationSettings) {
  const effective = effectiveInpaintingSettings(s);
  if (!supportsPreciseReferenceSettings(effective)) return [];
  return isV5Model(effective.model) ? effective.directorReference : effective.directorReference.filter(ref => ref.referenceType !== "costume");
}

export function prefersSameOutfit(ref: ReferenceImage) {
  return ref.preferSameOutfit ?? (ref.referenceType ?? "character&style") === "character&style";
}

export function preciseReferenceCaption(ref: ReferenceImage, v5: boolean) {
  const type = ref.referenceType ?? "character&style";
  if (v5 && type === "character" && prefersSameOutfit(ref)) return "character_mainoutfit";
  if (v5 && type === "character&style" && !prefersSameOutfit(ref)) return "character&style_anyoutfit";
  return type;
}
