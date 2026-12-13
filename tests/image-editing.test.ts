import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SETTINGS, type GenerationSettings, type ImageSource } from "../lib/nai/types";
import { buildPayload } from "../lib/nai/payload";
import { estimateCost, augmentCost, upscaleCost } from "../lib/nai/cost";
import { Model } from "../lib/nai/protocol";
import { floodFill, opaqueMask } from "../lib/canvas-tools";
import { saveSettings, NaiClient } from "../lib/nai/client";
import { generationSize, V5_CURATED, V5_FULL, V5_FULL_MEDIUM } from "../lib/nai/models";
import { quantizePalette } from "../lib/pixel-snap";
import { imageToolSettings, activeGenerationSettings, enhanceFactors, enhancePrompt, imageToolOutputSize, imageToolBillingSize, ENHANCE_LEVELS, type Enhancement } from "../lib/nai/image-tools";
import { focusedRequestSize, charactersInFocusedRegion } from "../lib/nai/focused-inpainting";
import { resizeFrame, frameMask, zoomAt, focusedCrop } from "../lib/editor-geometry";
import { recipeFromNovelAIMetadata } from "../lib/nai/import-recipe";
import { prepareImageInput } from "../lib/nai/image-input";
import { isGenerationSize, MAX_GENERATION_DIMENSION } from "../lib/nai/dimensions";
import { compositeInpainting, requestInpaintingMask } from "../lib/nai/inpainting-composite";

test("outpainting restores source pixels even when the upstream redraws the entire canvas", () => {
  const base = new Uint8ClampedArray([12,34,56,255, 0,0,0,0, 78,90,12,128]);
  const generated = new Uint8ClampedArray([255,0,0,255, 20,200,40,255, 255,0,0,255]);
  const mask = new Uint8ClampedArray([0,0,0,255, 255,255,255,255, 0,0,0,255]);
  const result = compositeInpainting(base, generated, mask);
  assert.deepEqual([...result], [12,34,56,255, 20,200,40,255, 78,90,12,128]);
  assert.deepEqual([...base], [12,34,56,255, 0,0,0,0, 78,90,12,128]);
  assert.throws(() => compositeInpainting(base, generated.slice(4), mask), /dimensions/);
});

test("the wire mask stays opaque and aligns white expansion pixels to the latent grid", () => {
  const mask = new Uint8ClampedArray(16 * 16 * 4);
  for (let i = 0; i < mask.length; i += 4) { mask[i + 3] = 255; if ((i / 4) % 16 >= 8) mask[i] = 255; }
  const wire = requestInpaintingMask(mask, 16, 16);
  for (let i = 0; i < wire.length; i += 4) {
    assert.equal(wire[i], (i / 4) % 16 >= 8 ? 255 : 0);
    assert.equal(wire[i + 1], wire[i]); assert.equal(wire[i + 2], wire[i]); assert.equal(wire[i + 3], 255);
  }
  assert.throws(() => requestInpaintingMask(new Uint8ClampedArray(16 * 16 * 4), 16, 16), /too small/);
});

