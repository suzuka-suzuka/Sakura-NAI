import test from "node:test";
import assert from "node:assert/strict";
import { encode } from "@msgpack/msgpack";
import JSZip from "jszip";
import { gzipSync, zlibSync } from "fflate";
import { buildPayload } from "../lib/nai/payload";
import { v5Prompt } from "../lib/nai/v5";
import { DEFAULT_SETTINGS, type GenerationSettings } from "../lib/nai/types";
import { V5_FULL, V5_CURATED, V5_FULL_MEDIUM } from "../lib/nai/models";
import { Model, Sampler, Image, EventType } from "../lib/nai/protocol";
import { decodeStream, decodeImages, NaiTransport } from "../lib/nai/transport";
import { extractImageMetadata, prepareDirectorReference } from "../lib/nai/media";
import { recipeFromNovelAIMetadata } from "../lib/nai/import-recipe";
import { NaiClient } from "../lib/nai/client";
import { applyStylePreset, createStylePreset, validateStoredPresets, validateStoredReferences } from "../lib/style-presets";
import { estimateCost, type AccountInfo } from "../lib/nai/cost";

const settings = (patch: Partial<GenerationSettings> = {}): GenerationSettings => ({ ...DEFAULT_SETTINGS, model: V5_FULL, prompt: "1girl", ...patch });
const char = (uc = "") => ({ prompt: 'girl holding "Hello"', uc, enabled: true, center: { x: 0.123, y: 0.789 } });
const png = new Uint8Array([137,80,78,71,13,10,26,10]);
const conn = { host: "https://example.invalid", token: "test-token", maxRetries: 0, baseDelay: 0 };
const concat = (...parts: Uint8Array[]) => {
  const result = new Uint8Array(parts.reduce((n,p) => n + p.length, 0));
  let i = 0; for (const p of parts) { result.set(p,i); i += p.length; } return result;
};
const u32 = (v: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0,v); return b; };
const utf = (s: string) => new TextEncoder().encode(s);
const frame = (event: unknown) => { const bytes = encode(event); return concat(u32(bytes.length), bytes); };
const final = (index = 0) => ({ event_type: "final", samp_ix: index, step_ix: 28, image: png });
const collect = async <T>(items: AsyncIterable<T>) => { const result: T[] = []; for await (const i of items) result.push(i); return result; };
const streamed = (bytes: Uint8Array, type = "application/x-msgpack", chunk = 3) => new Response(new ReadableStream({
  start(c) { for (let i = 0; i < bytes.length; i += chunk) c.enqueue(bytes.slice(i,i + chunk)); c.close(); },
}), { headers: { "content-type": type } });

