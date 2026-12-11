import { effectiveEffortSettings } from "./effort";
import { isV4Model, isV5Model, isMediumModel, isV3Model, maxSamples, resolveSmea } from "./models";
import { activePreciseReferences } from "./precise-reference";
import type { GenerationSettings } from "./types";
import { imageToolBillingSize } from "./image-tools";
import { effectiveInpaintingSettings } from "./image-input";
import { focusedQuoteSize, focusedRequestSettings } from "./focused-inpainting";
import { activeVibes, vibeEncoding } from "./vibes";

export type AccountInfo = {
  tier: number;
  active: boolean;
  expiresAt?: number;
  accountType?: number;
  anlas: number | null;
  usage: { percent: number; isNegative: boolean } | null;
  relayStaminaImages?: number;
};
export function parseAccount(value: unknown): AccountInfo {
  const v = value as Record<string, unknown> | null;
  if (!v || typeof v.tier !== "number" || typeof v.active !== "boolean") throw new Error("Invalid subscription response");
  const credits = v.trainingStepsLeft as Record<string, unknown> | undefined;
  const usage = v.usage as Record<string, unknown> | undefined;
  const relay = v.relay as Record<string, unknown> | undefined;
  const stamina = relay?.stamina as Record<string, unknown> | undefined;
  const relayStaminaImages = stamina?.availableImagesExact;
  return {
    tier: v.tier, active: v.active,
    expiresAt: typeof v.expiresAt === "number" && Number.isFinite(v.expiresAt) ? v.expiresAt : undefined,
    accountType: typeof v.accountType === "number" ? v.accountType : undefined,
    anlas: typeof credits?.fixedTrainingStepsLeft === "number" && typeof credits?.purchasedTrainingSteps === "number" ? credits.fixedTrainingStepsLeft + credits.purchasedTrainingSteps : null,
    usage: typeof usage?.percent === "number" && typeof usage.isNegative === "boolean"
      ? { percent: Math.max(0, Math.min(100, usage.percent)), isNegative: usage.isNegative } : null,
    ...(typeof relayStaminaImages === "number" && Number.isFinite(relayStaminaImages) && relayStaminaImages >= 0
      ? { relayStaminaImages } : {}),
  };
}

export const GENERATION_TOO_LONG = "These settings would take too long to generate.";

export type CostEstimate = { total: number; requestTotal: number; base: number; references: number; encoding: number; accountKnown: boolean; usesAllowance: boolean; valid: boolean };
/** Current dedicated V5 2x upscaler; the input pixel count selects the price tier. */
export function upscaleCost(width: number, height: number): number | null {
  const area = width * height;
  if (!Number.isFinite(area) || area <= 0 || area > 3_145_728) return null;
  return area <= 1_048_576 ? 1 : area <= 1_747_627 ? 2 : area <= 2_446_678 ? 3 : 4;
}
/** Official subscription check (accountType 1–4, or a paid tier that has not expired).
 * Relay keys without an expiry report no `expiresAt`, so they fall back to the `active` flag. */
function subscriptionActive(account: AccountInfo | null): account is AccountInfo {
  return !!account && ([1, 2, 3, 4].includes(account.accountType ?? 0) ||
    (account.expiresAt !== undefined ? account.expiresAt > Date.now() / 1000 && account.tier > 0 : account.active));
}
/** Opus (tier 3) and any higher tier receive the free-image benefit. */
export const isOpusAccount = (account: AccountInfo | null) => subscriptionActive(account) && account.tier >= 3;

/** Director tools price a 28-step image whose source is fitted into 1–3 MP with floored edges.
 * Background removal is never free; the other tools are free for Opus up to 1 MP. */
export function augmentCost(width: number, height: number, backgroundRemoval: boolean, account: AccountInfo | null) {
  let w = width, h = height;
  if (!(w > 0 && h > 0)) w = h = 1024; // Unknown sizes price at the 1 MP minimum.
  if (w * h > 3145728) { const r = Math.sqrt(3145728 / (w * h)); w = Math.floor(w * r); h = Math.floor(h * r); }
  if (w * h < 1048576) { const r = Math.sqrt(1048576 / (w * h)); w = Math.floor(w * r); h = Math.floor(h * r); }
  const area = w * h;
  const base = Math.max(2, Math.ceil(2.951823174884865e-6 * area + 5.753298233447344e-7 * area * 28));
  return backgroundRemoval ? base * 3 + 5 : isOpusAccount(account) && area <= 1048576 ? 0 : base;
}

/** Vibes that still need a paid encoding. Without a client, count the Vibes lacking a stored encoding. */
export function uncachedVibeCount(s: GenerationSettings, client?: { uncachedVibes(s: GenerationSettings): number } | null) {
  return client ? client.uncachedVibes(s) : activeVibes(s).filter(ref => !vibeEncoding(ref, s.model)).length;
}