const source: ImageSource = { dataUrl:"data:image/png;base64,c291cmNl", width:832, height:1216, mode:"img2img", strength:0.7, noise:0, inpaintStrength:1 };
test("enhancement follows the current sidebar recipe and keeps its own source, size, batch and seed", () => {
  const selected = { dataUrl: source.dataUrl, settings: { ...DEFAULT_SETTINGS, prompt: "old prompt", steps: 28, seed: 17 } };
  const current = { ...DEFAULT_SETTINGS, model: Model.V4_5, prompt: "edited prompt", negativePrompt: "edited negative", steps: 23, scale: 7, cfgRescale: 0.4, sampler: "k_dpmpp_2m" as typeof DEFAULT_SETTINGS.sampler, nSamples: 3, seed: 123,
    characters: [{ prompt: "girl, red coat", uc: "blue", center: { x: 0.2, y: 0.7 }, enabled: true }],
    directorReference: [{ base64: "reference", preview: "", strength: 0.7, informationExtracted: 1 }], imageSource: { ...source, mode: "infill" as const, mask: "dormant mask" } };
  const enhancement: Enhancement = { source: selected, factor: 1.5, magnitude: 1, ...ENHANCE_LEVELS[0], advanced: false };
  const s = activeGenerationSettings(current, enhancement), p = buildPayload(s, 42);
  assert.equal(s.model, Model.V4_5); assert.match(s.prompt, /^edited prompt/);
  assert.equal(s.negativePrompt, current.negativePrompt); assert.equal(s.steps, 23); assert.equal(s.scale, 7); assert.equal(s.cfgRescale, 0.4);
  assert.equal(s.sampler, current.sampler); assert.deepEqual(s.characters, current.characters); assert.deepEqual(s.directorReference, current.directorReference);
  assert.equal(p.action, "img2img"); assert.equal(p.parameters.mask, undefined); assert.equal(p.parameters.image, "c291cmNl");
  assert.equal(p.parameters.strength, 0.2); assert.equal(p.parameters.noise, 0); assert.equal(s.nSamples, 1); assert.equal(s.seed, -1);
  // The website computes 1248 × 1824 and rounds it to multiples of 64 before sending.
  assert.deepEqual([p.parameters.width, p.parameters.height], [1280, 1856]);
  assert.equal(current.prompt, "edited prompt"); assert.equal(selected.settings.prompt, "old prompt");
  assert.equal(activeGenerationSettings(current, null), current);
});
test("official magnitude values, ordinary enhancement and Max use their actual billed canvas", () => {
  assert.deepEqual(ENHANCE_LEVELS.map(s => [s.strength, s.noise]), [[0.2,0],[0.4,0],[0.5,0],[0.6,0],[0.7,0.1]]);
  const selected = { dataUrl: source.dataUrl, settings: { ...DEFAULT_SETTINGS, steps: 28 } };
  const opus = { tier: 3, active: true, anlas: 1000, usage: { percent: 50, isNegative: false } };
  const prices = [1, 1.5, "max"].map(factor => {
    const s = imageToolSettings(selected, "enhance", { factor: factor as 1 | 1.5 | "max", strength: 0.2 });
    return [estimateCost(s, null).total, estimateCost(s, opus).total];
  });
  assert.deepEqual(prices, [[6,0],[14,14],[18,18]]);
  const s = imageToolSettings(selected, "enhance", { factor: "max", strength: 0.2 });
  assert.deepEqual([s.width,s.height],[832,1216]);
  assert.deepEqual(imageToolOutputSize(s), { width: 1467, height: 2144 });
  assert.deepEqual(imageToolBillingSize(s), { width: 1440, height: 2144 });
  assert.equal(buildPayload(s,42).parameters.upscaled_enhance, true);
  assert.equal(s.prompt, DEFAULT_SETTINGS.prompt);
  // The website bills Max on 1440 × 2144 (2× on a 16 px grid, fitted to 3 MP on a 32 px grid), not 1467 × 2144.
  assert.equal(estimateCost({...s,steps:23},opus).total,15);
  assert.equal(estimateCost({...s,steps:50,imageSource:{...s.imageSource!,strength:0.99}},opus).valid,false);
  const normal = imageToolSettings(selected,"enhance",{factor:1});
  assert.equal(buildPayload(normal,42).parameters.upscaled_enhance,undefined);
  assert.equal(estimateCost(normal,{...opus,usage:{percent:0,isNegative:true}}).total,15);
  assert.throws(()=>buildPayload({...s,model:Model.V4_5},42),/Max enhancement/);
});
test("Max tracks the active model and unavailable scale selections fall back before pricing or submission", () => {
  const selected = { dataUrl: source.dataUrl, settings: DEFAULT_SETTINGS };
  assert.deepEqual(enhanceFactors(selected,DEFAULT_SETTINGS.model),["max",1.5,1]);
  assert.deepEqual(enhanceFactors(selected,Model.V4_5),[1.5,1]);
  const e: Enhancement = { source:selected,factor:"max",magnitude:3,...ENHANCE_LEVELS[2],advanced:false };
  const legacy = activeGenerationSettings({...DEFAULT_SETTINGS,model:Model.V4_5},e);
  assert.equal(legacy.imageSource?.upscaledEnhance,undefined); assert.deepEqual([legacy.width,legacy.height],[1280,1856]);
  assert.deepEqual(enhanceFactors({...selected,settings:{...DEFAULT_SETTINGS,width:1600,height:1600}},DEFAULT_SETTINGS.model),[1]);
  assert.deepEqual(enhanceFactors({...selected,settings:{...DEFAULT_SETTINGS,width:768,height:1024}},DEFAULT_SETTINGS.model),["max",2,1.5,1]);
});
test("enhancement tags stay outside manual rendered text and are not duplicated", () => {
  assert.equal(enhancePrompt("cat, text: Hello"),"cat, -2::upscaled, blurry::,, text: Hello");
  assert.equal(enhancePrompt("cat, text:: Hello"),"cat, text:: Hello, -2::upscaled, blurry::,");
  const prompt=enhancePrompt("cat"); assert.equal(enhancePrompt(prompt),prompt);
});
test("image toolbar prices and submitted variations use the selected image and the same parameters", () => {
  const selected = { dataUrl: source.dataUrl, settings: { ...DEFAULT_SETTINGS, steps: 28, prompt: "selected prompt", seed: 19 } };
  const variants = imageToolSettings(selected, "variations", { factor: 2, strength: 0.51, noise: 0.2 });
  const account = { tier: 3, active: true, anlas: 1000, usage: { percent: 50, isNegative: false } };
  assert.equal(estimateCost(variants, account).total, 32);
  assert.equal(upscaleCost(selected.settings.width, selected.settings.height), 1);
  const payload = buildPayload(variants, 23);
  assert.equal(payload.action, "img2img");
  assert.equal(payload.parameters.n_samples, 3);
  assert.equal(payload.parameters.strength, 0.51);
  assert.equal(payload.parameters.noise, 0.2);
  assert.equal(payload.parameters.width, selected.settings.width);
  assert.equal(payload.parameters.height, selected.settings.height);
  assert.equal(selected.settings.seed, 19);
  const defaults = imageToolSettings(selected, "variations");
  assert.deepEqual([defaults.imageSource?.strength, defaults.imageSource?.noise], [0.8, 0.1]);
  assert.equal(estimateCost(defaults, account).total, 48);
});
test("variations replace saved references with the current panel and apply model capabilities", () => {
  const old = { base64: "saved", preview: "", strength: 0.6, informationExtracted: 1 };
  const vibe = { ...old, base64: "current" };
  const director = { ...old, base64: "director", referenceType: "character" as const };
  const sourceSettings = { ...DEFAULT_SETTINGS, prompt: "original prompt", steps: 23, directorReference: [old], vibe: [old] };
  const v4 = { dataUrl: source.dataUrl, settings: { ...sourceSettings, model: Model.V4_5 } };
  const panel = { ...DEFAULT_SETTINGS, prompt: "current draft", vibe: Array(6).fill(vibe), normalizeReferenceStrength: true };
  const vibesOnly = imageToolSettings(v4, "variations", { settings: panel });
  assert.equal(vibesOnly.prompt, sourceSettings.prompt);
  assert.deepEqual(vibesOnly.vibe, panel.vibe);
  assert.deepEqual(vibesOnly.directorReference, []);
  assert.equal(vibesOnly.normalizeReferenceStrength, true);
  const vibeCost = estimateCost(vibesOnly, null, 1);
  assert.deepEqual([vibeCost.references, vibeCost.encoding], [12, 2]);
  const panelWithDirector = { ...panel, directorReference: [director] };
  const precise = imageToolSettings(v4, "variations", { settings: panelWithDirector });
  assert.deepEqual(precise.directorReference, [director]);
  assert.deepEqual(precise.vibe, []);
  assert.equal(estimateCost(precise, null).references, 15);

  const medium = { ...v4, settings: { ...sourceSettings, model: V5_FULL_MEDIUM as typeof V5_FULL_MEDIUM } };
  const mediumVariations = imageToolSettings(medium, "variations", { settings: panel });
  assert.equal(buildPayload(mediumVariations, 1).parameters.steps, 14);
  assert.deepEqual(mediumVariations.vibe, []);
  const highVariations = imageToolSettings(medium, "variations", { settings: panelWithDirector });
  const body = buildPayload(highVariations, 1);
  assert.equal(body.model, V5_FULL);
  assert.equal(body.parameters.steps, 23);
  assert.equal(estimateCost(highVariations, null).references, 15);
  const v3 = imageToolSettings({ ...v4, settings: { ...v4.settings, model: Model.V3 } }, "variations", { settings: panelWithDirector });
  assert.deepEqual(v3.directorReference, []);
  assert.deepEqual(v3.vibe, panel.vibe);
});