test("V5 full/curated: complete captions, empty UCs, free coordinates, capability stripping", () => {
  for (const model of [V5_FULL, V5_CURATED] as const) {
    const payload = buildPayload(settings({ model, characters: [char()], autoSmea: true, dynamicThresholding: true, sampler: Sampler.DDIM, transparentBackground: true }), 123);
    const p = payload.parameters;
    assert.equal(p.params_version, 4); assert.equal(p.seed, 123); assert.equal(p.sampler, Sampler.EULER_ANC);
    assert.equal(p.noise_schedule, "karras"); assert.equal(p.dynamic_thresholding, false);
    assert.equal(p.straight_alpha, true); assert.equal(p.tag_hint_transparent_background, true);
    assert.equal(p.sm, undefined); assert.equal(p.reference_image_multiple, undefined);
    assert.match(payload.input, /teXt: Hello$/);
    const negative = p.v4_negative_prompt as { caption: { char_captions: { char_caption: string; centers: { x: number; y: number }[] }[] } };
    assert.deepEqual(negative.caption.char_captions, [{ char_caption: "", centers: [{ x: 0.123, y: 0.789 }] }]);
  }
});
test("V5 auto text respects manual text and disabled auto text, preserves repeated prompt tags", () => {
  assert.equal(v5Prompt(settings({ prompt: "Text: hello", qualityPreset: "standard" })), "very aesthetic, masterpiece, no text, Text: hello");
  assert.equal(v5Prompt(settings({ prompt: "cat, cat", qualityToggle: false })), "cat, cat");
  assert.equal(v5Prompt(settings({ prompt: 'sign "Hi"', autoText: false, qualityToggle: false })), 'sign "Hi"');
  assert.equal(v5Prompt(settings({ prompt: "cat, Text: Hello", characters: [char()], qualityPreset: "standard" })), "cat,, very aesthetic, masterpiece, no text Text: Hello");
  // Manual text: in an enabled character prompt also suppresses auto text.
  assert.equal(
    v5Prompt(settings({ prompt: 'girl, "Hi"', characters: [{ prompt: "boy, text: Yo", uc: "", enabled: true, center: { x: 0.5, y: 0.5 } }], qualityToggle: false })),
    'girl, "Hi"',
  );
  // Weight closing `text::` is not treated as a text: block.
  assert.equal(
    v5Prompt(settings({ prompt: '0::text::, sign "Hi"', qualityToggle: false })),
    '0::text::, sign "Hi", teXt: Hi',
  );
});
test("V5 auto text aligns with official quote parsing, coordinate ordering, CJK reversal, pipe mixing and tag order", () => {
  // Five quote styles, multiline quotes, apostrophes, and unclosed quotes.
  assert.equal(
    v5Prompt(settings({ prompt: `it's a 'sign' and the dog's bone, 'don't stop', “Curly”, ‘Single’, 「Corner」`, qualityToggle: false })),
    `it's a 'sign' and the dog's bone, 'don't stop', “Curly”, ‘Single’, 「Corner」, teXt: sign\n\ndon't stop\n\nCurly\n\nSingle\n\nCorner`,
  );
  assert.equal(
    v5Prompt(settings({ prompt: 'unclosed "quote and "Line 1\nLine 2"', qualityToggle: false })),
    'unclosed "quote and "Line 1\nLine 2", teXt: quote and',
  );
  assert.equal(
    v5Prompt(settings({ prompt: 'sign "Line 1\nLine 2"', qualityToggle: false })),
    'sign "Line 1\nLine 2", teXt: Line 1\nLine 2',
  );
  // CJK-dominant (>30%) reverses quotes within each group (main prompt and each character separately).
  assert.equal(
    v5Prompt(settings({
      prompt: '看板「上」「下」',
      characters: [{ prompt: 'キャラ「左」「右」', uc: "", enabled: true, center: { x: 0.5, y: 0.5 } }],
      qualityToggle: false,
    })),
    '看板「上」「下」, teXt: 下\n\n上\n\n右\n\n左',
  );
  // Custom positions sort characters into visual rows (top-to-bottom, left-to-right).
  const positioned = [
    { prompt: 'girl "bottom"', uc: "", enabled: true, center: { x: 0.2, y: 0.8 } },
    { prompt: 'girl "top-right"', uc: "", enabled: true, center: { x: 0.8, y: 0.25 } },
    { prompt: 'girl "top-left"', uc: "", enabled: true, center: { x: 0.2, y: 0.2 } },
  ];
  assert.equal(
    v5Prompt(settings({ prompt: "3girls", characters: positioned, useCoords: true, qualityToggle: false })),
    "3girls, teXt: top-left\n\ntop-right\n\nbottom",
  );
  assert.equal(
    v5Prompt(settings({ prompt: "3girls", characters: positioned, useCoords: false, qualityToggle: false })),
    "3girls, teXt: bottom\n\ntop-right\n\ntop-left",
  );
  // Prompt mixing `|` keeps teXt: and quality tags in segment 1; `||...||` randomizers stay intact.
  assert.equal(
    v5Prompt(settings({ prompt: '1girl, ||"A"|"B"|||bg "Ignored"', qualityPreset: "standard" })),
    '1girl, ||"A"|"B"||,, very aesthetic, masterpiece, no text teXt: A\n\nB|bg "Ignored"',
  );
  // Empty main prompt with character quote avoids leading comma and keeps `teXt:` separated from quality tags.
  assert.equal(
    v5Prompt(settings({ prompt: "", characters: [char()], qualityToggle: false })),
    "teXt: Hello",
  );
  assert.equal(
    v5Prompt(settings({ prompt: "", characters: [char()], qualityPreset: "standard" })),
    "very aesthetic, masterpiece, no text, teXt: Hello",
  );
  // Transparent background comes before quality tags, and both precede manual Text: / auto teXt: without deduplication.
  assert.equal(
    v5Prompt(settings({ prompt: "1girl, sign, Text: Hello, world", transparentBackground: true, qualityPreset: "standard" })),
    "1girl, sign,, transparent background, very aesthetic, masterpiece, no text Text: Hello, world",
  );
  assert.equal(
    v5Prompt(settings({ prompt: '1girl, "Hello"', transparentBackground: true, qualityPreset: "standard" })),
    '1girl, "Hello",, transparent background, very aesthetic, masterpiece, no text teXt: Hello',
  );
  // Furry mode skips lowercase `fur dataset` and `background dataset`, matching official checks.
  assert.equal(
    v5Prompt(settings({ prompt: "background dataset, forest", promptMode: "furry", qualityToggle: false })),
    "background dataset, forest",
  );
  assert.equal(
    v5Prompt(settings({ prompt: "Fur dataset, wolf", promptMode: "furry", qualityToggle: false })),
    "fur dataset, Fur dataset, wolf",
  );
});
test("V5 validates pixel cap, batch limit, character count and coordinates before network I/O", () => {
  assert.throws(() => buildPayload(settings({ width: 2048, height: 2048 }), 1), /generation dimensions/);
  assert.throws(() => buildPayload(settings({ nSamples: 5 }), 1), /at most 4/);
  assert.doesNotThrow(() => buildPayload(settings({ width: 512, height: 512, nSamples: 8 }), 1));
  assert.doesNotThrow(() => buildPayload(settings({ characters: Array.from({ length: 22 }, () => char()) }), 1));
  assert.throws(() => buildPayload(settings({ characters: Array.from({ length: 23 }, () => char()) }), 1), /22/);
  assert.throws(() => buildPayload(settings({ characters: [{ ...char(), center: { x: NaN, y: 0.5 } }] }), 1), /coordinates/);
});
test("legacy builders preserve generation settings, V4+ captions and V3 SMEA", () => {
  for (const model of Object.values(Model)) {
    const p = buildPayload(settings({ model, autoSmea: false, smea: true, scale: 6.2, negativePrompt: "bad shoes" }), 32).parameters;
    assert.equal(p.scale, 6.2); assert.equal(p.seed, 32); assert.match(String(p.negative_prompt), /bad shoes/);
    assert.equal(p.sm, model === Model.V3 || model === Model.FURRY);
    assert.equal(Boolean(p.v4_prompt), model !== Model.V3 && model !== Model.FURRY);
  }
});
test("V3 SMEA selection sends and prices the same effective mode", () => {
  const account: AccountInfo = { tier: 1, active: true, anlas: 100, usage: null };
  const dimensions = { width: 832, height: 1216, steps: 23 };
  for (const model of [Model.V3, Model.FURRY]) {
    for (const [smea, smeaDyn, price] of [[false, false, 17], [true, false, 21], [true, true, 24]] as const) {
      const s = settings({ model, sampler: Sampler.EULER_ANC, ...dimensions, nSamples: 2, autoSmea: false, smea, smeaDyn });
      const p = buildPayload(s, 1).parameters;
      assert.deepEqual([p.sm, p.sm_dyn], [smea, smeaDyn]);
      assert.equal(estimateCost(s, account).total, price * 2);
      assert.equal(estimateCost(s, { ...account, tier: 3 }).total, price);
    }
  }

  const v3 = settings({ model: Model.V3, ...dimensions, autoSmea: false, smea: true, smeaDyn: true });
  for (const s of [
    { ...v3, model: Model.V4 },
    { ...v3, sampler: Sampler.DDIM },
    ...(["img2img", "infill"] as const).map(mode => ({ ...v3, imageSource: {
      mode, dataUrl: "image", mask: "mask", width: 832, height: 1216, strength: 1, inpaintStrength: 1, noise: 0,
    } })),
  ]) {
    const p = buildPayload(s, 1).parameters;
    assert.deepEqual([p.sm, p.sm_dyn], [!!s.imageSource, !!s.imageSource]);
    assert.equal(estimateCost(s, account).total, 17);
  }
  assert.equal(buildPayload({ ...v3, model: V5_FULL }, 1).parameters.sm_dyn, undefined);
});

