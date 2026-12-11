import { Host, EventType, EmotionOptions, bytesToBase64, base64ToBytes, Image, type ImageInput, type MsgpackEvent, type TagSuggestion } from "./protocol";
import { parseImage, prepareDirectorReference } from "./media";
import { activePreciseReferences, preciseReferenceCaption } from "./precise-reference";
import { NaiTransport } from "./transport";
import { throwIfAborted } from "./abort";
import { queryAccount } from "./account";
import { buildPayload } from "./payload";
import { resolveEffortModel } from "./effort";
import { effectiveInpaintingSettings, prepareInpainting } from "./image-input";
import { focusedRequestSettings, prepareFocusedInpainting, resolveFocusedRegion } from "./focused-inpainting";
import { generationPngMetadata } from "./png-metadata";
import { DEFAULT_SETTINGS, type GenerationSettings, type ReferenceImage, type VibeEncoding } from "./types";
import { activeVibes, MAX_VIBES, matchingVibeEncoding, vibeEncoding } from "./vibes";
import { readCachedVibe, vibeCacheKey, vibeFingerprint, writeCachedVibe } from "../db/vibe-cache";
import { isV4Model, isV5Model, migrateSmea, supportsStreaming, type GenerationModel } from "./models";

// ---- Connection config (persisted in localStorage; the token never leaves the browser) ----

export type ConnectionConfig = {
  token: string;
  host: string;
  maxRetries: number;
  baseDelay: number;
};

const KEYS = {
  token: "nya-token",
  host: "nya-host",
  maxRetries: "nya-retry-max",
  baseDelay: "nya-retry-base",
} as const;

export const DEFAULT_CONNECTION: Omit<ConnectionConfig, "token"> = {
  host: Host.WEB,
  maxRetries: 3,
  baseDelay: 2000,
};

export function loadConnection(): ConnectionConfig | null {
  if (typeof localStorage === "undefined") return null;
  const token = localStorage.getItem(KEYS.token);
  if (!token) return null;
  return {
    token,
    host: localStorage.getItem(KEYS.host) || DEFAULT_CONNECTION.host,
    maxRetries: localStorage.getItem(KEYS.maxRetries) === null ? DEFAULT_CONNECTION.maxRetries : Number(localStorage.getItem(KEYS.maxRetries)),
    baseDelay: Number(localStorage.getItem(KEYS.baseDelay)) || DEFAULT_CONNECTION.baseDelay,
  };
}

export function saveConnection(cfg: ConnectionConfig) {
  localStorage.setItem(KEYS.token, cfg.token);
  localStorage.setItem(KEYS.host, cfg.host);
  localStorage.setItem(KEYS.maxRetries, String(cfg.maxRetries));
  localStorage.setItem(KEYS.baseDelay, String(cfg.baseDelay));
}

export function clearConnection() {
  Object.values(KEYS).forEach((k) => localStorage.removeItem(k));
}

// ---- Settings persistence ----
//
// Deliberately hand-rolled rather than zustand's `persist` middleware: the store is created at
// module scope under SSR, and `persist` rehydrates synchronously at creation, so the server HTML
// (defaults) and the first client render (restored) would disagree. Deferring the read into
// `init()` is the same pattern `loadConnection` already uses.

const SETTINGS_KEY = "nya-settings";

/** Reference images are dropped on save — see saveSettings. */
type PersistedSettings = Omit<GenerationSettings, "vibe" | "directorReference" | "imageSource">;

export function loadSettings(): GenerationSettings | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return null;
    // Merged over the defaults so a field added to GenerationSettings later can never come back
    // as undefined from an older stored payload.
    const settings = { ...DEFAULT_SETTINGS, ...migrateSmea(JSON.parse(raw) as Partial<GenerationSettings>) };
    settings.characters = settings.characters.map(c => ({ ...c, id: c.id ?? crypto.randomUUID() }));
    return settings;
  } catch {
    return null;
  }
}

export function saveSettings(s: GenerationSettings) {
  if (typeof localStorage === "undefined") return;
  // `vibe` and `directorReference` each carry a full base64 payload *and* a preview data-URL, so a
  // handful of references blows the ~5MB quota. A QuotaExceededError here would take down
  // persistence of everything else — including the prompt — so dropping them is the correct
  // behaviour rather than a compromise.
  const { vibe: _v, directorReference: _d, imageSource: _i, ...rest } = s;
  const persisted: PersistedSettings = rest;
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(persisted));
  } catch {
    // Persistence the user never asked for must not interrupt them.
  }
}