test("processed images fit the generation grid and dedicated upscale has four price buckets", () => {
  for(const [w,h] of [[416,608],[4096,4096],[3328,4864],[100,4000]]){
    const s=generationSize(w,h);assert.ok(isGenerationSize(s.width,s.height));
  }
  assert.deepEqual([1048576,1747627,2446678,3145728].map(n=>upscaleCost(n,1)),[1,2,3,4]);
  assert.equal(upscaleCost(2048,2048),null);
  assert.equal(augmentCost(512,512,true,null),65);
  assert.equal(augmentCost(512,512,false,null),20);
});
test("pixel-art palette reduction preserves alpha and limits opaque colors", () => {
  const data=new Uint8ClampedArray([255,0,0,255, 250,0,0,255, 0,0,255,255, 0,0,250,128, 20,20,20,0]);
  quantizePalette(data,2);
  assert.equal(data[15],128);assert.equal(data[19],0);
  const colors=new Set();for(let i=0;i<16;i+=4)colors.add([...data.slice(i,i+3)].join(","));
  assert.equal(colors.size,2);
});
test("V5 image2image uses observed official action, independent noise seed and explicit image bytes", () => {
  const p = buildPayload({...DEFAULT_SETTINGS, imageSource:source}, 100);
  assert.equal(p.action,"img2img"); assert.equal(p.model,"nai-diffusion-5-full");
  assert.equal(p.parameters.image,"c291cmNl"); assert.equal(p.parameters.strength,0.7);
  assert.equal(p.parameters.extra_noise_seed,99); assert.equal(p.parameters.mask,undefined);
  assert.equal(p.parameters.color_correct,false); assert.equal(p.parameters.add_original_image,true);
});
test("inpainting uses matching canvas/mask, dedicated model, and rejects incomplete masks before network I/O", () => {
  const imageSource = {...source, mode:"infill" as const, mask:"data:image/png;base64,bWFzaw=="};
  const p = buildPayload({...DEFAULT_SETTINGS,imageSource},0);
  assert.equal(p.action,"infill"); assert.equal(p.model,"nai-diffusion-5-full-inpainting");
  assert.equal(p.parameters.mask,"bWFzaw=="); assert.equal(p.parameters.inpaintImg2ImgStrength,1);
  assert.equal(p.parameters.add_original_image,false); assert.equal(p.parameters.extra_noise_seed,4294967295);
  assert.throws(()=>buildPayload({...DEFAULT_SETTINGS,imageSource:{...imageSource,mask:undefined}},0),/mask/);
  const resized = buildPayload({...DEFAULT_SETTINGS,width:1024,height:1024,imageSource},0);
  assert.deepEqual([resized.parameters.width,resized.parameters.height],[1024,1024]);
  assert.equal(estimateCost({...DEFAULT_SETTINGS, steps: 28,width:1024,height:1024,imageSource},null).total,30);
  assert.equal(estimateCost({...DEFAULT_SETTINGS, steps: 28,width:1536,height:1536,imageSource},null).total,68);
  assert.throws(()=>buildPayload({...DEFAULT_SETTINGS,imageSource:{...source,strength:NaN}},0),/strength/);
});