/** Mirrors the NovelAI website's frontend pricing, checked against novelai.net/image on 2026-12-11.
 * Originally adapted from Aaalice_NAI_Launcher; see THIRD_PARTY_NOTICES.md.
 * The price uses the model actually requested: V5 Curated inpainting runs on V4.5 Curated inpainting,
 * so it has no V5 multiplier and no V5 allowance check.
 * The V5 multiplier is applied AFTER rounding the area/step base, then rounded once more.
 * Opus waives one image's base charge per eligible request, never the entire batch.
 * Relay accounts use exact stamina. Other V5 accounts use the subscription allowance flag.
 * Unknown accounts never display a free price. Final billing remains server-controlled.
 */
export function estimateCost(s: GenerationSettings, account: AccountInfo | null, uncachedVibes = 0): CostEstimate {
  s = effectiveEffortSettings(effectiveInpaintingSettings(focusedRequestSettings(s)));
  const v5 = isV5Model(s.model);
  const medium = isMediumModel(s.model);
  const relayStaminaImages = account?.relayStaminaImages;
  const allowance = !v5 || (relayStaminaImages !== undefined
    ? relayStaminaImages >= (medium ? 0.5 : 1)
    : account?.usage?.isNegative === false);
  const billed = imageToolBillingSize(s);
  const requestArea = billed.width * billed.height;
  const source = s.imageSource;
  const region = source?.mode === "infill" && source.focused ? source.focusedRegion : undefined;
  const quotedSize = region ? focusedQuoteSize(region.width, region.height) : billed;
  const quoteArea = quotedSize.width * quotedSize.height;
  // The batch is limited by the request canvas; the price follows the limited batch.
  const samples = Math.min(s.nSamples, maxSamples(s.width, s.height));
  const eligibleForFreeImage = isOpusAccount(account) && allowance && s.steps <= 28;
  const { sm, sm_dyn } = resolveSmea(s);
  const smeaMultiplier = !source && sm ? (sm_dyn ? 1.4 : 1.2) : 1;
  const strength = source?.mode === "infill"
    ? (isV3Model(s.model) ? 1 : source.inpaintStrength) : source?.strength ?? 1;
  const priceForArea = (area: number) => {
    const free = eligibleForFreeImage && area <= 1048576;
    const rawBase = 2.951823174884865e-6 * area + 5.753298233447344e-7 * area * (medium ? 23 : s.steps);
    const modelBase = medium ? rawBase / 1.75 : Math.ceil(rawBase);
    const perImage = Math.max(2, Math.ceil(modelBase * smeaMultiplier * (v5 ? 1.5 : 1) * strength));
    return { free, perImage, base: perImage * Math.max(0, samples - (free ? 1 : 0)) };
  };
  const request = priceForArea(requestArea);
  const quote = quoteArea === requestArea ? request : priceForArea(quoteArea);
  const director = activePreciseReferences(s).length;
  const useVibes = isV4Model(s.model) && !director && source?.mode !== "infill";
  const references = (director * 5 + (useVibes ? Math.max(0, activeVibes(s).length - 4) * 2 : 0)) * samples;
  const encoding = useVibes ? uncachedVibes * 2 : 0;
  return {
    total: quote.base + references + encoding,
    requestTotal: request.base + references + encoding,
    base: quote.base, references, encoding, usesAllowance: quote.free && v5, accountKnown: !!account,
    valid: request.perImage <= 140,
  };
}

export type GenerationPreferences = { streamPreview: boolean; confirmPaid: boolean; tagAutocomplete: boolean; autoDownload: boolean };
export const DEFAULT_PREFERENCES: GenerationPreferences = { streamPreview: true, confirmPaid: true, tagAutocomplete: true, autoDownload: false };
export function loadGenerationPreferences(): GenerationPreferences {
  try {
    const value = JSON.parse(localStorage.getItem("nya-generation-preferences") || "{}");
    return {
      autoDownload: value.autoDownload === true,
      streamPreview: typeof value.streamPreview === "boolean" ? value.streamPreview : true,
      confirmPaid: typeof value.confirmPaid === "boolean" ? value.confirmPaid : true,
      tagAutocomplete: typeof value.tagAutocomplete === "boolean" ? value.tagAutocomplete : true,
    };
  } catch { return { ...DEFAULT_PREFERENCES }; }
}
export function saveGenerationPreferences(p: GenerationPreferences) {
  try { localStorage.setItem("nya-generation-preferences", JSON.stringify(p)); } catch { /* Preferences must not interrupt generation. */ }
}