test("V3 auto SMEA follows the area threshold, keeps DYN at large sizes and charges only for text-to-image", () => {
  for (const model of [Model.V3, Model.FURRY]) {
    const large = settings({ model, width: 1472, height: 1536, smeaDyn: true });
    const atThreshold = { ...large, width: 1472, height: 1472 };
    const low = buildPayload(atThreshold, 1).parameters;
    const high = buildPayload(large, 1).parameters;
    assert.deepEqual([low.sm, low.sm_dyn], [false, false]);
    assert.deepEqual([high.sm, high.sm_dyn], [true, true]);
    assert.equal(estimateCost(large, null).base, Math.ceil(estimateCost({ ...large, autoSmea: false }, null).base * 1.4));
    for (const mode of ["img2img", "infill"] as const) {
      const s = { ...large, imageSource: { mode, dataUrl: "image", mask: "mask", width: large.width, height: large.height,
        strength: 1, noise: 0, inpaintStrength: 0.25 } };
      const p = buildPayload(s, 1).parameters;
      assert.deepEqual([p.sm, p.sm_dyn], [true, true]);
      assert.equal(p.inpaintImg2ImgStrength, undefined);
      assert.equal(p.img2img, undefined);
      assert.equal(estimateCost(s, null).total, estimateCost({ ...large, autoSmea: false }, null).total);
    }
  }
});