test("inpainting selects the official model ID for each generation model", () => {
  const imageSource = { ...source, mode: "infill" as const, mask: "data:image/png;base64,bWFzaw==" };
  for (const [model, expected] of [
    [Model.V3, "nai-diffusion-3-inpainting"],
    [Model.FURRY, "nai-diffusion-furry-3-inpainting"],
    [Model.V4, "nai-diffusion-4-full-inpainting"],
    [Model.V4_CUR, "nai-diffusion-4-curated-inpainting"],
    [Model.V4_5, "nai-diffusion-4-5-full-inpainting"],
    [Model.V4_5_CUR, "nai-diffusion-4-5-curated-inpainting"],
    [V5_FULL, "nai-diffusion-5-full-inpainting"],
    [V5_FULL_MEDIUM, "nai-diffusion-5-full-medium-inpainting"],
    [V5_CURATED, "nai-diffusion-4-5-curated-inpainting"],
  ] as const) {
    assert.equal(buildPayload({ ...DEFAULT_SETTINGS, model, imageSource }, 17).model, expected);
    assert.equal(buildPayload({ ...DEFAULT_SETTINGS, model, imageSource: source }, 17).model, model);
    assert.equal(buildPayload({ ...DEFAULT_SETTINGS, model }, 17).model, model);
  }
});