const UI_KEY = "nya-ui";

export type UIPrefs = { settingsCollapsed: boolean; activeTab: "basic" | "advanced"; galleryOpen: boolean; combinedPrompts: boolean; styleAppend: boolean };

export function loadUIPrefs(): UIPrefs | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(UI_KEY);
    if (!raw) return null;
    const saved = JSON.parse(raw);
    // Old character-tab selections now open the combined prompt section.
    return { settingsCollapsed: !!saved.settingsCollapsed, activeTab: saved.activeTab === "advanced" ? "advanced" : "basic", galleryOpen: !!saved.galleryOpen, combinedPrompts: saved.combinedPrompts === true, styleAppend: saved.styleAppend !== false };
  } catch {
    return null;
  }
}

/**
 * Panel layout and interaction preferences. Notably absent: `focusedIndex` — restoring an open lightbox over an image the
 * user didn't ask to see is hostile — and `showConnect`, which is derived from whether a client exists.
 */
export function saveUIPrefs(p: UIPrefs) {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(UI_KEY, JSON.stringify(p));
  } catch {
    /* non-essential */
  }
}

// ---- Application-owned request layer ----
const randomSeed = () => crypto.getRandomValues(new Uint32Array(1))[0];
export type GenerateHandle = { seed: number; streaming: boolean; events: AsyncGenerator<MsgpackEvent> };

export class NaiClient {
  private readonly transport: NaiTransport;
  private readonly connection: ConnectionConfig;
  private readonly vibes: { key?: string; source: WeakRef<ReferenceImage>; encoding: VibeEncoding }[] = [];
  private activeController?: AbortController;
  constructor(
    cfg: ConnectionConfig,
    private readonly onVibeEncoded?: (ref: ReferenceImage, encoding: VibeEncoding) => void,
    private readonly onVibeCacheFull?: () => void,
  ) {
    this.connection = { ...cfg };
    this.transport = new NaiTransport(this.connection);
  }
  cancelGeneration() { this.activeController?.abort(); }

  async account() {
    return queryAccount(this.connection);
  }
  cachedVibe = (ref: ReferenceImage, model: GenerationModel, key?: string) =>
    this.vibes.find(entry => entry.encoding.model === model &&
      entry.encoding.informationExtracted === ref.informationExtracted &&
      (key ? key === entry.key : entry.source.deref()?.base64 === ref.base64))?.encoding;
  uncachedVibes(s: GenerationSettings) {
    if (s.imageSource?.mode === "infill" || !isV4Model(s.model) || activePreciseReferences(s).length) return 0;
    const missing: ReferenceImage[] = [];
    for (const ref of activeVibes(s)) {
      if (vibeEncoding(ref, s.model) || this.cachedVibe(ref, s.model) || matchingVibeEncoding(ref, s.model, s.vibe)) continue;
      if (!missing.some(other => other.informationExtracted === ref.informationExtracted && other.base64 === ref.base64)) missing.push(ref);
    }
    return missing.length;
  }