test("V3 image recipes and settings presets preserve DYN and read older SMEA presets", () => {
  const fromMetadata = (flags: Record<string, boolean>) => recipeFromNovelAIMetadata([{
    keyword: "Comment", text: JSON.stringify({ prompt: "cat", model: Model.V3, ...flags }),
  }], { width: 832, height: 1216 }).settings;
  const dyn = fromMetadata({ sm: true, sm_dyn: true });
  assert.equal(buildPayload(dyn, 1).parameters.sm_dyn, true);
  const regular = fromMetadata({ sm: true });
  assert.deepEqual([regular.autoSmea, regular.smea, regular.smeaDyn], [false, true, false]);

  const preset = createStylePreset("DYN", "settings", dyn);
  const [restored] = validateStoredPresets([preset]);
  assert.equal(buildPayload(applyStylePreset(DEFAULT_SETTINGS, restored), 1).parameters.sm_dyn, true);
  assert.equal(preset.kind, "settings");
  const { smeaDyn: _smeaDyn, smea: _smea, ...oldSettings } = preset.settings;
  oldSettings.autoSmea = true;
  const [legacy] = validateStoredPresets([{ ...preset, settings: oldSettings }]);
  const oldPayload = buildPayload(applyStylePreset(DEFAULT_SETTINGS, legacy), 1).parameters;
  assert.deepEqual([oldPayload.sm, oldPayload.sm_dyn], [true, false]);
});

test("MessagePack streams survive split headers/bodies, multiple samples and duplicate finals", async () => {
  const bytes = concat(frame({ ...final(), event_type: "intermediate" }), frame(final(1)), frame(final(1)), frame(final(0)));
  const events = await collect(decodeStream(streamed(bytes), 2));
  assert.deepEqual(events.map(e => e.event_type), ["intermediate", "final", "final"]);
  assert.equal(events[0].image.toDataURL(), new Image(png).toDataURL());
});
test("preview throttling displays each sample and always delivers its final image", async t => {
  const events = [0, 1, 0, 1].map((sample, step) => ({ ...final(sample), event_type: "intermediate", step_ix: step }));
  const bytes = concat(...[...events, final(0), final(1)].map(frame));
  t.mock.method(globalThis, "fetch", async () => streamed(bytes));
  const handle = await new NaiClient(conn).generate(settings({ nSamples: 2 }), true, Infinity);
  const received = await collect(handle.events);
  assert.deepEqual(received.map(e => [e.event_type, e.samp_ix, e.step_ix]), [
    ["intermediate", 0, 0], ["intermediate", 1, 1], ["final", 0, 28], ["final", 1, 28],
  ]);
});