test("V5 Curated inpainting uses the V4.5 payload and pricing even with exhausted V5 stamina", () => {
  const settings: GenerationSettings = {
    ...DEFAULT_SETTINGS, model: V5_CURATED, steps: 28, transparentBackground: true,
    imageSource: { ...source, mode: "infill", focused: true, mask: "data:image/png;base64,bWFzaw==" },
  };
  const v45 = { ...settings, model: Model.V4_5_CUR };
  assert.deepEqual(buildPayload(settings, 17), buildPayload(v45, 17));
  const opus = { tier: 3, active: true, anlas: 1000, usage: { percent: 0, isNegative: true } };
  assert.deepEqual(estimateCost(settings, opus), estimateCost(v45, opus));
  assert.equal(estimateCost(settings, opus).total, 0);
  assert.equal(estimateCost(settings, opus).usesAllowance, false);
  assert.equal(settings.model, V5_CURATED);
});

test("zoom anchors the pixel under an off-center pointer, so top and bottom details stay reachable", () => {
  const p = { x: 120, y: -200 }, pan = { x: 30, y: 40 };
  const next = zoomAt(pan,p,2);
  assert.deepEqual(next,{x:-60,y:280});
  assert.deepEqual({x:(p.x-next.x)/2,y:(p.y-next.y)/2},{x:p.x-pan.x,y:p.y-pan.y});
});

test("all crop/expand handles snap to the model grid, hold the opposite edges and enforce pixel limits", () => {
  const f={x:0,y:0,width:832,height:1216};
  assert.deepEqual(resizeFrame(f,"w",-130,0),{x:-128,y:0,width:960,height:1216});
  assert.deepEqual(resizeFrame(f,"n",0,129),{x:0,y:128,width:832,height:1088});
  for(const handle of ["n","s","e","w","ne","nw","se","sw"] as const) for(const d of [-10000,-64,64,10000]) {
    const r=resizeFrame(f,handle,d,d);
    assert.ok(isGenerationSize(r.width,r.height));
    assert.equal(r.width%64,0);assert.equal(r.height%64,0);
    if(handle.includes("w"))assert.equal(r.x+r.width,832);
    if(handle.includes("n"))assert.equal(r.y+r.height,1216);
  }
});

