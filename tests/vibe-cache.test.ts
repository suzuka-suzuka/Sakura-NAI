import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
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

test("upgrading the cache keeps v1 encodings and backfills missing encodings from saved references", async () => {
  await new Promise<void>((resolve, reject) => {
    const open = indexedDB.open("sakura-vibe-cache", 1);
    open.onupgradeneeded = () => {
      const data = open.result.createObjectStore("data");
      const meta = open.result.createObjectStore("meta");
      meta.createIndex("recent", "order");
      data.add(Uint8Array.of(4), "existing");
      meta.put({ size: 161, order: 1 }, "existing");
      meta.put({ bytes: 161, sequence: 1 }, "budget");
      meta.put(true, "backfilled");
    };
    open.onsuccess = () => { open.result.close(); resolve(); };
    open.onerror = () => reject(open.error);
  });
  const encoding = { model, informationExtracted: 1, data: "AQID" };
  const saved = { ...raw(), encodings: [encoding] };
  const preset = createStylePreset("saved style", "vibe", settings(saved));
  await saveStyleLibrary([preset]);
  await backfillVibeCache([saved, { ...raw(), base64: "", encodings: [encoding] }]);
  const key = vibeCacheKey((await vibeFingerprint(raw()))!, model, 1);
  assert.equal(await readCachedVibe(key), encoding.data);
  assert.equal(await readCachedVibe("existing"), "BA==");
  useStore.setState({ stylePresets: await loadStyleLibrary() });
  assert.deepEqual((await resolveSavedVibes([raw()], model))[0].encodings, [encoding]);
  assert.deepEqual(await loadStyleLibrary(), [preset]);
});

test("encodings larger than the former 32 MiB budget are saved alongside older entries", async () => {
  const large = new Uint8Array(32 * 1024 * 1024 + 1);
  await writeCachedVibe("first", "AQID");
  assert.equal(await writeCachedVibe("large", large), true);
  assert.equal((await readCachedVibe("large"))?.length, 4 * Math.ceil(large.length / 3));
  assert.equal(await readCachedVibe("first"), "AQID");
});

test("concurrent writes for the same key keep the first stored encoding", async () => {
  const writes = await Promise.all([writeCachedVibe("same", "AQID"), writeCachedVibe("same", "BA==")]);
  assert.deepEqual(writes, [true, true]);
  assert.equal(await readCachedVibe("same"), "AQID");
});

test("a full Vibe cache reports the failed write and generation reuses the encoding in memory", async t => {
  t.mock.method(IDBObjectStore.prototype, "add", () => { throw new DOMException("Full", "QuotaExceededError"); });
  const warn = t.mock.fn();
  const client = new NaiClient(cfg, undefined, warn);
  let encodes = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/ai/encode-vibe")) {
      encodes++;
      return new Response(Uint8Array.of(1));
    }
    assert.deepEqual(JSON.parse(String(init.body)).parameters.reference_image_multiple, ["AQ=="]);
    return Response.json({ images: [{ image: png }] });
  });
  for (let i = 0; i < 2; i++) {
    for await (const event of (await client.generate(settings(raw()), false)).events) assert.ok(event.image);
  }
  assert.equal(encodes, 1);
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(await readCachedVibe(vibeCacheKey((await vibeFingerprint(raw()))!, model, 1)), undefined);
});

test("unrelated cache failures do not report a full disk", async t => {
  const warn = t.mock.fn();
  t.mock.method(IDBObjectStore.prototype, "add", () => { throw new DOMException("Denied", "SecurityError"); });
  assert.equal(await writeCachedVibe("key", "AQID", warn), undefined);
  assert.equal(warn.mock.callCount(), 0);
});
