import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SETTINGS, type GenerationSettings, type ImageSource, type ReferenceImage } from "../lib/nai/types";
import { Model } from "../lib/nai/protocol";
import { V5_CURATED, V5_FULL, V5_FULL_MEDIUM } from "../lib/nai/models";
import { augmentCost, estimateCost, isOpusAccount, uncachedVibeCount, upscaleCost, type AccountInfo } from "../lib/nai/cost";
import { enhanceFactors, imageToolBillingSize, imageToolOutputSize, imageToolSettings, maxEnhanceBillingSize } from "../lib/nai/image-tools";
import { buildPayload } from "../lib/nai/payload";

// Pricing rules read from the novelai.net/image frontend on 2026-12-11.
const opus: AccountInfo = { tier: 3, active: true, anlas: 1000, usage: { percent: 50, isNegative: false } };
const settings = (patch: Partial<GenerationSettings> = {}): GenerationSettings => ({ ...DEFAULT_SETTINGS, model: V5_FULL, steps: 28, ...patch });
const tool = (width: number, height: number, model: GenerationSettings["model"] = V5_FULL) =>
  ({ dataUrl: "data:image/png;base64,c291cmNl", settings: settings({ model, width, height }) });
const ref: ReferenceImage = { base64: "reference", preview: "", strength: 0.6, informationExtracted: 1 };

test("Max enhancement bills the website's 2× / 3 MP canvas instead of always pricing 3 MP", () => {
  for (const [source, billed] of [
    [[832, 1216], [1440, 2144]], [[1024, 1024], [1760, 1760]], [[512, 768], [1024, 1536]], [[512, 512], [1024, 1024]],
    [[640, 640], [1280, 1280]], [[1088, 1920], [1312, 2336]], [[1024, 1536], [1440, 2176]],
  ] as const) {
    assert.deepEqual(maxEnhanceBillingSize(source[0], source[1]), { width: billed[0], height: billed[1] }, String(source));
    const max = imageToolSettings(tool(source[0], source[1]), "enhance", { factor: "max", strength: 0.5 });
    assert.deepEqual([max.width, max.height], source);
    assert.deepEqual(imageToolBillingSize(max), { width: billed[0], height: billed[1] });
  }
  const price = (width: number, height: number, strength: number, account: AccountInfo | null = null) =>
    estimateCost(imageToolSettings(tool(width, height), "enhance", { factor: "max", strength }), account).total;
  // V5 Full, 28 steps, no free image. These were 45, 63, 63 and 45 under the always-3 MP canvas.
  assert.equal(price(512, 768, 0.5), 23);
  assert.equal(price(512, 768, 0.7), 32);
  assert.equal(price(832, 1216, 0.7), 62);
  assert.equal(price(512, 512, 0.5), 15);
  // A 512 × 512 source bills exactly 1 MP, so Opus gets its free image.
  assert.equal(price(512, 512, 0.5, opus), 0);
  assert.equal(price(512, 768, 0.5, opus), 23);
  // Only V5 image-to-image Max requests use the expanded canvas.
  const plain = settings({ width: 512, height: 512, imageSource: { dataUrl: "x", width: 512, height: 512, mode: "img2img", strength: 0.5, noise: 0, inpaintStrength: 1 } });
  assert.deepEqual(imageToolBillingSize(plain), { width: 512, height: 512 });
});

test("Max results are recorded at the website's output estimate, so later tool quotes use a realistic size", () => {
  const output = (width: number, height: number) =>
    imageToolOutputSize(imageToolSettings(tool(width, height), "enhance", { factor: "max", strength: 0.5 }));
  // min(2, sqrt(3 MP / area)) with floored edges; previously small sources were recorded far beyond 2×.
  assert.deepEqual(output(832, 1216), { width: 1467, height: 2144 });
  assert.deepEqual(output(1024, 1024), { width: 1773, height: 1773 });
  assert.deepEqual(output(512, 512), { width: 1024, height: 1024 });
  const small = output(640, 640);
  assert.deepEqual(small, { width: 1280, height: 1280 }); // Was 1774 × 1774, which disabled Upscale (> 3 MP).
  assert.equal(upscaleCost(small.width, small.height), 2);
  assert.equal(augmentCost(small.width, small.height, false, null), 32);
});