test("long outpaint canvases survive resizing, reopening, request building and recipe import", () => {
  const wide=resizeFrame({x:0,y:0,width:1024,height:768},"w",-3072,0);
  const tall=resizeFrame({x:0,y:0,width:768,height:1024},"n",0,-3072);
  assert.deepEqual(wide,{x:-3072,y:0,width:4096,height:768});
  assert.deepEqual(tall,{x:0,y:-3072,width:768,height:4096});
  assert.equal(resizeFrame(wide,"e",64,0).width,4096);
  assert.equal(resizeFrame(tall,"s",0,64).height,4096);
  for (const [width,height] of [[wide.width,wide.height],[tall.width,tall.height],[MAX_GENERATION_DIMENSION,64],[64,MAX_GENERATION_DIMENSION]]) {
    assert.deepEqual(generationSize(width,height),{width,height});
    for (const model of [Model.V4_5,DEFAULT_SETTINGS.model]) {
      const settings={...DEFAULT_SETTINGS,model,width,height,nSamples:1,imageSource:{...source,width,height,mode:"infill" as const,mask:"data:image/png;base64,bWFzaw=="}};
      const payload=buildPayload(settings,1);
      assert.equal(payload.action,"infill");
      assert.equal(payload.parameters.width,width);assert.equal(payload.parameters.height,height);
      assert.equal(payload.parameters.mask,"bWFzaw==");
      assert.equal(estimateCost(settings,null).total,estimateCost({...settings,width:2048,height:1536},null).total);
    }
    const recipe=recipeFromNovelAIMetadata([{keyword:"Comment",text:JSON.stringify({prompt:"long canvas",width,height})}],{width,height});
    assert.equal(recipe.settings.width,width);assert.equal(recipe.settings.height,height);
  }
  // The separate Enhance tool retains its existing edge limit and available factors.
  const enhanced={dataUrl:"test",settings:{...DEFAULT_SETTINGS,width:4096,height:768}};
  assert.ok(enhanceFactors(enhanced,Model.V4_5).includes(1));
  assert.deepEqual(imageToolSettings(enhanced,"enhance",{factor:1}).width,4096);
  for (const [width,height] of [[4160,768],[768,4160],[4097,64],[0,1024],[NaN,64],[Infinity,64]]) {
    assert.equal(isGenerationSize(width,height),false);
    for (const model of [Model.V4_5,DEFAULT_SETTINGS.model])
      assert.throws(()=>buildPayload({...DEFAULT_SETTINGS,model,width,height},1),/dimensions/);
  }
});

test("long expansion keeps the original region unmasked and selects the added strip", () => {
  const pixels=new Uint8ClampedArray(1024*64*4);
  const expanded=frameMask(pixels,1024,64,{x:-3072,y:0,width:4096,height:64});
  for(let y=0;y<64;y++) for(let x=0;x<4096;x++)
    assert.equal(expanded[(y*4096+x)*4+3],x<3072?255:0);
});

test("expansion masks new empty pixels and moves existing strokes; cropping never selects preserved pixels", () => {
  const pixels = new Uint8ClampedArray(3*2*4);pixels[7]=255;
  const expanded=frameMask(pixels,3,2,{x:-1,y:-1,width:5,height:4});
  const selected=(x:number,y:number)=>expanded[(y*5+x)*4+3]>0;
  assert.equal(selected(0,0),true);assert.equal(selected(4,3),true);
  assert.equal(selected(1,1),false);assert.equal(selected(2,1),true);assert.equal(selected(3,2),false);
  const cropped=frameMask(pixels,3,2,{x:1,y:0,width:2,height:2});
  assert.deepEqual([...cropped.slice(0,8)],[255,70,160,255,0,0,0,0]);
});

test("V4.5 Variety+ sends the model-specific sigma at the actual request size and adds no Anlas", () => {
  for(const model of [Model.V4_5,Model.V4_5_CUR]) {
    const plain={...DEFAULT_SETTINGS,model},on={...plain,varietyPlus:true};
    assert.equal(buildPayload(plain,1).parameters.skip_cfg_above_sigma,undefined);
    assert.equal(buildPayload(on,1).parameters.skip_cfg_above_sigma,58);
    assert.equal(buildPayload({...on,width:1024,height:1024},1).parameters.skip_cfg_above_sigma,58*Math.sqrt(1048576/(832*1216)));
    assert.equal(estimateCost(on,null).total,estimateCost(plain,null).total);
  }
  assert.equal(buildPayload({...DEFAULT_SETTINGS,varietyPlus:true},1).parameters.skip_cfg_above_sigma,undefined);
  const imported=recipeFromNovelAIMetadata([{keyword:"Comment",text:JSON.stringify({prompt:"cat",skip_cfg_above_sigma:58})}],{width:832,height:1216});
  assert.equal(imported.settings.varietyPlus,true);
});

