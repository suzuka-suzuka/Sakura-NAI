import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { IDBFactory } from "fake-indexeddb";
import { NaiClient } from "../lib/nai/client";
import { Model } from "../lib/nai/protocol";
import { DEFAULT_SETTINGS, type ReferenceImage } from "../lib/nai/types";
import { estimateCost } from "../lib/nai/cost";
import { useStore, resolveSavedVibes } from "../lib/store";
import { backfillVibeCache, readCachedVibe, writeCachedVibe, vibeCacheKey, vibeFingerprint } from "../lib/db/vibe-cache";
import { createStylePreset } from "../lib/style-presets";
import { loadStyleLibrary, saveStyleLibrary } from "../lib/db/style-library";

const model = Model.V4_5;
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jSFkAAAAASUVORK5CYII=";
const raw = (): ReferenceImage => ({ base64: png, preview: "", strength: 0.6, informationExtracted: 1 });
const cfg = { host: "https://example.invalid", token: "mock", maxRetries: 0, baseDelay: 0 };
const settings = (ref: ReferenceImage, generationModel = model) => ({ ...DEFAULT_SETTINGS, prompt: "cat", model: generationModel, vibe: [ref] });
beforeEach(() => {
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: new IDBFactory() });
  useStore.setState(useStore.getInitialState(), true);
});

test("fresh raw imports reuse the paid encoding even when the original generation failed", async t => {
  let encodes = 0, fail = true;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/ai/encode-vibe")) {
      encodes++;
      return new Response(Uint8Array.of(encodes));
    }
    assert.ok(url.endsWith("/ai/generate-image"));
    if (fail) return new Response("generation failed", { status: 500 });
    const p = JSON.parse(String(init.body)).parameters;
    assert.deepEqual(p.reference_image_multiple, ["AQ=="]);
    return Response.json({ images: [{ image: png }] });
  });
  async function generate(client: NaiClient, ref: ReferenceImage) {
    for await (const event of (await client.generate(settings(ref), false)).events) assert.ok(event.image);
  }
  await assert.rejects(generate(new NaiClient(cfg), raw()), /500/);
  fail = false;
  const client = new NaiClient(cfg);
  const changed = { ...raw(), name: "renamed.png", strength: 0.1 };
  const prepare = async (ref: ReferenceImage, variant: Model = model) => {
    const s = { ...settings(ref, variant), vibe: await resolveSavedVibes([ref], variant) };
    return estimateCost(s, null, client.uncachedVibes(s)).encoding;
  };
  assert.equal(await prepare(changed), 0);
  assert.equal(await prepare({ ...changed, informationExtracted: 0.5 }), 2);
  assert.equal(await prepare(changed, Model.V4_CUR), 2);
  assert.equal(await prepare({ ...changed, base64: "BAUG" }), 2);
  await generate(client, changed);
  assert.equal(encodes, 1);
});

test("old session and preset encodings seed the cache once and remain usable after automatic eviction", async () => {
  const encoding = { model, informationExtracted: 1, data: "AQID" };
  const saved = { ...raw(), encodings: [encoding] };
  const preset = createStylePreset("saved style", "vibe", settings(saved));
  await saveStyleLibrary([preset]);
  await backfillVibeCache([saved, { ...raw(), base64: "", encodings: [encoding] }]);
  const key = vibeCacheKey((await vibeFingerprint(raw()))!, model, 1);
  assert.equal(await readCachedVibe(key), encoding.data);
  // 32 MiB minus a little metadata leaves no room for the older entry.
  await writeCachedVibe("large", new Uint8Array(32 * 1024 * 1024 - 256));
  assert.equal(await readCachedVibe(key), undefined);
  await backfillVibeCache([saved]);
  assert.equal(await readCachedVibe(key), undefined);
  useStore.setState({ stylePresets: await loadStyleLibrary() });
  assert.deepEqual((await resolveSavedVibes([raw()], model))[0].encodings, [encoding]);
  assert.deepEqual(await loadStyleLibrary(), [preset]);
});

test("the 32 MiB budget evicts by access order, counts duplicate writes once, and skips oversized entries", async () => {
  const tenMiB = new Uint8Array(10 * 1024 * 1024);
  await Promise.all(["first", "second", "third"].map(key => writeCachedVibe(key, tenMiB)));
  await writeCachedVibe("first", tenMiB);
  assert.ok(await readCachedVibe("second"));
  await writeCachedVibe("fourth", tenMiB);
  assert.equal(await readCachedVibe("third"), undefined);
  await writeCachedVibe("oversized", new Uint8Array(32 * 1024 * 1024 + 1));
  assert.equal(await readCachedVibe("oversized"), undefined);
  for (const key of ["first", "second", "fourth"]) assert.ok(await readCachedVibe(key));
});