  private async encodeVibe(ref: ReferenceImage, model: GenerationModel, signal?: AbortSignal) {
    const hash = await vibeFingerprint(ref);
    const key = hash && vibeCacheKey(hash, model, ref.informationExtracted);
    const load = async () => {
      const cached = this.cachedVibe(ref, model, key);
      if (cached) return cached;
      let data = key ? await readCachedVibe(key) : undefined;
      if (!data) {
        if (signal) throwIfAborted(signal);
        const bytes = await this.transport.request("/ai/encode-vibe", res => res.arrayBuffer(), { image: ref.base64, model, information_extracted: ref.informationExtracted }, signal, "application/octet-stream");
        const encoded = new Uint8Array(bytes);
        data = bytesToBase64(encoded);
        if (!data) throw new Error("The server returned an empty encoded vibe");
        if (key) await writeCachedVibe(key, encoded, this.onVibeCacheFull);
      }
      const encoding = { model, informationExtracted: ref.informationExtracted, data };
      this.vibes.push({ key, source: new WeakRef(ref), encoding });
      // Keep at most 2M base64 characters in the synchronous quote cache.
      let chars = this.vibes.reduce((total, entry) => total + entry.encoding.data.length, 0);
      while (this.vibes.length > 32 || chars > 2 * 1024 * 1024) chars -= this.vibes.shift()!.encoding.data.length;
      return encoding;
    };
    // Two tabs can miss the same entry before either paid request completes.
    return key && globalThis.navigator?.locks
      ? navigator.locks.request(`sakura-vibe/${key}`, signal ? { signal } : {}, load)
      : load();
  }
  async generate(settings: GenerationSettings, preview = true, previewIntervalMs = 0): Promise<GenerateHandle> {
    const seed = settings.seed >= 0 ? settings.seed : randomSeed();
    const controller = new AbortController();
    this.activeController = controller;
    try {
      settings = resolveEffortModel(focusedRequestSettings(await resolveFocusedRegion(settings, controller.signal)));
      buildPayload(settings, seed);
      const focused = await prepareFocusedInpainting(settings, controller.signal);
      const inpainting = focused ?? await prepareInpainting(settings, controller.signal);
      const prepared = inpainting.settings;
      throwIfAborted(controller.signal);
      const payload = buildPayload(prepared, seed);
      const streaming = preview && supportsStreaming(settings.model);
      if (!streaming) delete payload.parameters.stream;
      const events = this.generationEvents(settings, payload, streaming, controller, previewIntervalMs, inpainting.compose);
      return { seed, streaming, events };
    } catch (error) {
      controller.abort();
      if (this.activeController === controller) this.activeController = undefined;
      throw error;
    }
  }

  private async *generationEvents(settings: GenerationSettings, payload: ReturnType<typeof buildPayload>, streaming: boolean, controller: AbortController, previewIntervalMs: number, compose?: (url: string) => Promise<string>): AsyncGenerator<MsgpackEvent> {
    try {
      await this.addReferences(settings, payload.parameters, controller.signal);
      const lastPreview = new Map<number, number>();
      for await (const event of this.transport.generate(payload, streaming, controller.signal)) {
        if (previewIntervalMs && event.event_type === EventType.INTERMEDIATE) {
          const now = performance.now();
          const previous = lastPreview.get(event.samp_ix);
          if (previous !== undefined && now - previous < previewIntervalMs) continue;
          lastPreview.set(event.samp_ix, now);
        }
        const output = compose ? base64ToBytes(await compose(event.image.toDataURL())) : event.image.data;
        const bytes = event.event_type === EventType.FINAL
          ? await generationPngMetadata(output, payload, event.samp_ix, event.image.data, settings.imageSource?.focused)
          : output;
        yield { ...event, image: new Image(bytes) };
      }
    } finally {
      controller.abort();
      if (this.activeController === controller) this.activeController = undefined;
    }
  }

  private async addReferences(s: GenerationSettings, p: Record<string, unknown>, signal?: AbortSignal) {
    s = effectiveInpaintingSettings(s);
    const vibes = activeVibes(s);
    const v5 = isV5Model(s.model);
    const refs = activePreciseReferences(s);
    if (refs.length) {
      p.director_reference_images = await Promise.all(refs.map(r => prepareDirectorReference(r.base64, v5)));
      p.director_reference_descriptions = refs.map(r => ({ caption: { base_caption: preciseReferenceCaption(r, v5), char_captions: [] }, legacy_uc: false }));
      p.director_reference_strength_values = refs.map(r => Math.min(r.strength, v5 ? 5 : 1));
      // Official API stores the inverse of the UI fidelity slider.
      p.director_reference_secondary_strength_values = refs.map(r => v5 ? 0 : 1 - (r.fidelity ?? 1));
      p.director_reference_information_extracted = refs.map(() => 1);
    } else if (vibes.length) {
      if (vibes.length > MAX_VIBES) throw new Error("Use between 1 and 16 Vibe references.");
      // Validate all references before an encoding request can consume Anlas.
      if (vibes.some(ref => !vibeEncoding(ref, s.model) && !ref.base64)) throw new Error("This Vibe has no encoding for the selected model. Switch to a compatible model or upload its original image.");
      const images: string[] = [];
      const available = vibes.filter(ref => ref.encodings?.length);
      for (const ref of vibes) {
        if (!isV4Model(s.model)) { images.push(ref.base64); continue; }
        const stored = vibeEncoding(ref, s.model);
        let encoding = stored ?? matchingVibeEncoding(ref, s.model, available);
        if (encoding && ref.base64) {
          const hash = await vibeFingerprint(ref);
          if (hash) await writeCachedVibe(vibeCacheKey(hash, encoding.model, encoding.informationExtracted), encoding.data, this.onVibeCacheFull);
        }
        encoding ??= await this.encodeVibe(ref, s.model, signal);
        if (!stored) {
          available.push({ ...ref, encodings: [encoding] });
          this.onVibeEncoded?.(ref, encoding);
        }
        images.push(encoding.data);
      }
      p.reference_image_multiple = images;
      p.reference_strength_multiple = vibes.map(r => r.strength);
      if (isV4Model(s.model)) p.normalize_reference_strength_multiple = s.normalizeReferenceStrength ?? false;
      p.reference_information_extracted_multiple = vibes.map(r => r.informationExtracted);
    }
  }