test("dedicated upscale prices small sources at one Anlas", () => {
  assert.equal(upscaleCost(448, 768), 1);
  assert.equal(upscaleCost(640, 640), 1);
});

test("focused inpainting uses the padded mask grid, scales small regions and keeps large regions", () => {
  const mask = new Uint8ClampedArray(512 * 768 * 4);
  for (let y = 100; y < 120; y++) for (let x = 200; x < 240; x++) mask.fill(255, (y * 512 + x) * 4, (y * 512 + x) * 4 + 4);
  const crop = focusedCrop(mask, 512, 768)!;
  assert.deepEqual(crop, { x: 104, y: 0, width: 232, height: 216 });
  assert.equal(focusedCrop(new Uint8ClampedArray(64 * 64 * 4), 64, 64), null);
  assert.deepEqual(focusedRequestSize(crop.width, crop.height), { width: 1024, height: 960 });
  assert.deepEqual(focusedRequestSize(1024, 824), { width: 1024, height: 832 });
  assert.deepEqual(focusedRequestSize(1024, 816), { width: 1088, height: 896 });
  const characters = [
    { prompt: "inside", uc: "", center: { x: 220 / 512, y: 108 / 768 }, enabled: true },
    { prompt: "outside", uc: "", center: { x: 0, y: 1 }, enabled: true },
  ];
  assert.deepEqual(charactersInFocusedRegion(characters, { width: 512, height: 768 }, crop).map(c => c.center),
    [{ x: 0.5, y: 0.5 }, { x: 0, y: 1 }]);

  const s = { ...DEFAULT_SETTINGS, model: Model.V4_5, width: 1536, height: 1536,
    imageSource: { ...source, mode: "infill" as const, mask: "test", focused: true, focusedRegion: crop, inpaintStrength: 0.6 } };
  assert.deepEqual(imageToolOutputSize(s), { width: 832, height: 1216 });
  const p = buildPayload(s, 1).parameters;
  assert.deepEqual([p.width, p.height], [1024, 960]);
  assert.deepEqual(p.img2img, { strength: 0.6, color_correct: true });
  assert.deepEqual(estimateCost(s, null), estimateCost({ ...s, width: 1024, height: 960, imageSource: { ...s.imageSource, focused: false } }, null));
});

