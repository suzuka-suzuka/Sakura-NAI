import test, { beforeEach, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { IDBFactory } from "fake-indexeddb";
import { toast } from "sonner";
import { useStore } from "../lib/store";
import { NaiClient, loadUIPrefs } from "../lib/nai/client";
import { DEFAULT_SETTINGS, type GenerationSettings } from "../lib/nai/types";
import { V5_FULL, V5_CURATED, V5_FULL_MEDIUM } from "../lib/nai/models";
import { EventType, Image, Model } from "../lib/nai/protocol";
import { estimateCost, parseAccount, type AccountInfo } from "../lib/nai/cost";
import { qualityText, negativeText, NEGATIVE_PRESETS, QUALITY_PRESETS } from "../lib/nai/presets";
import { buildPayload } from "../lib/nai/payload";
import { downloadGeneratedImages } from "../lib/image-actions";
import { fitPreviewGrid } from "../lib/preview-layout";
import { loadImages, type GalleryImage } from "../lib/db/gallery";
import { characterKind } from "../lib/nai/characters";
import { activeGenerationSettings, imageToolSettings, imageToolOutputSize } from "../lib/nai/image-tools";

const opus: AccountInfo = { tier: 3, active: true, anlas: 1000, usage: { percent: 30, isNegative: false } };
const cfg = { host: "https://example.invalid", token: "not-a-real-token", maxRetries: 0, baseDelay: 0 };
const settings = (patch: Partial<GenerationSettings> = {}): GenerationSettings => ({ ...DEFAULT_SETTINGS, model: V5_FULL, steps: 28, prompt: "cat", ...patch });
const image = new Image(new Uint8Array([137,80,78,71,13,10,26,10]));
const oldImage: GalleryImage = { id: 100, batchId: 50, batchIndex: 0, batchSize: 1, dataUrl: "data:image/png;base64,old", filename: "old.png", seed: 1, settings: settings({ prompt: "old prompt" }), timestamp: new Date().toISOString() };
beforeEach(() => {
  Object.defineProperty(globalThis, "indexedDB", { value: new IDBFactory(), configurable: true });
  useStore.setState(useStore.getInitialState(), true);
});
function setup(t: TestContext, patch: Partial<GenerationSettings> = {}) {
  const client = new NaiClient(cfg);
  t.mock.method(client, "account", async () => opus);
  const generate = t.mock.method(client, "generate", async (s: GenerationSettings, preview = true) => ({
    seed: 123, streaming: preview,
    events: (async function* () { for (let i = 0; i < s.nSamples; i++) yield { event_type: EventType.FINAL, samp_ix: i, step_ix: s.steps, image }; })(),
  }));
  useStore.setState({ client, account: opus, settings: settings(patch), connection: cfg });
  return { client, generate };
}

test("reset clears generation inputs and restores size, count and random seed while keeping sampling settings", () => {
  const ref = { base64: "ref", preview: "", strength: 0.5, informationExtracted: 1 };
  const kept = { model: Model.V4_5, steps: 31, scale: 7, cfgRescale: 0.4, varietyPlus: true };
  useStore.setState({ settings: settings({
    ...kept, seed: 123, negativePrompt: "blur", width: 1024, height: 1024, nSamples: 3,
    characters: [{ prompt: "cat", uc: "dog", center: { x: 0.5, y: 0.5 }, enabled: true }],
    vibe: [ref], directorReference: [ref],
    imageSource: { dataUrl: oldImage.dataUrl, width: 1024, height: 1024, mode: "img2img", strength: 0.5, noise: 0, inpaintStrength: 1 },
  }) });
  useStore.getState().beginEnhancement(oldImage);
  assert.ok(useStore.getState().enhancement);
  useStore.getState().resetGenerationInputs();
  assert.deepEqual(useStore.getState().settings, { ...DEFAULT_SETTINGS, ...kept });
  assert.equal(useStore.getState().enhancement, null);
});

test("an empty prompt warns once and submits through the normal generation flow", async t => {
  const { generate } = setup(t, { prompt: "", qualityToggle: false, ucPreset: 3 });
  const warning = t.mock.method(toast, "warning", () => "toast-id");

  await useStore.getState().generate();
  assert.equal(generate.mock.callCount(), 1);
  assert.equal(buildPayload(generate.mock.calls[0].arguments[0], 123).input, "");
  assert.equal(warning.mock.callCount(), 1);

  await useStore.getState().generate();
  assert.equal(generate.mock.callCount(), 2);
  assert.equal(warning.mock.callCount(), 1);

  useStore.getState().patchSettings({ steps: 29 });
  await useStore.getState().generate();
  assert.equal(generate.mock.callCount(), 2);
  assert.equal(useStore.getState().pendingPayment?.cost, 30);
  await useStore.getState().confirmPayment();
  assert.equal(generate.mock.callCount(), 3);
  assert.equal(warning.mock.callCount(), 1);
});

test("focused inpainting saves full output dimensions while restoring its priced detail request", async t => {
  const imageSource = { dataUrl: "data:image/png;base64,source", width: 640, height: 768, mode: "infill" as const,
    mask: "mask", strength: 0.7, noise: 0, inpaintStrength: 1, focused: true, focusedRegion: { x: 16, y: 32, width: 256, height: 192 } };
  const { generate } = setup(t, { model: Model.V4_5, width: 1536, height: 1536, imageSource });
  await useStore.getState().generate();
  const result=useStore.getState().selectedImage!;
  assert.deepEqual([generate.mock.calls[0].arguments[0].width,generate.mock.calls[0].arguments[0].height],[1152,832]);
  assert.deepEqual([result.settings.width,result.settings.height],[640,768]);
  assert.deepEqual(result.settings.imageSource?.focusedRegion, imageSource.focusedRegion);
  useStore.getState().restoreSettings(result.settings);
  const restored = activeGenerationSettings(useStore.getState().settings, null);
  assert.deepEqual([restored.width, restored.height], [1152, 832]);
  assert.equal(estimateCost(useStore.getState().settings,opus).total,0);
});

test("large focused inpainting quotes the original crop and submits the aligned canvas", async t => {
  const { client, generate } = setup(t, { model: Model.V4_5, steps: 28, nSamples: 1,
    imageSource: { dataUrl: "source", width: 1024, height: 1280, mode: "infill",
      mask: "mask", strength: 0.7, noise: 0, inpaintStrength: 1, focused: true,
      focusedRegion: { x: 0, y: 0, width: 1000, height: 1056 } } });
  assert.equal(estimateCost(useStore.getState().settings, opus).total, 21);

  let anlas = 21;
  t.mock.method(client, "account", async () => ({ ...opus, anlas }));
  await useStore.getState().generate();
  assert.equal(generate.mock.callCount(), 0);
  assert.equal(useStore.getState().pendingPayment, null);

  anlas = 22;
  await useStore.getState().generate();
  assert.equal(useStore.getState().pendingPayment?.cost, 21);
  await useStore.getState().confirmPayment();
  assert.equal(generate.mock.callCount(), 1);
  const { width, height } = buildPayload(generate.mock.calls[0].arguments[0], 123).parameters;
  assert.deepEqual([width, height], [1024, 1088]);
});

test("focused inpainting still asks for confirmation if alignment exceeds the Opus free size", async t => {
  const { generate } = setup(t, { model: Model.V4_5, steps: 28, nSamples: 1,
    imageSource: { dataUrl: "source", width: 1024, height: 1280, mode: "infill",
      mask: "mask", strength: 0.7, noise: 0, inpaintStrength: 1, focused: true,
      focusedRegion: { x: 0, y: 0, width: 832, height: 1248 } } });
  assert.equal(estimateCost(useStore.getState().settings, opus).total, 0);
  await useStore.getState().generate();
  assert.equal(generate.mock.callCount(), 0);
  assert.equal(useStore.getState().pendingPayment?.cost, 21);
});

test("V5 preset tooltips and actual payload use identical official text", () => {
  for (const quality of QUALITY_PRESETS) {
    const s = settings({ qualityPreset: quality.value, qualityToggle: quality.value !== "none" });
    assert.equal(qualityText(s), quality.text);
    assert.equal(buildPayload(s, 1).input, ["cat", quality.text].filter(Boolean).join(", "));
  }
  for (const negative of NEGATIVE_PRESETS) {
    const s = settings({ ucPreset: negative.value, negativePrompt: "user negative" });
    assert.equal(negativeText(s), negative.text);
    assert.equal(buildPayload(s, 1).parameters.negative_prompt, [negative.text, "user negative"].filter(Boolean).join(", "));
  }
  assert.equal(qualityText(settings({ qualityToggle: false })), "");
  assert.equal(negativeText(settings({ ucPreset: 3 })), "");
});

test("image-tool generation submits its snapshot without replacing the active draft", async t => {
  const {generate}=setup(t,{prompt:"unfinished draft"});
  const submitted=settings({prompt:"selected image prompt",imageSource:{dataUrl:"data:image/png;base64,c2FtcGxl",width:832,height:1216,mode:"img2img",strength:0.5,noise:0,inpaintStrength:1}});
  await useStore.getState().generate(undefined,submitted);
  assert.equal(generate.mock.calls.length,1);
  assert.equal(generate.mock.calls[0].arguments[0].prompt,"selected image prompt");
  assert.equal(useStore.getState().settings.prompt,"unfinished draft");
  assert.equal(useStore.getState().images[0].settings.imageSource?.strength,0.5);
});

test("variation confirmation keeps the original first and saves only the new samples", async t => {
  const { generate } = setup(t);
  const [original] = await useStore.getState().appendGalleryImages([{ ...oldImage, id: undefined }]);
  const submission = imageToolSettings(original, "variations", { settings: useStore.getState().settings });
  await useStore.getState().generate(undefined, submission, original);
  assert.equal(useStore.getState().pendingPayment?.cost, estimateCost(submission, opus).total);
  await useStore.getState().confirmPayment();
  assert.equal(generate.mock.calls[0].arguments[0].nSamples, 3);
  const batch = useStore.getState().selectedBatch!;
  assert.equal(batch.length, 4);
  assert.equal(batch[0].id, original.id);
  assert.equal(batch[0].isVariationOriginal, true);
  assert.ok(batch.slice(1).every(sample => sample.variationOriginalId === original.id && !sample.isVariationOriginal));
  const saved = (await loadImages()).images;
  assert.equal(saved.length, 4);
  assert.equal(saved.filter(sample => sample.id === original.id).length, 1);
  assert.ok(saved.every(sample => !sample.isVariationOriginal));
  useStore.getState().selectBatch(batch[1].batchId);
  assert.equal(useStore.getState().selectedBatch?.[0].isVariationOriginal, true);
});

test("batch download skips a variations original", t => {
  const click = t.mock.fn();
  const globals = globalThis as unknown as Record<string, unknown>;
  const previous = globals.document;
  globals.document = {
    createElement: () => ({ click }),
    body: { appendChild() {}, removeChild() {} },
  };
  t.after(() => { if (previous === undefined) delete globals.document; else globals.document = previous; });
  t.mock.method(URL, "createObjectURL", () => "blob:mock");
  t.mock.method(globalThis, "setTimeout", () => 0);
  downloadGeneratedImages([
    { ...oldImage, dataUrl: image.toDataURL(), isVariationOriginal: true },
    ...Array.from({ length: 3 }, () => ({ ...oldImage, dataUrl: image.toDataURL() })),
  ]);
  assert.equal(click.mock.callCount(), 3);
});

test("adding a precise reference switches the sidebar to High and keeps editable steps", async t => {
  const { generate } = setup(t, { model: V5_FULL_MEDIUM, steps: 31 });
  useStore.getState().addReference("directorReference", { base64: "ref", preview: "", informationExtracted: 1, strength: 0.6 });
  assert.equal(useStore.getState().settings.model, V5_FULL);
  useStore.getState().patchSettings({ model: V5_FULL_MEDIUM });
  assert.equal(useStore.getState().settings.model, V5_FULL);
  await useStore.getState().generate();
  assert.equal(useStore.getState().pendingPayment?.settings.steps, 31);
  await useStore.getState().confirmPayment();
  assert.equal(generate.mock.calls[0].arguments[0].model, V5_FULL);
});

test("sidebar enhancement submission uses edits made while the panel is open", async t => {
  const { generate } = setup(t,{prompt:"draft before enhancing"});
  useStore.getState().beginEnhancement(oldImage);
  useStore.getState().patchEnhancement({factor:1,magnitude:1});
  useStore.getState().patchSettings({prompt:"new sidebar prompt",negativePrompt:"new negative",steps:22,scale:6.5,cfgRescale:0.25});
  const before=useStore.getState().settings;
  const quote=activeGenerationSettings(before,useStore.getState().enhancement);
  assert.equal(estimateCost(quote,opus).total,0);
  await useStore.getState().generate();
  assert.equal(generate.mock.calls.length,1);
  const submitted=generate.mock.calls[0].arguments[0];
  assert.deepEqual(submitted,quote);
  assert.match(submitted.prompt,/^new sidebar prompt/); assert.equal(submitted.steps,22); assert.equal(submitted.scale,6.5);
  assert.equal(submitted.imageSource?.dataUrl,oldImage.dataUrl); assert.equal(submitted.imageSource?.strength,0.2);
  assert.deepEqual(useStore.getState().settings,before); assert.equal(useStore.getState().enhancement,null);
});

test("Max enhancement's paid confirmation freezes its quote and saves the expanded output dimensions", async t => {
  const { generate } = setup(t,{prompt:"confirmed prompt",steps:23});
  useStore.getState().beginEnhancement(oldImage);
  useStore.getState().patchEnhancement({factor:"max",magnitude:1});
  const quote=activeGenerationSettings(useStore.getState().settings,useStore.getState().enhancement);
  await useStore.getState().generate();
  assert.equal(generate.mock.calls.length,0);
  assert.equal(useStore.getState().pendingPayment?.cost,15);
  assert.deepEqual(useStore.getState().pendingPayment?.settings,quote);
  useStore.getState().patchSettings({prompt:"changed after confirmation opened",steps:50});
  useStore.getState().patchEnhancement({magnitude:5});
  await useStore.getState().confirmPayment();
  assert.equal(generate.mock.calls.length,1);
  assert.deepEqual(generate.mock.calls[0].arguments[0],quote);
  const saved=useStore.getState().images[0].settings;
  assert.deepEqual({width:saved.width,height:saved.height},imageToolOutputSize(quote));
  assert.equal(saved.imageSource,null);
  assert.equal(useStore.getState().settings.prompt,"changed after confirmation opened");
});

test("advanced visibility preserves custom strength/noise and closing enhancement preserves the sidebar draft", () => {
  useStore.setState({settings:settings({prompt:"untouched draft"})});
  const before=useStore.getState().settings;
  useStore.getState().beginEnhancement(oldImage);
  useStore.getState().patchEnhancement({advanced:true,strength:0.33,noise:0.12});
  useStore.getState().patchEnhancement({advanced:false});
  assert.equal(useStore.getState().enhancement?.strength,0.33);
  assert.equal(useStore.getState().enhancement?.noise,0.12);
  useStore.getState().patchEnhancement({advanced:true});
  assert.equal(useStore.getState().enhancement?.strength,0.33);
  useStore.getState().patchEnhancement({magnitude:5});
  assert.equal(useStore.getState().enhancement?.strength,0.7); assert.equal(useStore.getState().enhancement?.noise,0.1);
  useStore.getState().closeEnhancement();
  assert.equal(useStore.getState().enhancement,null); assert.deepEqual(useStore.getState().settings,before);
});

test("paid reminder follows enhancement's effective cost when switching between paid and free factors", () => {
  useStore.setState({settings:settings(),account:opus});
  useStore.getState().beginEnhancement(oldImage);
  useStore.setState({paidAcknowledged:true});
  assert.equal(useStore.getState().paidAcknowledged,true);
  useStore.getState().patchEnhancement({factor:1});
  assert.equal(useStore.getState().paidAcknowledged,false);
  useStore.getState().patchEnhancement({factor:"max"});
  assert.equal(useStore.getState().paidAcknowledged,false);
});

test("reordering characters preserves names, both prompts and coordinates", () => {
  const characters=[{id:"a",name:"bird",prompt:"blue bird",uc:"red",center:{x:0.2,y:0.3},enabled:true},{id:"b",name:"cat",prompt:"cat",uc:"dog",center:{x:0.8,y:0.7},enabled:false}];
  useStore.setState({settings:settings({characters})});
  useStore.getState().moveCharacter(0,1);
  assert.deepEqual(useStore.getState().settings.characters,[characters[1],characters[0]]);
  useStore.getState().moveCharacter(-1,0);
  assert.deepEqual(useStore.getState().settings.characters,[characters[1],characters[0]]);
});
test("Female, Male and Other create real captions and preserve existing character content", () => {
  for (const [kind, prompt] of [["female", "girl, "], ["male", "boy, "], ["other", ""]] as const) {
    useStore.getState().addCharacter(kind);
    const characters = useStore.getState().settings.characters;
    assert.equal(characters.at(-1)?.prompt, prompt);
    assert.equal(characters.at(-1)?.uc, "");
    assert.equal(characters.at(-1)?.collapsed, false);
    assert.equal(characterKind(prompt), kind);
    assert.ok(characters.slice(0, -1).every(c => c.collapsed));
  }
  const current = useStore.getState().settings;
  assert.deepEqual(current.characters.map(c => c.prompt), ["girl, ", "boy, ", ""]);
  const p = buildPayload(current, 1).parameters.v4_prompt as { caption: { char_captions: { char_caption: string }[] } };
  assert.deepEqual(p.caption.char_captions.map(c => c.char_caption), ["girl, ", "boy, "]);
  useStore.getState().updateCharacter(2, { prompt: "cat" });
  const edited = buildPayload(useStore.getState().settings, 1).parameters.v4_prompt as typeof p;
  assert.equal(edited.caption.char_captions[2].char_caption, "cat");
  assert.equal(characterKind("1girl, blue coat"), "female");
  assert.equal(characterKind("boy, green coat"), "male");
  assert.equal(characterKind("girl, boy"), "other");
});
test("V5 pricing accounts for resolution, steps, batch discount, subscription and exhausted/unknown allowance", () => {
  assert.equal(estimateCost(settings(), opus).total, 0);
  assert.equal(estimateCost(settings({ steps: 29 }), opus).total, 30);
  assert.equal(estimateCost(settings({ width: 1536, height: 1536 }), opus).total, 68);
  assert.equal(estimateCost(settings({ nSamples: 2 }), opus).total, 30);
  assert.equal(estimateCost(settings(), { ...opus, active: false }).total, 30);
  assert.equal(estimateCost(settings(), { ...opus, usage: { percent: 0, isNegative: false } }).total, 0);
  assert.equal(estimateCost(settings(), { ...opus, usage: { percent: 50, isNegative: true } }).total, 30);
  assert.equal(estimateCost(settings(), { ...opus, usage: null }).total, 30);
  assert.equal(estimateCost(settings(), null).total, 30);
  assert.equal(estimateCost(settings({ model: Model.V4_5 }), { ...opus, usage: null }).total, 0);
});

test("AI positioning disables coordinate guidance without losing either character prompt or saved positions", () => {
  for (const model of [V5_FULL, V5_CURATED, Model.V4_5, Model.V4] as const) {
    const characters = [
      { prompt: "blue bird", uc: "red feathers", enabled: true, center: { x: 0.25, y: 0.75 } },
      { prompt: "yellow bird", uc: "blue feathers", enabled: true, center: { x: 0.8, y: 0.3 } },
    ];
    useStore.setState({ settings: settings({ model, characters }) });
    for (const useCoords of [false, true, false]) {
      useStore.getState().patchSettings({ useCoords });
      const current = useStore.getState().settings;
      assert.deepEqual(current.characters, characters);
      const p = buildPayload(current, 1).parameters;
      const positive = p.v4_prompt as { use_coords: boolean; caption: { char_captions: unknown[] } };
      const negative = p.v4_negative_prompt as { caption: { char_captions: unknown[] } };
      assert.equal(p.use_coords, useCoords);
      assert.equal(positive.use_coords, useCoords);
      assert.deepEqual(positive.caption.char_captions, characters.map(c => ({ char_caption: c.prompt, centers: [c.center] })));
      assert.deepEqual(negative.caption.char_captions, characters.map(c => ({ char_caption: c.uc, centers: [c.center] })));
    }
  }
});
test("V5 prices match Launcher reference examples and preserve the rounding order", () => {
  for (const model of [V5_FULL, V5_CURATED] as const) {
    assert.equal(estimateCost(settings({ model, steps: 23 }), null).total, 26);
    assert.equal(estimateCost(settings({ model, width: 1024, height: 1024 }), null).total, 30);
    assert.equal(estimateCost(settings({ model, width: 64, height: 64, steps: 1 }), null).total, 2);
    assert.equal(estimateCost(settings({ model, nSamples: 4, steps: 23 }), opus).total, 78);
    assert.equal(estimateCost(settings({ model, width: 2048, height: 1536, steps: 50 }), opus).valid, false);
  }
  assert.equal(estimateCost(settings({ model: Model.V4_5, steps: 23 }), null).total, 17);
});
test("cancelled renewal retains paid-through Opus benefits; expired subscriptions do not", () => {
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  const cancelled = parseAccount({ tier: 3, active: false, expiresAt, usage: { percent: 0, isNegative: false } });
  assert.equal(estimateCost(settings(), cancelled).total, 0);
  assert.equal(estimateCost(settings(), { ...cancelled, active: true, expiresAt: expiresAt - 7200 }).total, 30);
});
test("Vibe surcharges apply per output image and encoding applies once", () => {
  const ref = { base64: "fixture", preview: "fixture", strength: 0.5, informationExtracted: 1 };
  const cost = estimateCost(settings({ model: Model.V4_5, nSamples: 2, vibe: Array(6).fill(ref) }), opus, 2);
  assert.equal(cost.references, 8);
  assert.equal(cost.encoding, 4);
  assert.equal(cost.total, 32);
});
test("precise reference pricing follows active images for each output, including the Opus sample", () => {
  const ref = { base64: "fixture", preview: "", strength: 5, informationExtracted: 1 };
  const refs = [ref, { ...ref, referenceType: "costume" as const }];
  for (const model of [V5_FULL, V5_CURATED, Model.V4_5, Model.V4] as const) {
    const s = settings({ model, nSamples: 2, directorReference: refs });
    const cost = estimateCost(s, opus);
    assert.equal(cost.references, model === Model.V4 ? 0 : model === Model.V4_5 ? 10 : 20);
    assert.equal(cost.total, estimateCost({ ...s, directorReference: [] }, opus).total + cost.references);
    const imageSource = { mode: "infill" as const, width: 832, height: 1216, dataUrl: "", strength: 1, inpaintStrength: 1, noise: 0 };
    assert.equal(estimateCost({ ...s, imageSource }, opus).references, model === Model.V4_5 || model === V5_CURATED ? 10 : 0);
  }
});
test("legacy character-tab preference migrates to the combined prompt panel", t => {
  const old = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => JSON.stringify({ activeTab: "characters", settingsCollapsed: false, galleryOpen: true }) } });
  t.after(() => { if (old) Object.defineProperty(globalThis, "localStorage", old); else Reflect.deleteProperty(globalThis, "localStorage"); });
  assert.deepEqual(loadUIPrefs(), { activeTab: "basic", settingsCollapsed: false, galleryOpen: true, combinedPrompts: false, styleAppend: true });
});
test("account response validation never guesses Opus from an invalid payload", () => {
  assert.throws(() => parseAccount({}), /Invalid/);
  assert.throws(() => parseAccount({ tier: 3, active: "true" }), /Invalid/);
  assert.equal(parseAccount({ tier: 3, active: true, usage: { percent: 20, isNegative: false }, trainingStepsLeft: { fixedTrainingStepsLeft: 5, purchasedTrainingSteps: 10 } }).anlas, 15);
});
test("adaptive preview fits portrait, landscape and multi-image grids without cropping", () => {
  for (const [w,h] of [[832,1216],[1216,832],[2048,512],[512,2048],[1024,1024]]) {
    for (const n of [1,2,4,8]) for (const [aw,ah] of [[300,450],[980,700],[240,180]]) {
      const layout = fitPreviewGrid(w,h,n,aw,ah);
      assert.ok(layout.width <= aw + 0.001 && layout.height <= ah + 0.001);
      assert.ok(Math.abs(layout.tileWidth / layout.tileHeight - w/h) < 0.0001);
      assert.ok(layout.tileWidth > 0 && layout.tileHeight > 0);
    }
  }
});
test("viewing gallery batches and individual images never replaces authored settings", () => {
  const draft = settings({ prompt: "draft", negativePrompt: "draft negative", seed: 77 });
  useStore.setState({ images: [oldImage], settings: draft });
  useStore.getState().selectBatch(oldImage.batchId);
  assert.equal(useStore.getState().selectedImage, oldImage);
  assert.equal(useStore.getState().settings, draft);
  useStore.getState().selectImage(oldImage);
  assert.equal(useStore.getState().settings, draft);
  useStore.getState().restoreSettings(oldImage.settings);
  assert.equal(useStore.getState().settings.prompt, "old prompt");
});
test("first paid request waits; cancelling never dispatches; one approval lasts until returning to free", async t => {
  const { generate } = setup(t, { steps: 29 });
  await useStore.getState().generate();
  assert.equal(generate.mock.callCount(), 0);
  assert.equal(useStore.getState().pendingPayment?.cost, 30);
  useStore.getState().cancelPayment();
  assert.equal(generate.mock.callCount(), 0);
  await useStore.getState().generate();
  await useStore.getState().confirmPayment();
  assert.equal(generate.mock.callCount(), 1);
  await useStore.getState().generate();
  assert.equal(generate.mock.callCount(), 2);
  useStore.getState().patchSettings({ steps: 28 });
  assert.equal(useStore.getState().paidAcknowledged, false);
  useStore.getState().patchSettings({ steps: 29 });
  await useStore.getState().generate();
  assert.equal(generate.mock.callCount(), 2);
  assert.ok(useStore.getState().pendingPayment);
});
test("a refreshed point shortage blocks before confirmation and preserves the draft and previous image", async t => {
  const { client, generate } = setup(t, { steps: 29 });
  const error = t.mock.method(toast, "error", () => "toast-id");
  t.mock.method(client, "account", async () => ({ ...opus, anlas: 10 }));
  useStore.setState({ selectedImage: oldImage, selectedBatch: [oldImage], images: [oldImage] });
  const draft = useStore.getState().settings;
  await useStore.getState().generate();
  assert.equal(generate.mock.callCount(), 0);
  assert.equal(useStore.getState().pendingPayment, null);
  assert.equal(useStore.getState().paidAcknowledged, false);
  assert.equal(useStore.getState().isPreparing, false);
  assert.equal(useStore.getState().isGenerating, false);
  assert.equal(useStore.getState().settings, draft);
  assert.equal(useStore.getState().selectedImage, oldImage);
  assert.deepEqual(useStore.getState().images, [oldImage]);
  assert.equal(error.mock.calls[0].arguments[0], "Insufficient points: this operation needs 30 points, but only 10 remain.");
});
test("disabling the paid reminder or acknowledging it never bypasses a point shortage", async t => {
  for (const [confirmPaid, paidAcknowledged] of [[false, false], [true, true]]) {
    const { client, generate } = setup(t, { steps: 29 });
    t.mock.method(client, "account", async () => ({ ...opus, anlas: 0 }));
    useStore.setState({ preferences: { ...useStore.getState().preferences, streamPreview: true, confirmPaid }, paidAcknowledged });
    await useStore.getState().generate();
    assert.equal(generate.mock.callCount(), 0);
    assert.equal(useStore.getState().pendingPayment, null);
  }
});
test("confirming payment refreshes the balance and rejects a newly insufficient account", async t => {
  const { client, generate } = setup(t, { steps: 29 });
  await useStore.getState().generate();
  assert.equal(useStore.getState().pendingPayment?.cost, 30);
  t.mock.method(client, "account", async () => ({ ...opus, anlas: 29 }));
  await useStore.getState().confirmPayment();
  assert.equal(generate.mock.callCount(), 0);
  assert.equal(useStore.getState().pendingPayment, null);
  assert.equal(useStore.getState().isPreparing, false);
});
test("exhausted V5 allowance is repriced and blocked when the refreshed points cannot cover it", async t => {
  const { client, generate } = setup(t);
  t.mock.method(client, "account", async () => ({ ...opus, anlas: 10, usage: { percent: 0, isNegative: true } }));
  await useStore.getState().generate();
  assert.equal(generate.mock.callCount(), 0);
  assert.equal(useStore.getState().pendingPayment, null);
});
test("V5 with non-negative usage can generate with zero points across Full and Medium", async t => {
  for (const model of [V5_FULL, V5_FULL_MEDIUM] as const) {
    const { client, generate } = setup(t, { model });
    const account = parseAccount({
      tier: 3, active: true,
      trainingStepsLeft: { fixedTrainingStepsLeft: 0, purchasedTrainingSteps: 0 },
      usage: { percent: 0, isNegative: false },
    });
    t.mock.method(client, "account", async () => account);
    await useStore.getState().generate();
    assert.equal(generate.mock.callCount(), 1);
    assert.equal(useStore.getState().pendingPayment, null);
    assert.equal(useStore.getState().paidAcknowledged, false);
  }
});