test("ordinary enhancement prices the website's floor-then-nearest-64 canvas with one image", () => {
  const nearest64 = (value: number) => {
    const lower = Math.floor(value / 64) * 64, upper = Math.ceil(value / 64) * 64;
    const result = value - lower < upper - value ? lower : upper;
    return result <= 0 ? 64 : result;
  };
  let checked = 0;
  for (let width = 64; width <= 2048; width += 64) for (let height = 64; height <= 2048; height += 128) {
    if (width * height > 3145728) continue;
    const source = tool(width, height);
    for (const factor of enhanceFactors(source, V5_FULL)) {
      if (factor === "max") continue;
      const s = imageToolSettings(source, "enhance", { factor, strength: 0.4, settings: settings({ model: Model.V4_5, steps: 23, nSamples: 3 }) });
      assert.deepEqual(imageToolBillingSize(s), { width: nearest64(Math.floor(width * factor)), height: nearest64(Math.floor(height * factor)) }, `${width}x${height}@${factor}`);
      assert.equal(s.nSamples, 1);
      checked++;
    }
  }
  assert.ok(checked > 500);
  // 832 × 1216 at 1.5× rounds both ties up to 1280 × 1856; V4.5 at 23 steps and strength 0.4.
  const enhanced = imageToolSettings(tool(832, 1216), "enhance", { factor: 1.5, strength: 0.4, settings: settings({ model: Model.V4_5, steps: 23 }) });
  assert.deepEqual([enhanced.width, enhanced.height], [1280, 1856]);
  assert.deepEqual(imageToolBillingSize(enhanced), { width: 1280, height: 1856 });
  assert.deepEqual(enhanceFactors(tool(1000, 1000), Model.V4_5), []);
  assert.deepEqual(enhanceFactors(tool(1000, 1000), V5_FULL), ["max"]);
  const unaligned = buildPayload(imageToolSettings(tool(1000, 1000), "enhance", { factor: "max" }), 1).parameters;
  // Max sends the source rounded to multiples of 64 but is priced from the source size itself.
  assert.deepEqual([unaligned.width, unaligned.height, unaligned.upscaled_enhance], [1024, 1024, true]);
  assert.deepEqual(imageToolBillingSize(imageToolSettings(tool(1000, 1000), "enhance", { factor: "max", settings: settings({ model: V5_FULL }) })), maxEnhanceBillingSize(1000, 1000));
  assert.equal(estimateCost(enhanced, null).total, 16);
});

test("every Opus tier and above gets the free image; subscription activity follows the website", () => {
  const now = Math.floor(Date.now() / 1000);
  const s = settings({ model: Model.V4_5 });
  for (const tier of [3, 4]) {
    assert.equal(estimateCost(s, { ...opus, tier }).total, 0, `tier ${tier}`);
    assert.equal(augmentCost(512, 512, false, { ...opus, tier }), 0, `tier ${tier}`);
  }
  assert.equal(estimateCost(s, { ...opus, tier: 2 }).total, 20);
  assert.equal(augmentCost(512, 512, false, { ...opus, tier: 2 }), 20);
  // accountType 1–4 is active even after the paid period; otherwise the expiry decides, then the relay's active flag.
  const expired = { ...opus, active: false, expiresAt: now - 60 };
  assert.equal(isOpusAccount(expired), false);
  assert.equal(isOpusAccount({ ...expired, accountType: 2 }), true);
  assert.equal(isOpusAccount({ ...expired, expiresAt: now + 60 }), true);
  assert.equal(isOpusAccount({ ...opus, active: true }), true);
  assert.equal(isOpusAccount({ ...opus, active: false }), false);
  assert.equal(isOpusAccount(null), false);
});

test("the batch price follows the website's per-area image limit", () => {
  // V5 Full 832 × 1216 at 28 steps is 30 points per image; at most 4 images fit this area.
  const v5 = settings({ nSamples: 8 });
  assert.equal(estimateCost(v5, null).total, 120);
  assert.equal(estimateCost(v5, opus).total, 90);
  assert.equal(estimateCost({ ...v5, directorReference: [ref] }, null).references, 20);
  assert.equal(estimateCost(settings({ width: 640, height: 640, nSamples: 8 }), null).total, estimateCost(settings({ width: 640, height: 640, nSamples: 6 }), null).total);
  assert.equal(estimateCost(settings({ width: 512, height: 512, nSamples: 8 }), null).base, 8 * estimateCost(settings({ width: 512, height: 512 }), null).base);
  for (const model of [...Object.values(Model), V5_FULL, V5_FULL_MEDIUM, V5_CURATED] as const) {
    for (const [width, height, limit] of [[512, 704, 8], [576, 640, 6], [640, 640, 6], [640, 704, 4], [1536, 2048, 4]]) {
      const batch = settings({ model, width, height, nSamples: limit });
      assert.equal(buildPayload(batch, 1).parameters.n_samples, limit);
      assert.throws(() => buildPayload({ ...batch, nSamples: limit + 1 }, 1), new RegExp("at most " + limit));
      assert.equal(estimateCost({ ...batch, nSamples: limit + 1 }, null).total, estimateCost(batch, null).total);
    }
  }
});