  async suggestTags(prompt: string, model: GenerationModel = DEFAULT_SETTINGS.model): Promise<TagSuggestion[]> {
    const query = new URLSearchParams({ model, prompt, lang: "en" });
    const data = await this.transport.request(`/ai/generate-image/suggest-tags?${query}`, res => res.json()) as { tags?: TagSuggestion[] } | TagSuggestion[];
    return Array.isArray(data) ? data : data.tags ?? [];
  }
  private async augment(img: ImageInput, req_type: string, extra: Record<string, unknown> = {}) {
    const { base64: image, width, height } = await parseImage(img);
    const images = await this.transport.images("/ai/augment-image", { image, width, height, req_type, ...extra });
    return images[images.length - 1];
  }
  lineArt = (img: ImageInput) => this.augment(img, "lineart");
  sketch = (img: ImageInput) => this.augment(img, "sketch");
  backgroundRemoval = (img: ImageInput) => this.augment(img, "bg-removal");
  async backgroundRemovalAll(img: ImageInput) {
    const { base64: image, width, height } = await parseImage(img);
    return this.transport.images("/ai/augment-image", { image, width, height, req_type: "bg-removal" });
  }
  declutter = (img: ImageInput) => this.augment(img, "declutter");
  colorize = (img: ImageInput, prompt = "", defry = 0) => this.augment(img, "colorize", { prompt, defry });
  changeEmotion = (img: ImageInput, emotion: EmotionOptions = EmotionOptions.NEUTRAL, prompt = "", level = 0) => this.augment(img, "emotion", { prompt: `${emotion};;${prompt}`, defry: level });
  async upscale(img: ImageInput) {
    const { base64: image, width, height } = await parseImage(img);
    if (width * height > 3145728) throw new Error("Upscale input must not exceed 3,145,728 pixels");
    const form = new FormData();
    form.append("request", new Blob([JSON.stringify({ image: "image", model: "nai-diffusion-5-curated", declared_blur_sigma: 0 })], { type:"application/json" }));
    form.append("image", new Blob([new Uint8Array(base64ToBytes(image))], { type:"image/png" }), "image.png");
    return (await this.transport.images("/ai/upscale", form))[0];
  }
  async enhance(img: ImageInput, settings: GenerationSettings = DEFAULT_SETTINGS) {
    const parsed = await parseImage(img);
    const seed = settings.seed >= 0 ? settings.seed : randomSeed();
    const effective = resolveEffortModel({ ...settings, width: parsed.width, height: parsed.height, nSamples: 1,
      imageSource: { dataUrl: parsed.base64, width: parsed.width, height: parsed.height,
        mode: "img2img", tool: "enhance", strength: 0.2, noise: 0, inpaintStrength: 1 },
    });
    const payload = buildPayload(effective, seed);
    delete payload.parameters.stream;
    Object.assign(payload.parameters, { image: parsed.base64, strength: 0.2, noise: 0, extra_noise_seed: seed, add_original_image: false });
    await this.addReferences(effective, payload.parameters);
    const images = await this.transport.images("/ai/generate-image", payload);
    return Promise.all(images.map(async (image, index) => new Image(await generationPngMetadata(image.data, payload, index))));
  }
}
export { EventType, parseImage };
export type { Image, MsgpackEvent };
export async function parseReference(file: File | Blob) {
  return parseImage(file, { thumbnail: true });
}