test("SSE handles CRLF boundaries, trailing record and base64", async () => {
  const value = JSON.stringify({ ...final(), image: btoa(String.fromCharCode(...png)) });
  const events = await collect(decodeStream(streamed(utf(`: keepalive\r\n\r\nevent: final\r\ndata: ${value}`), "text/event-stream", 1), 1));
  assert.equal(events.length, 1); assert.equal(events[0].event_type, EventType.FINAL);
});
test("stream failures reject instead of reporting partial results as success", async () => {
  await assert.rejects(collect(decodeStream(streamed(frame(final(0))), 2)), /before all final/);
  await assert.rejects(collect(decodeStream(streamed(frame(final()).slice(0,-2)), 1)), /Truncated/);
  await assert.rejects(collect(decodeStream(streamed(frame({ event_type: "error", message: "quota" })), 1)), /quota/);
  await assert.rejects(collect(decodeStream(streamed(frame(final(5))), 1)), /invalid image index/);
  await assert.rejects(collect(decodeStream(streamed(utf("event: error\ndata: quota\n\n"), "text/event-stream"), 1)), /quota/);
});
test("ZIP and JSON image responses are decoded in sample order; empty archives fail", async () => {
  const zip = new JSZip(); zip.file("image_10.png", png); zip.file("image_2.png", png); zip.file("meta.txt", "hi");
  assert.equal((await decodeImages(new Response(new Uint8Array(await zip.generateAsync({ type: "uint8array" }))))).length, 2);
  assert.equal((await decodeImages(Response.json({ images: [{ index: 0, image: btoa(String.fromCharCode(...png)) }] }))).length, 1);
  await assert.rejects(decodeImages(new Response(new Uint8Array(await new JSZip().generateAsync({ type: "uint8array" })))), /No images/);
});
test("request transport uses configured auth/host and never replays ambiguous 500 failures", async (t) => {
  const calls: [string, RequestInit | undefined][] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => { calls.push([url, init]); return new Response("error test-token", { status: 500 }); });
  await assert.rejects(new NaiTransport({ ...conn, maxRetries: 3 }).request("/ai/generate-image", res => res.text(), {}), /\[redacted\]/);
  assert.equal(calls.length, 1); assert.equal(calls[0][0], "https://example.invalid/ai/generate-image");
  assert.equal((calls[0][1]?.headers as Record<string,string>).Authorization, "Bearer test-token");
});
test("client encodes V4 vibes once per model/image/extraction and sends cached encoding", async (t) => {
  const bodies: { path: string; body: Record<string, unknown> }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    bodies.push({ path: url, body: JSON.parse(String(init.body)) });
    return url.endsWith("encode-vibe") ? new Response(new Uint8Array([1,2,3])) : streamed(frame(final()));
  });
  const client = new NaiClient(conn);
  const s = settings({ model: Model.V4_5, vibe: [{ base64: "source", preview: "", strength: 0.6, informationExtracted: 0.7 }] });
  for (let i = 0; i < 2; i++) await collect((await client.generate(s)).events);
  assert.equal(bodies.filter(c => c.path.endsWith("encode-vibe")).length, 1);
  assert.deepEqual((bodies[1].body.parameters as Record<string,unknown>).reference_image_multiple, ["AQID"]);
});
test("Vibe quotes deduplicate raw originals by content and extraction, and encoding receives full originals", async t => {
  const source = "QUJD".repeat(128 * 1024);
  const ref = { base64: source, preview: "data:image/png;base64,dGh1bWI=", informationExtracted: 1, strength: 0.6 };
  const s = settings({ model: Model.V4_5, vibe: [ref, { ...ref, strength: 0.1 }, { ...ref, informationExtracted: 0.5 }] });
  const client = new NaiClient(conn);
  const extractions: number[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("encode-vibe")) {
      const body = JSON.parse(String(init.body));
      assert.equal(body.image, source);
      extractions.push(body.information_extracted);
      return new Response(new Uint8Array([1, 2, 3]));
    }
    return streamed(frame(final()));
  });
  assert.equal(client.uncachedVibes(s), 2);
  await collect((await client.generate(s)).events);
  assert.deepEqual(extractions, [1, 0.5]);
  assert.equal(client.uncachedVibes(structuredClone(s)), 0);
  assert.equal(client.uncachedVibes({ ...s, model: Model.V4_CUR }), 2);
});
test("Vibe normalization sends an explicit toggle only for supported active Vibes without changing strengths", async (t) => {
  const bodies: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("encode-vibe")) return new Response(new Uint8Array([1, 2, 3]));
    bodies.push(JSON.parse(String(init.body)).parameters);
    return JSON.parse(String(init.body)).model === Model.V3
      ? Response.json({ images: [{ image: btoa(String.fromCharCode(...png)) }] }) : streamed(frame(final()));
  });
  for (const model of [Model.V4, Model.V4_CUR, Model.V4_5, Model.V4_5_CUR, Model.V3, V5_FULL] as const) {
    for (const enabled of [true, false]) {
      const s = settings({ model, normalizeReferenceStrength: enabled, vibe: [0.8, 0.7].map(strength => ({ base64: "source", preview: "", strength, informationExtracted: 0.7 })) });
      await collect((await new NaiClient(conn).generate(s)).events);
      const p = bodies.at(-1)!;
      assert.equal(p.normalize_reference_strength_multiple, model === Model.V3 || model === V5_FULL ? undefined : enabled);
      if (model !== V5_FULL) assert.deepEqual(p.reference_strength_multiple, [0.8, 0.7]);
      assert.deepEqual(s.vibe.map(ref => ref.strength), [0.8, 0.7]);
    }
  }
  await collect((await new NaiClient(conn).generate(settings({ model: Model.V4_5, normalizeReferenceStrength: true }))).events);
  assert.equal(bodies.at(-1)!.normalize_reference_strength_multiple, undefined);
});