test("director tools fit the source into 1–3 MP with floored edges, matching the clamped area price", () => {
  const legacy = (width: number, height: number, backgroundRemoval: boolean, free: boolean) => {
    const area = Math.max(1048576, Math.min(3145728, width * height));
    const base = Math.max(2, Math.ceil(2.951823174884865e-6 * area + 5.753298233447344e-7 * area * 28));
    return backgroundRemoval ? base * 3 + 5 : free && area <= 1048576 ? 0 : base;
  };
  for (let width = 64; width <= 4096; width += 61) for (let height = 64; height <= 4096; height += 67) {
    for (const backgroundRemoval of [false, true]) {
      assert.equal(augmentCost(width, height, backgroundRemoval, null), legacy(width, height, backgroundRemoval, false));
      assert.equal(augmentCost(width, height, backgroundRemoval, opus), legacy(width, height, backgroundRemoval, true));
    }
  }
  assert.equal(augmentCost(1000, 1000, false, opus), 0); // Floors to 1024 × 1024, which is still free.
  assert.equal(augmentCost(2048, 2048, false, opus), 60);
  assert.equal(augmentCost(512, 512, true, opus), 65); // Background removal is never free.
  assert.equal(augmentCost(0, 0, false, null), 20);
});

test("dedicated upscale uses the four website price tiers up to 3 MP", () => {
  for (const [area, price] of [[1, 1], [1048576, 1], [1048577, 2], [1747627, 2], [1747628, 3], [2446678, 3], [2446679, 4], [3145728, 4]] as const)
    assert.equal(upscaleCost(area, 1), price, String(area));
  assert.equal(upscaleCost(3145729, 1), null);
  assert.equal(upscaleCost(0, 1024), null);
});

test("inpainting prices the requested model, its strength and the canvas actually sent", () => {
  const infill: ImageSource = { dataUrl: "x", mask: "m", width: 832, height: 1216, mode: "infill", strength: 0.7, noise: 0, inpaintStrength: 1 };
  const exhausted: AccountInfo = { ...opus, usage: { percent: 0, isNegative: true }, relayStaminaImages: 0 };
  // V5 Full inpainting keeps the V5 multiplier and allowance; Medium inpainting keeps its reduced formula.
  assert.equal(estimateCost(settings({ imageSource: infill }), null).total, 30);
  assert.equal(estimateCost(settings({ imageSource: infill }), opus).total, 0);
  assert.equal(estimateCost(settings({ imageSource: infill }), exhausted).total, 30);
  assert.equal(estimateCost(settings({ model: V5_FULL_MEDIUM, imageSource: infill }), null).total, 15);
  // V5 Curated inpainting runs on V4.5 Curated inpainting: no ×1.5 and no allowance check.
  assert.equal(estimateCost(settings({ model: V5_CURATED, imageSource: infill }), null).total, 20);
  assert.equal(estimateCost(settings({ model: V5_CURATED, imageSource: infill }), exhausted).total, 0);
  assert.equal(estimateCost(settings({ model: V5_CURATED, imageSource: { ...infill, inpaintStrength: 0.5 } }), null).total, 10);
  // Focused inpainting bills the detail canvas it submits, not the source image.
  const focused = settings({ model: Model.V4_5, width: 1024, height: 1024, imageSource: { ...infill, focused: true } });
  const payload = buildPayload(focused, 1).parameters;
  assert.deepEqual(imageToolBillingSize(focused), { width: payload.width, height: payload.height });
  assert.equal(estimateCost(focused, null).total, 20);
});

test("Vibe charges need V4/V4.5, no inpainting and no submitted precise reference", () => {
  const vibes = Array.from({ length: 6 }, (_, i) => ({ ...ref, base64: `vibe-${i}` }));
  const v45 = settings({ model: Model.V4_5, nSamples: 2, vibe: vibes });
  assert.deepEqual([estimateCost(v45, null, 6).references, estimateCost(v45, null, 6).encoding], [8, 12]);
  // A costume reference is not submitted to V4.5, so it neither costs 5 points nor disables the Vibes.
  const costume = { ...ref, referenceType: "costume" as const };
  assert.deepEqual([estimateCost({ ...v45, directorReference: [costume] }, null, 6).references, estimateCost({ ...v45, directorReference: [costume] }, null, 6).encoding], [8, 12]);
  assert.deepEqual([estimateCost({ ...v45, directorReference: [ref] }, null, 6).references, estimateCost({ ...v45, directorReference: [ref] }, null, 6).encoding], [10, 0]);
  // V3 Vibes are raw images: no encoding and no surcharge.
  assert.equal(estimateCost({ ...v45, model: Model.V3 }, null, 6).total, estimateCost({ ...v45, model: Model.V3, vibe: [] }, null).total);
});

test("quotes without a client only charge encodings for Vibes lacking one for the selected model", () => {
  const encoded = { ...ref, encodings: [{ model: Model.V4_5, informationExtracted: 1, data: "encoded" }] };
  const s = settings({ model: Model.V4_5, vibe: [encoded, ref] });
  assert.equal(uncachedVibeCount(s, null), 1);
  assert.equal(uncachedVibeCount({ ...s, model: Model.V4 }, null), 2);
  assert.equal(uncachedVibeCount(s, { uncachedVibes: () => 0 }), 0);
});