test("canceling image preparation rejects before decoding or making a paid request", async () => {
  const controller=new AbortController();controller.abort();
  await assert.rejects(prepareImageInput({...DEFAULT_SETTINGS,imageSource:{...source,mode:"infill",mask:"test"}},controller.signal),{name:"AbortError"});
});
test("image strength is applied after rounded step cost, and inpainting never charges dormant references", () => {
  assert.equal(estimateCost({...DEFAULT_SETTINGS, steps: 28,imageSource:source},null).total,21);
  assert.equal(estimateCost({...DEFAULT_SETTINGS, steps: 28,imageSource:{...source,strength:0.51}},null).total,16);
  const imageSource={...source,mode:"infill" as const,mask:"test",inpaintStrength:0.5};
  const s={...DEFAULT_SETTINGS, steps: 28,model:Model.V4_5,imageSource,vibe:Array(8).fill({base64:"a",preview:"",strength:1,informationExtracted:1})};
  assert.equal(estimateCost(s,null,8).total,10);
  assert.equal(new NaiClient({host:"https://example.invalid",token:"test",maxRetries:0,baseDelay:0}).uncachedVibes(s),0);
});
test("V4.5 and V5 Curated inpainting price active precise references like text-to-image, while V5 Full/Medium ignore them", () => {
  const standard = { tier: 1, active: true, anlas: 1000, usage: null };
  const opus = { tier: 3, active: true, anlas: 1000, usage: { percent: 50, isNegative: false } };
  const ref = { base64: "ref", preview: "", strength: 1, informationExtracted: 1 };
  const outfit = { ...ref, referenceType: "costume" as const };
  const infill = { ...source, mode: "infill" as const, mask: "data:image/png;base64,bWFzaw==", inpaintStrength: 1 };

  for (const model of [Model.V4_5, Model.V4_5_CUR, V5_CURATED] as const) {
    const base: GenerationSettings = { ...DEFAULT_SETTINGS, model, width: 832, height: 1216, steps: 23, nSamples: 1, imageSource: infill };
    const price = (patch: Partial<GenerationSettings> = {}) =>
      [standard, opus].map(account => estimateCost({ ...base, ...patch }, account).total);
    assert.deepEqual(price(), [17, 0]);
    assert.deepEqual(price({ directorReference: [ref] }), [22, 5]);
    assert.deepEqual(price({ directorReference: [ref, outfit] }), [22, 5]);
    assert.deepEqual(price({ nSamples: 2, directorReference: [ref, ref] }), [54, 37]);
    assert.deepEqual(price({ nSamples: 2, directorReference: [ref, ref], imageSource: { ...infill, inpaintStrength: 0.5 } }), [38, 29]);
  }
  const exhaustedOpus = { ...opus, usage: { percent: 0, isNegative: true } };
  const v5Curated = estimateCost({ ...DEFAULT_SETTINGS, model: V5_CURATED, steps: 23, imageSource: infill, directorReference: [ref] }, exhaustedOpus);
  assert.equal(v5Curated.total, 5); assert.equal(v5Curated.usesAllowance, false);

  for (const model of [V5_FULL, V5_FULL_MEDIUM] as const) {
    const plain = { ...DEFAULT_SETTINGS, model, steps: 23, imageSource: infill };
    assert.equal(estimateCost({ ...plain, directorReference: [ref, ref] }, standard).total, estimateCost(plain, standard).total);
    assert.equal(estimateCost({ ...plain, directorReference: [ref, ref] }, opus).total, estimateCost(plain, opus).total);
  }
});
test("Furry mode adds exactly one dataset prefix, leaving the saved prompt untouched", () => {
  const s={...DEFAULT_SETTINGS,promptMode:"furry" as const,prompt:"fox"};
  assert.match(buildPayload(s,1).input,/^fur dataset, fox/); assert.equal(s.prompt,"fox");
  assert.equal(buildPayload({...s,prompt:"fur dataset, fox"},1).input,buildPayload(s,1).input);
});
test("flood fill stays contiguous and mask export preserves brush coverage on opaque black", () => {
  const pixels=new Uint8ClampedArray([0,0,0,0, 255,0,0,255, 0,0,0,0, 0,0,0,0, 255,0,0,255, 0,0,0,0]);
  floodFill(pixels,3,2,0,0,[0,255,0,255]);
  assert.deepEqual([...pixels.slice(0,4)],[0,255,0,255]);assert.deepEqual([...pixels.slice(12,16)],[0,255,0,255]);
  assert.equal(pixels[11],0); assert.equal(pixels[23],0);
  assert.deepEqual([...opaqueMask(new Uint8ClampedArray([3,4,5,0, 3,4,5,20]))],[0,0,0,255,20,20,20,255]);
});
test("draft persistence excludes large base images and masks", t => {
  let saved="";
  const old=Object.getOwnPropertyDescriptor(globalThis,"localStorage");
  Object.defineProperty(globalThis,"localStorage",{configurable:true,value:{setItem:(_key:string,v:string)=>{saved=v;}}});
  t.after(()=>{if(old)Object.defineProperty(globalThis,"localStorage",old);else Reflect.deleteProperty(globalThis,"localStorage");});
  saveSettings({...DEFAULT_SETTINGS,prompt:"preserve",imageSource:source});
  const data=JSON.parse(saved);assert.equal(data.prompt,"preserve");assert.equal(data.imageSource,undefined);
});