test("precise reference modes survive storage and reach the request in image order, defaulting to character and style", async (t) => {
  const globals = globalThis as unknown as Record<string, unknown>;
  const previous = { document: globals.document, createImageBitmap: globals.createImageBitmap };
  globals.document = { createElement: () => ({ width: 0, height: 0, getContext: () => ({ drawImage() {}, fillRect() {} }), toDataURL: () => new Image(png).toDataURL() }) };
  globals.createImageBitmap = async () => ({ width: 832, height: 1216, close() {} });
  t.after(() => { for (const [k,v] of Object.entries(previous)) { if (v === undefined) delete globals[k]; else globals[k] = v; } });
  const references = validateStoredReferences(["character", "style", "character&style", undefined].map((referenceType, i) => ({
    base64: btoa(String.fromCharCode(...png)), preview: "", referenceType, strength: (i + 1) / 4, informationExtracted: 0.3, fidelity: [0, 0.25, 1, undefined][i],
  })));
  assert.deepEqual(references.map(r => r.referenceType), ["character", "style", "character&style", undefined]);
  assert.throws(() => validateStoredReferences([{ ...references[0], referenceType: "invalid" }]));
  const bodies: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)).parameters);
    return streamed(frame(final()));
  });
  for (const model of [Model.V4_5, Model.V4_5_CUR]) {
    await collect((await new NaiClient(conn).generate(settings({ model, directorReference: references }))).events);
  }
  for (const p of bodies) {
    assert.deepEqual(p.director_reference_descriptions, ["character", "style", "character&style", "character&style"].map(base_caption => ({ caption: { base_caption, char_captions: [] }, legacy_uc: false })));
    assert.equal((p.director_reference_images as string[]).length, 4);
    assert.deepEqual(p.director_reference_strength_values, [0.25, 0.5, 0.75, 1]);
    assert.deepEqual(p.director_reference_secondary_strength_values, [1, 0.75, 0, 0]);
    assert.deepEqual(p.director_reference_information_extracted, [1, 1, 1, 1]);
    assert.equal(p.reference_image_multiple, undefined);
  }

  const outfit = { ...references[0], referenceType: "costume", strength: 5 };
  const v5Refs = validateStoredReferences([
    outfit, ...references,
    { ...references[0], preferSameOutfit: true, strength: 3.5 },
    { ...references[2], preferSameOutfit: false },
  ], "directorReference");
  assert.throws(() => validateStoredReferences([outfit], "vibe"));
  assert.throws(() => validateStoredReferences([{ ...outfit, strength: 5.1 }], "directorReference"));
  for (const model of [V5_FULL, V5_CURATED, V5_FULL_MEDIUM] as const) {
    await collect((await new NaiClient(conn).generate(settings({ model, directorReference: v5Refs, vibe: references }))).events);
    const p = bodies.at(-1)!;
    assert.deepEqual(p.director_reference_descriptions, ["costume", "character", "style", "character&style", "character&style", "character_mainoutfit", "character&style_anyoutfit"]
      .map(base_caption => ({ caption: { base_caption, char_captions: [] }, legacy_uc: false })));
    assert.deepEqual(p.director_reference_strength_values, [5, 0.25, 0.5, 0.75, 1, 3.5, 0.75]);
    assert.deepEqual(p.director_reference_secondary_strength_values, Array(7).fill(0));
    assert.equal((p.director_reference_images as string[]).length, 7);
    assert.equal(p.reference_image_multiple, undefined);
  }
  await collect((await new NaiClient(conn).generate(settings({ model: Model.V4_5, directorReference: v5Refs }))).events);
  assert.deepEqual(bodies.at(-1)!.director_reference_strength_values, [0.25, 0.5, 0.75, 1, 1, 0.75]);
  assert.equal(v5Refs[5].strength, 3.5);
});