test("a batch with reference encoding checks the entire cost before any paid API call", async t => {
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request) => {
    requests.push(String(url));
    assert.equal(String(url), `${cfg.host}/user/subscription`);
    return Response.json({ tier: 3, active: true, trainingStepsLeft: { fixedTrainingStepsLeft: 20, purchasedTrainingSteps: 0 } });
  });
  useStore.setState({ client: new NaiClient(cfg), connection: cfg, account: opus,
    settings: settings({ model: Model.V4_5, nSamples: 2, vibe: [{ base64: "reference", preview: "data:image/png;base64,reference", informationExtracted: 1, strength: 0.6 }] }) });
  await useStore.getState().generate();
  assert.deepEqual(requests, [`${cfg.host}/user/subscription`]);
  assert.equal(useStore.getState().pendingPayment, null);
});
test("a point shortage blocks Max enhancement using its effective cost and keeps its edits", async t => {
  const { client, generate } = setup(t, { steps: 23 });
  // Max on an 832 × 1216 source at strength 0.2 and 23 steps costs 15 points; one point short blocks it.
  t.mock.method(client, "account", async () => ({ ...opus, anlas: 14 }));
  useStore.getState().beginEnhancement(oldImage);
  useStore.getState().patchEnhancement({ factor: "max", magnitude: 1 });
  const enhancement = useStore.getState().enhancement;
  await useStore.getState().generate();
  assert.equal(generate.mock.callCount(), 0);
  assert.equal(useStore.getState().pendingPayment, null);
  assert.equal(useStore.getState().enhancement, enhancement);
});
test("zero-point generation works with no points and an exact paid balance is sufficient", async t => {
  for (const [steps, anlas] of [[28, 0], [29, 30]]) {
    const { client, generate } = setup(t, { steps });
    t.mock.method(client, "account", async () => ({ ...opus, anlas }));
    useStore.getState().patchPreferences({ confirmPaid: false });
    await useStore.getState().generate();
    assert.equal(generate.mock.callCount(), 1);
  }
});
test("a missing balance keeps the existing paid confirmation instead of claiming insufficient points", async t => {
  const { client, generate } = setup(t, { steps: 29 });
  t.mock.method(client, "account", async () => ({ ...opus, anlas: null }));
  await useStore.getState().generate();
  assert.equal(generate.mock.callCount(), 0);
  assert.equal(useStore.getState().pendingPayment?.cost, 30);
});
test("paid director tools refresh points and reject shortages before loading or submitting the image", async t => {
  for (const [kind, width, height] of [
    ["backgroundRemoval", 1536, 1536], ["lineArt", 1536, 1536],
    ["upscale", 448, 768], ["enhance", 1536, 1536],
  ] as const) {
    const { client } = setup(t);
    const selected = { ...oldImage, settings: settings({ width, height, steps: 29 }) };
    t.mock.method(client, "account", async () => ({ ...opus, anlas: 0 }));
    const fetchImage = t.mock.method(globalThis, "fetch", async () => { throw new Error("Image must not be loaded"); });
    const error = t.mock.method(toast, "error", () => "toast-id");
    await useStore.getState().runDirector(kind, { source: selected });
    assert.equal(fetchImage.mock.callCount(), 0);
    assert.equal(useStore.getState().isDirectorProcessing, false);
    assert.equal(useStore.getState().directorKind, null);
    const message = String(error.mock.calls[0].arguments[0]);
    assert.match(message, /^Insufficient points:/);
    if (kind === "upscale") assert.equal(message, "Insufficient points: this operation needs 1 points, but only 0 remain.");
    fetchImage.mock.restore();
    error.mock.restore();
  }
});
test("switching connections during a director balance refresh never submits to the old client", async t => {
  const { client } = setup(t);
  t.mock.method(client, "account", async () => { useStore.setState({ client: new NaiClient(cfg) }); return opus; });
  const fetchImage = t.mock.method(globalThis, "fetch", async () => { throw new Error("Image must not be loaded"); });
  await useStore.getState().runDirector("lineArt", { source: oldImage });
  assert.equal(fetchImage.mock.callCount(), 0);
  assert.equal(useStore.getState().isDirectorProcessing, false);
});
test("reminder can be disabled; price changes after confirmation require a fresh confirmation", async t => {
  const { client, generate } = setup(t, { nSamples: 2 });
  await useStore.getState().generate();
  assert.equal(useStore.getState().pendingPayment?.cost, 30);
  t.mock.method(client, "account", async () => ({ ...opus, usage: { percent: 0, isNegative: true } }));
  await useStore.getState().confirmPayment();
  assert.equal(generate.mock.callCount(), 0);
  assert.equal(useStore.getState().pendingPayment?.cost, 60);
  useStore.getState().cancelPayment();
  useStore.getState().patchPreferences({ confirmPaid: false });
  await useStore.getState().generate();
  assert.equal(generate.mock.callCount(), 1);
});
test("double clicks during account refresh produce only one generation", async t => {
  const { client, generate } = setup(t);
  let resolve!: (value: AccountInfo) => void;
  t.mock.method(client, "account", () => new Promise<AccountInfo>(r => { resolve = r; }));
  const first = useStore.getState().generate();
  await useStore.getState().generate();
  resolve(opus); await first;
  assert.equal(generate.mock.callCount(), 1);
  resolve(opus); // finish post-generation refresh
});
test("the 140-point guard applies to Enhance as well as text-to-image", async t => {
  const { generate } = setup(t, { width: 2048, height: 1536, steps: 46 });
  const before = useStore.getState().settings;
  assert.equal(estimateCost(before, null).base, 140);
  assert.equal(estimateCost(before, null).valid, true);
  useStore.getState().patchSettings({ steps: 47 });
  assert.equal(estimateCost(useStore.getState().settings, null).valid, false);
  useStore.getState().patchSettings({ steps: 50 });
  useStore.getState().beginEnhancement(oldImage);
  useStore.getState().patchEnhancement({ factor: "max", strength: 0.99 });
  const active = useStore.getState();
  assert.equal(estimateCost(activeGenerationSettings(active.settings, active.enhancement), null).valid, false);
  await active.generate();
  assert.equal(generate.mock.callCount(), 0);
  assert.equal(useStore.getState().pendingPayment, null);
});