test("inpainting sends V4.5 precise references for V4.5 and V5 Curated only, omitting costume refs and V5 Full/Medium", async (t) => {
  const globals = globalThis as unknown as Record<string, unknown>;
  const previous = { document: globals.document, createImageBitmap: globals.createImageBitmap, Image: globals.Image };
  const pixels = new Uint8ClampedArray(64 * 64 * 4).fill(255);
  globals.Image = class {
    src = "";
    naturalWidth = 64;
    naturalHeight = 64;
    async decode() {}
  };
  globals.document = {
    createElement: () => ({
      width: 0, height: 0,
      getContext: () => ({
        drawImage() {},
        fillRect() {},
        getImageData: () => ({ data: new Uint8ClampedArray(pixels) }),
        createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
        putImageData() {},
      }),
      toDataURL: () => new Image(png).toDataURL(),
    }),
  };
  globals.createImageBitmap = async () => ({ width: 832, height: 1216, close() {} });
  t.after(() => { for (const [k, v] of Object.entries(previous)) { if (v === undefined) delete globals[k]; else globals[k] = v; } });

  const sent: { model: string; action: string; parameters: Record<string, unknown> }[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return streamed(frame(final()));
  });

  const dataUrl = new Image(png).toDataURL();
  const base64 = btoa(String.fromCharCode(...png));
  const infill = { dataUrl, mask: dataUrl, width: 64, height: 64, mode: "infill" as const, strength: 0.7, noise: 0, inpaintStrength: 1 };
  const refs = [
    { base64, preview: "", referenceType: "costume" as const, strength: 4, informationExtracted: 1 },
    { base64, preview: "", referenceType: "character" as const, preferSameOutfit: true, strength: 2.5, fidelity: 0.25, informationExtracted: 1 },
  ];

  for (const [model, expectedModel] of [
    [Model.V4_5, "nai-diffusion-4-5-full-inpainting"],
    [Model.V4_5_CUR, "nai-diffusion-4-5-curated-inpainting"],
    [V5_CURATED, "nai-diffusion-4-5-curated-inpainting"],
  ] as const) {
    await collect((await new NaiClient(conn).generate(settings({ model, width: 64, height: 64, imageSource: infill, directorReference: refs, vibe: refs }))).events);
    const body = sent.at(-1)!;
    assert.equal(body.model, expectedModel);
    assert.equal(body.action, "infill");
    assert.equal((body.parameters.director_reference_images as string[]).length, 1);
    assert.deepEqual(body.parameters.director_reference_descriptions, [{ caption: { base_caption: "character", char_captions: [] }, legacy_uc: false }]);
    assert.deepEqual(body.parameters.director_reference_strength_values, [1]);
    assert.deepEqual(body.parameters.director_reference_secondary_strength_values, [0.75]);
    assert.equal(body.parameters.reference_image_multiple, undefined);
  }

  for (const model of [V5_FULL, V5_FULL_MEDIUM] as const) {
    await collect((await new NaiClient(conn).generate(settings({ model, width: 64, height: 64, imageSource: infill, directorReference: refs }))).events);
    const body = sent.at(-1)!;
    assert.equal(body.parameters.director_reference_images, undefined);
    assert.equal(body.parameters.reference_image_multiple, undefined);
  }
});

test("V5 reference preprocessing preserves bucket-sized originals and center crops other aspect ratios", async t => {
  let size = { width: 832, height: 1216 };
  t.mock.method(globalThis, "fetch", () => { throw new Error("Unexpected request"); });
  const draw: number[][] = [];
  const canvas = { width: 0, height: 0, getContext: () => ({ drawImage(_image: unknown, ...args: number[]) { draw.push(args); } }), toDataURL: () => "data:image/png;base64,processed" };
  const globals = globalThis as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries({ document: { createElement: () => canvas }, createImageBitmap: async () => ({ ...size, close() {} }) })) {
    const previous = globals[key];
    globals[key] = value;
    t.after(() => { if (previous === undefined) delete globals[key]; else globals[key] = previous; });
  }
  assert.equal(await prepareDirectorReference("YWJj", true), "YWJj");
  assert.equal(draw.length, 0);
  size = { width: 600, height: 580 };
  assert.equal(await prepareDirectorReference("YWJj", true), "processed");
  assert.deepEqual(draw[0].map(n => n || 0), [-17, 0, 1059, 1024]);
});

test("client V5 never encodes dormant references; cancel aborts request and releases reader", async (t) => {
  let calls = 0, cancelled = false;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    calls++;
    return new Response(new ReadableStream({ start(c) {
      c.enqueue(frame({ ...final(), event_type: "intermediate" }));
      init.signal?.addEventListener("abort", () => { cancelled = true; c.error(new Error("aborted")); });
    } }), { headers: { "content-type": "application/x-msgpack" } });
  });
  const client = new NaiClient(conn);
  const handle = await client.generate(settings({ vibe: [{ base64: "unused", preview: "", strength: 1, informationExtracted: 1 }] }));
  await handle.events.next(); client.cancelGeneration();
  await assert.rejects(handle.events.next(), /aborted/);
  assert.equal(calls, 1); assert.equal(cancelled, true);
});