test("over-limit prices never dispatch a generation or request payment confirmation", async t => {
  const { generate } = setup(t, { width: 2048, height: 1536, steps: 50 });
  await useStore.getState().generate();
  assert.equal(generate.mock.callCount(), 0);
  assert.equal(useStore.getState().pendingPayment, null);
  assert.equal(useStore.getState().isPreparing, false);
});
test("preview disabled preserves old image (or empty canvas), submits final-only, and keeps request dimensions", async t => {
  for (const previous of [oldImage, null]) {
    const { client } = setup(t);
    useStore.setState({ preferences: { ...useStore.getState().preferences, streamPreview: false, confirmPaid: true }, selectedBatch: previous ? [previous] : null, selectedImage: previous });
    let finish!: () => void;
    let started!: () => void;
    const ready = new Promise<void>(r => { started = r; });
    t.mock.method(client, "generate", async (_s: GenerationSettings, preview: boolean) => {
      assert.equal(preview, false);
      return { seed: 123, streaming: false, events: (async function* () {
        started(); await new Promise<void>(r => { finish = r; });
        yield { event_type: EventType.FINAL, samp_ix: 0, step_ix: 28, image };
      })() };
    });
    const run = useStore.getState().generate(); await ready;
    assert.equal(useStore.getState().selectedImage, previous);
    assert.equal(useStore.getState().runPreview, false);
    useStore.getState().patchSettings({ width: 1216, height: 832 });
    assert.equal(useStore.getState().runSettings?.width, 832);
    finish(); await run;
    assert.equal(useStore.getState().selectedImage?.seed, 123);
    assert.equal(useStore.getState().selectedImage?.settings.width, 832);
  }
});
test("preview off uses generate-image and removes the stream parameter", async t => {
  const client = new NaiClient(cfg);
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.equal(url, "https://example.invalid/ai/generate-image");
    assert.equal(JSON.parse(String(options.body)).parameters.stream, undefined);
    return Response.json({ images: [{ image: btoa("image bytes") }] });
  });
  const handle = await client.generate(settings(), false);
  assert.equal(handle.streaming, false);
  const events = []; for await (const event of handle.events) events.push(event);
  assert.equal(events.length, 1);
});


test("automatic downloads cover completed samples and download errors do not fail generation", async t => {
  setup(t, { nSamples: 2 });
  useStore.getState().patchPreferences({ autoDownload: true, confirmPaid: false });
  let downloads = 0;
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { configurable: true, value: {
    createElement: () => ({ href: "", download: "", click() { downloads++; } }),
    body: { appendChild() {}, removeChild() {} },
  } });
  t.after(() => { if (previous) Object.defineProperty(globalThis, "document", previous); else Reflect.deleteProperty(globalThis, "document"); });
  t.mock.method(globalThis, "setTimeout", (() => 0) as unknown as typeof setTimeout);
  t.mock.method(URL, "createObjectURL", () => "blob:test");
  await useStore.getState().generate();
  assert.equal(downloads, 2);
  assert.equal(useStore.getState().selectedBatch?.length, 2);
  assert.equal(useStore.getState().lastError, null);
  t.mock.method(URL, "createObjectURL", () => { throw new Error("Download unavailable"); });
  const errors = t.mock.method(toast, "error", () => 0);
  await useStore.getState().generate();
  assert.equal(useStore.getState().selectedBatch?.length, 2);
  assert.equal(useStore.getState().lastError, null);
  assert.equal(errors.mock.calls.length, 1);
});