test("Director tools, upscale and Enhance construct independent official API requests", async (t) => {
  const globals = globalThis as unknown as Record<string, unknown>;
  const previous = { document: globals.document, createImageBitmap: globals.createImageBitmap };
  globals.document = { createElement: () => ({ width: 0, height: 0, getContext: () => ({ drawImage() {}, fillRect() {} }), toDataURL: () => new Image(png).toDataURL() }) };
  globals.createImageBitmap = async () => ({ width: 832, height: 1216, close() {} });
  t.after(() => { for (const [k,v] of Object.entries(previous)) { if (v === undefined) delete globals[k]; else globals[k] = v; } });
  const calls: { url: string; body: Record<string,unknown> }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, body: init.body instanceof FormData ? JSON.parse(await (init.body.get("request") as Blob).text()) : JSON.parse(String(init.body)) });
    return Response.json({ images: [{ image: btoa(String.fromCharCode(...png)) }] });
  });
  const client = new NaiClient(conn), blob = new Blob([png]);
  await client.lineArt(blob); await client.sketch(blob); await client.backgroundRemoval(blob); await client.declutter(blob);
  await client.colorize(blob, "blue", 2); await client.changeEmotion(blob, undefined, "smile", 3);
  await client.upscale(blob); await client.enhance(blob, settings({ seed: 999 }));
  assert.deepEqual(calls.slice(0,6).map(c => c.body.req_type), ["lineart", "sketch", "bg-removal", "declutter", "colorize", "emotion"]);
  assert.equal(calls[4].body.defry, 2); assert.equal(calls[5].body.prompt, "neutral;;smile");
  assert.match(calls[6].url, /\/ai\/upscale$/); assert.equal(calls[6].body.model, V5_CURATED); assert.equal(calls[6].body.declared_blur_sigma, 0);
  assert.equal(calls[7].body.model, V5_FULL); assert.equal(calls[7].body.action, "img2img");
  const p = calls[7].body.parameters as Record<string,unknown>;
  assert.equal(p.seed, 999); assert.equal(p.width, 832); assert.equal(p.strength, 0.2); assert.equal(p.stream, undefined);
});

const chunk = (kind: string, data: Uint8Array) => concat(u32(data.length), utf(kind), data, u32(0));
const ihdr = (w: number, h: number) => chunk("IHDR", concat(u32(w),u32(h),new Uint8Array([8,6,0,0,0])));
test("PNG text/zTXt/iTXt import and V5 recipe restore continuous coordinates and transparency", async () => {
  const comment = JSON.stringify({ model: V5_FULL, prompt: "cat", steps: 28, seed: 42, tag_hint_transparent_background: true, use_coords: false,
    v4_prompt: { caption: { char_captions: [{ char_caption: "girl", centers: [{ x: 0.123, y: 0.789 }] }] } } });
  for (const entry of [chunk("tEXt", concat(utf("Comment\0"),utf(comment))), chunk("zTXt",concat(utf("Comment\0\0"),zlibSync(utf(comment)))), chunk("iTXt",concat(utf("Comment\0\0\0\0\0"),utf(comment)))]) {
    const meta = await extractImageMetadata(new Blob([concat(png,ihdr(832,1216),entry,chunk("IEND",new Uint8Array()))]));
    assert.equal(meta.type,"NOVELAI");
    const recipe = recipeFromNovelAIMetadata(meta.entries,{ width:832,height:1216 });
    assert.equal(recipe.settings.model,V5_FULL); assert.equal(recipe.settings.transparentBackground,true);
    assert.equal(recipe.settings.useCoords,false); assert.equal(recipe.settings.characters[0].center.x,0.123);
    assert.equal(recipe.settings.qualityToggle,false);
  }
});
test("PNG stealth alpha metadata decodes column-major bits without canvas", async () => {
  const info = gzipSync(utf(JSON.stringify({ Software: "NovelAI", Comment: JSON.stringify({ prompt: "cat", steps: 28 }) })));
  const payload = concat(utf("stealth_pngcomp"),u32(info.length * 8),info);
  const w = 64, h = 64, pixels = new Uint8Array(h * (w * 4 + 1));
  for (let i = 0; i < payload.length * 8; i++) {
    const x = Math.floor(i / h), y = i % h;
    pixels[y * (w * 4 + 1) + 1 + x * 4 + 3] = (payload[Math.floor(i / 8)] >> (7 - i % 8)) & 1;
  }
  const bytes = concat(png,ihdr(w,h),chunk("IDAT",zlibSync(pixels)),chunk("IEND",new Uint8Array()));
  const metadata = await extractImageMetadata(new Blob([bytes]));
  assert.equal(metadata.type,"NOVELAI"); assert.match(metadata.entries.find(e => e.keyword === "Comment")!.text,/cat/);
});
test("transport and SSE stream extract structured message fields and redact tokens", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({
    statusCode: 402,
    message: "Anlas 不足：V5 免费体力已用完（test-token）",
    error: "Anlas 不足：V5 免费体力已用完（test-token）",
  }, { status: 402 }));
  await assert.rejects(
    new NaiTransport(conn).request("/ai/generate-image", res => res.text(), {}),
    (error: Error) => error.message === "NovelAI HTTP 402: Anlas 不足：V5 免费体力已用完（[redacted]）",
  );
  const sseError = `event: error\ndata: ${JSON.stringify({ event_type: "error", statusCode: 502, message: "生成失败，未扣点数" })}\n\n`;
  await assert.rejects(
    collect(decodeStream(streamed(utf(sseError), "text/event-stream"), 1)),
    (error: Error) => error.message === "NovelAI stream: 生成失败，未扣点数",
  );
});
