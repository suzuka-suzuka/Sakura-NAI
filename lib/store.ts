"use client";
import { effectiveEffortSettings, resolveEffortModel } from "@/lib/nai/effort";

import { translateUI } from "@/lib/i18n";
import { downloadGeneratedImages } from "@/lib/image-actions";
import { pixelSnap } from "@/lib/pixel-snap";
import { readImageDimensions } from "@/lib/nai/image-decode";
import { base64ToBytes, Image as NaiImage } from "@/lib/nai/protocol";
import { buildPayload } from "@/lib/nai/payload";
import { focusedRequestSettings, resolveFocusedRegion } from "@/lib/nai/focused-inpainting";
import { effectiveInpaintingSettings } from "@/lib/nai/image-input";
import { DEFAULT_PREFERENCES, loadGenerationPreferences, saveGenerationPreferences, estimateCost, GENERATION_TOO_LONG, augmentCost, uncachedVibeCount, upscaleCost, type AccountInfo, type GenerationPreferences } from "@/lib/nai/cost";
import { create } from "zustand";
import { AccountQueryError } from "@/lib/nai/account";
import { toast } from "sonner";
import {
  NaiClient,
  EventType,
  loadConnection,
  saveConnection,
  clearConnection,
  loadSettings,
  saveSettings,
  loadUIPrefs,
  saveUIPrefs,
  type ConnectionConfig,
} from "@/lib/nai/client";
import { DEFAULT_SETTINGS, type GenerationSettings, type ReferenceImage, type CharacterSetting } from "@/lib/nai/types";
import { supportsStreaming, isV4Model, isV5Model, maxSamples, migrateSmea } from "@/lib/nai/models";
import { CHARACTER_STARTERS, type CharacterKind } from "@/lib/nai/characters";
import { activeGenerationSettings, enhanceFactors, ENHANCE_LEVELS, imageToolOutputSize, type Enhancement } from "@/lib/nai/image-tools";
import type { EmotionOptions, Image } from "@/lib/nai/protocol";
import type { ImageImportCandidate } from "@/lib/recipe-import";
import type { StyleImportCandidate } from "@/lib/style-import";
import type { StylePreset } from "@/lib/style-presets";
import { loadStyleLibrary, saveStyleLibrary, loadReferenceSession, saveReferenceSession } from "@/lib/db/style-library";
import { backfillVibeCache, restoreCachedVibes } from "@/lib/db/vibe-cache";
import { isQuotaExceeded } from "@/lib/db/storage-quota";
import { rememberEncoding, vibeEncoding, MAX_VIBES } from "@/lib/nai/vibes";
import { isCompactLayout } from "@/lib/use-compact-layout";
import {
  GALLERY_PAGE_SIZE,
  loadImages,
  saveImages,
  getGalleryReport,
  getExportImage,
  type GalleryReport,
  deleteImage as dbDelete,
  clearImages,
  type GalleryImage,
} from "@/lib/db/gallery";

export type SettingsTab = "basic" | "advanced";

// History entries carry the full image and any input references in its recipe.
const COMPACT_HISTORY_SIZE = 8;
const historyPageSize = () => isCompactLayout() ? COMPACT_HISTORY_SIZE : GALLERY_PAGE_SIZE;

type RestoreSettingsOptions = {
  message?: string;
  /** A stable id lets rapid gallery browsing update one Undo toast instead of stacking many. */
  toastId?: string;
};

export type StreamTile = {
  sampleIndex: number;
  dataUrl: string | null;
  stepIndex: number;
  progress: number; // 0..1
  status: "initializing" | "generating" | "done";
};

type ReferenceField = "vibe" | "directorReference";

export type DirectorKind =
  | "lineArt"
  | "sketch"
  | "backgroundRemoval"
  | "declutter"
  | "colorize"
  | "emotion"
  | "upscale"
  | "pixelSnap"
  | "enhance";

export type DirectorOpts = { prompt?: string; defry?: number; emotion?: EmotionOptions; level?: number; source?: GalleryImage; colors?: number; conservative?: boolean; upscale?: boolean; scale?: 2 | 4 };

type Store = {
  // ---- connection ----
  connection: ConnectionConfig | null;
  client: NaiClient | null;
  /** Only a verified account resolves true. Other outcomes stay visible in the connection form. */
  connect: (cfg: ConnectionConfig) => Promise<boolean>;
  connectionStatus: "idle" | "verifying" | "ok" | "invalid" | "unknown";
  connectionError: string | null;
  disconnect: () => void;

  // ---- settings ----
  settings: GenerationSettings;
  patchSettings: (patch: Partial<GenerationSettings>) => void;
  resetGenerationInputs: () => void;
  restoreSettings: (s: GenerationSettings, options?: RestoreSettingsOptions) => void;
  enhancement: Enhancement | null;
  beginEnhancement: (source: GalleryImage) => void;
  patchEnhancement: (patch: Partial<Omit<Enhancement, "source">>) => void;
  closeEnhancement: () => void;
  addCharacter: (kind?: CharacterKind) => void;
  updateCharacter: (i: number, patch: Partial<CharacterSetting>) => void;
  removeCharacter: (i: number) => void;
  moveCharacter: (from: number, to: number) => void;
  addReference: (field: ReferenceField, ref: ReferenceImage) => void;
  updateReference: (field: ReferenceField, i: number, patch: Partial<ReferenceImage>) => void;
  removeReference: (field: ReferenceField, i: number) => void;
  stylePresets: StylePreset[];
  styleStatus: "loading" | "ready" | "error";
  saveStylePresets: (presets: StylePreset[]) => Promise<void>;
  deleteStylePreset: (id: string) => Promise<void>;

  // ---- gallery ----
  images: GalleryImage[];
  galleryCount: number;
  galleryClearRevision: number;
  galleryNext: number | null;
  galleryLoadingMore: boolean;
  galleryRevision: number;
  loadMoreGallery: () => Promise<void>;
  applyGalleryReport: (report: GalleryReport) => void;
  appendGalleryImages: (images: GalleryImage[]) => Promise<GalleryImage[]>;
  /** Distinguishes first-paint, genuinely empty, and IDB-unavailable — they used to render alike. */
  galleryStatus: "loading" | "ready" | "error";
  galleryError: string | null;
  selectedBatch: GalleryImage[] | null;
  selectedImage: GalleryImage | null;
  loadGallery: () => Promise<void>;
  selectBatch: (batchId: number, loadRecipe?: boolean) => void;
  selectImage: (img: GalleryImage, loadRecipe?: boolean) => void;
  deleteImage: (id: number) => Promise<void>;
  clearGallery: () => Promise<void>;

  // ---- generation ----
  preferences: GenerationPreferences;
  patchPreferences: (patch: Partial<GenerationPreferences>) => void;
  account: AccountInfo | null;
  accountLoading: boolean;
  refreshAccount: () => Promise<void>;
  isPreparing: boolean;
  emptyPromptWarned: boolean;
  paidAcknowledged: boolean;
  pendingPayment: { settings: GenerationSettings; cost: number; client: NaiClient; variationOriginal?: GalleryImage } | null;
  confirmPayment: () => Promise<void>;
  cancelPayment: () => void;
  runSettings: GenerationSettings | null;
  runPreview: boolean;
  isGenerating: boolean;
  streamingBatch: StreamTile[] | null;
  /** Last failure, kept so the canvas can explain it after the toast fades. */
  lastError: { message: string; at: number; settings?: GenerationSettings } | null;
  abortRequested: boolean;
  /** False when the current request returns only final images. */
  canCancelGeneration: boolean;
  /** Wall-clock start of the current run, so waits can show elapsed time instead of a frozen ring. */
  runStartedAt: number | null;
  generate: (approved?: { settings: GenerationSettings; cost: number }, submitted?: GenerationSettings, variationOriginal?: GalleryImage) => Promise<void>;
  cancelGenerate: () => void;
  clearError: () => void;

  // ---- director tools ----
  isDirectorProcessing: boolean;
  directorKind: DirectorKind | null;
  runDirector: (kind: DirectorKind, opts?: DirectorOpts) => Promise<void>;

  // ---- ui ----
  settingsCollapsed: boolean;
  activeTab: SettingsTab;
  galleryOpen: boolean;
  combinedPrompts: boolean;
  negativePromptActive: boolean;
  showConnect: boolean;
  showDirector: boolean;
  showPositions: boolean;
  imageEditor: { mode: "draw" | "mask"; source: string | null } | null;
  imageImport: ImageImportCandidate | null;
  showStyleLibrary: boolean;
  styleAppend: boolean;
  styleImport: StyleImportCandidate | null;
  focusedIndex: number | null;
  setUI: (
    patch: Partial<
      Pick<
        Store,
        "settingsCollapsed" | "activeTab" | "galleryOpen" | "combinedPrompts" | "negativePromptActive" | "showConnect" | "showDirector" | "focusedIndex" | "showPositions" | "imageEditor" | "imageImport" | "showStyleLibrary" | "styleImport" | "styleAppend"
      >
    >,
  ) => void;

  // ---- lifecycle ----
  init: () => Promise<void>;
};

let accountRequest: { client: NaiClient; promise: Promise<void> } | null = null;
let libraryWrite: Promise<void> = Promise.resolve();
let referenceLoad = Promise.resolve();

function normalizedDraft(settings: GenerationSettings): GenerationSettings {
  settings = resolveEffortModel(settings);
  const { width, height } = focusedRequestSettings(settings);
  return { ...settings, nSamples: Math.min(settings.nSamples, maxSamples(width, height)),
    sampler: isV5Model(settings.model) && settings.sampler === "ddim_v3" ? DEFAULT_SETTINGS.sampler : settings.sampler };
}

function withVariationOriginal(batch: GalleryImage[], original: GalleryImage): GalleryImage[] {
  return [{ ...original, batchId: batch[0].batchId, batchIndex: -1, isVariationOriginal: true }, ...batch];
}

export async function resolveSavedVibes(refs: ReferenceImage[], model: GenerationSettings["model"]) {
  if (!isV4Model(model) || !refs.some(ref => ref.base64 && !vibeEncoding(ref, model))) return refs;
  await referenceLoad;
  const { settings, stylePresets, client } = useStore.getState();
  const sources = settings.vibe.concat(stylePresets.flatMap(preset => preset.kind === "vibe" ? preset.vibes : []));
  return restoreCachedVibes(refs, model, sources, client?.cachedVibe);
}
function warnVibeCacheFull() {
  toast.warning(translateUI("Local storage is full. This Vibe encoding could not be cached. Importing the original image again may cost Anlas."), { id: "vibe-cache-full", duration: 10000 });
}

function newClient(cfg: ConnectionConfig) {
  return new NaiClient(cfg, (ref, encoding) => {
    const state = useStore.getState();
    state.patchSettings({ vibe: state.settings.vibe.map(current => current.base64 && current.base64 === ref.base64 ? rememberEncoding(current, encoding) : current) });
    // Cache into saved setups too, so switching presets after a refresh does not buy the same encoding again.
    const pending = libraryWrite.catch(() => {}).then(async () => {
      const current = useStore.getState().stylePresets;
      let changed = false;
      const next = current.map(preset => {
        if (preset.kind !== "vibe") return preset;
        const vibes = preset.vibes.map(value => {
          if (!value.base64 || value.base64 !== ref.base64 || value.encodings?.some(item => item.model === encoding.model && item.informationExtracted === encoding.informationExtracted && item.data === encoding.data)) return value;
          changed = true; return rememberEncoding(value, encoding);
        });
        return { ...preset, vibes };
      });
      if (changed) { await saveStyleLibrary(next); useStore.setState({ stylePresets: next }); }
    });
    libraryWrite = pending;
    void pending.catch(() => toast.error(translateUI("The new Vibe encoding could not be saved to your preset library.")));
  }, warnVibeCacheFull);
}

function checkAnlasBalance(cost: number, account: AccountInfo | null): boolean {
  const balance = account?.anlas;
  // Missing or malformed balances are unknown; only a known shortage should block a request.
  if (cost <= 0 || balance == null || !Number.isFinite(balance) || balance >= cost) return true;
  toast.error(translateUI("Insufficient points: this operation needs {0} points, but only {1} remain.", cost, balance));
  return false;
}

export const useStore = create<Store>()((set, get) => ({
  // ---- connection ----
  connection: null,
  client: null,
  connectionStatus: "idle",
  connectionError: null,
  connect: async (cfg) => {
    cfg = { ...cfg, host: cfg.host.trim().replace(/\/+$/, ""), token: cfg.token.trim() };
    const client = newClient(cfg);
    set({ connection: cfg, client, account: null, paidAcknowledged: false, pendingPayment: null, connectionStatus: "verifying", connectionError: null });
    await get().refreshAccount();
    // An older request must not save credentials or close a newer connection attempt.
    if (get().client !== client) return false;
    saveConnection(cfg);
    const verified = get().connectionStatus === "ok";
    if (verified) set({ showConnect: false });
    return verified;
  },
  disconnect: () => {
    clearConnection();
    set({ connection: null, client: null, account: null, accountLoading: false, paidAcknowledged: false, pendingPayment: null, connectionStatus: "idle", connectionError: null });
  },

  // ---- settings ----
  settings: DEFAULT_SETTINGS,
  stylePresets: [],
  styleStatus: "loading",
  saveStylePresets: (presets) => {
    const pending = libraryWrite.catch(() => {}).then(async () => {
      const existing = get().stylePresets;
      const next = [...existing.filter(item => !presets.some(incoming => incoming.id === item.id)), ...presets];
      if (next.length > 200) throw new Error("The preset library can hold up to 200 presets.");
      await saveStyleLibrary(next);
      set({ stylePresets: next });
    });
    libraryWrite = pending;
    return pending;
  },
  deleteStylePreset: (id) => {
    const pending = libraryWrite.catch(() => {}).then(async () => {
      const next = get().stylePresets.filter(item => item.id !== id);
      await saveStyleLibrary(next);
      set({ stylePresets: next });
    });
    libraryWrite = pending;
    return pending;
  },
  enhancement: null,
  beginEnhancement: (source) => {
    const factors = enhanceFactors(source, get().settings.model);
    if (!factors.length) return;
    set({ enhancement: { source: structuredClone(source), factor: factors[0], magnitude: 3, ...ENHANCE_LEVELS[2], advanced: false }, lastError: null });
  },
  patchEnhancement: (patch) => set(s => {
    if (!s.enhancement) return {};
    const magnitude = Math.min(5, Math.max(1, Math.round(patch.magnitude ?? s.enhancement.magnitude)));
    return { enhancement: { ...s.enhancement, ...patch, magnitude,
      ...(patch.magnitude !== undefined ? ENHANCE_LEVELS[magnitude - 1] : {}) } };
  }),
  closeEnhancement: () => set({ enhancement: null }),
  patchSettings: (patch) => set((s) => {
    const settings = normalizedDraft({ ...s.settings, ...patch });
    const enhancement = s.enhancement && enhanceFactors(s.enhancement.source, settings.model).length ? s.enhancement : null;
    return { settings, enhancement };
  }),
  resetGenerationInputs: () => set(s => ({
    settings: {
      ...s.settings,
      prompt: "", negativePrompt: "", characters: [],
      width: DEFAULT_SETTINGS.width, height: DEFAULT_SETTINGS.height,
      nSamples: DEFAULT_SETTINGS.nSamples, seed: DEFAULT_SETTINGS.seed,
      directorReference: [], vibe: [], imageSource: null,
    },
    enhancement: null,
  })),
  restoreSettings: (snapshot, options) => {
    // This replaces the prompt, the negative prompt, every character and every uploaded reference.
    // Its call sites are ~28px glyphs on hover overlays sitting one gap away from "copy seed" —
    // same visual weight, wildly different blast radius — so it needs the same undo affordance
    // deleteImage already has.
    const prev = get().settings;
    const hadWork =
      prev.prompt.trim() !== "" ||
      prev.negativePrompt.trim() !== "" ||
      prev.characters.length > 0 ||
      prev.vibe.length > 0 ||
      prev.directorReference.length > 0;

    get().patchSettings({ ...DEFAULT_SETTINGS, ...migrateSmea(snapshot) });
    toast.success(options?.message ?? translateUI("Restored — seed {0}, {1} steps", snapshot.seed, snapshot.steps), {
      id: options?.toastId,
      // Only offered when something was actually overwritten. On a fresh form — the common case
      // while browsing the gallery — restoring is harmless, and an Undo there is noise that
      // teaches people to ignore it.
      ...(hadWork
        ? { duration: 6000, action: { label: translateUI("Undo"), onClick: () => set({ settings: prev }) } }
        : {}),
    });
  },
  addCharacter: (kind = "other") =>
    set((s) => ({
      settings: {
        ...s.settings,
        characters: [
          ...s.settings.characters.map(c => ({ ...c, collapsed: true })),
          { id: crypto.randomUUID(), prompt: CHARACTER_STARTERS[kind], uc: "", center: { x: 0.5, y: 0.5 }, enabled: true, collapsed: false },
        ],
      },
    })),
  updateCharacter: (i, patch) =>
    set((s) => ({
      settings: {
        ...s.settings,
        characters: s.settings.characters.map((c, idx) => (idx === i ? { ...c, ...patch } : c)),
      },
    })),
  removeCharacter: (i) =>
    set((s) => ({
      settings: { ...s.settings, characters: s.settings.characters.filter((_, idx) => idx !== i) },
    })),
  moveCharacter: (from, to) => set(s => {
    const characters = [...s.settings.characters];
    if (from < 0 || to < 0 || from >= characters.length || to >= characters.length) return {};
    const [character] = characters.splice(from, 1);
    characters.splice(to, 0, character);
    return { settings: { ...s.settings, characters } };
  }),
  addReference: (field, ref) => {
    if (get().settings[field].length >= MAX_VIBES) throw new Error("Use between 1 and 16 Vibe references.");
    if (field === "directorReference") ref = { ...ref, referenceType: ref.referenceType ?? "character&style" };
    get().patchSettings({ [field]: [...get().settings[field], ref] });
  },
  updateReference: (field, i, patch) =>
    set((s) => ({
      settings: {
        ...s.settings,
        [field]: s.settings[field].map((r, idx) => (idx === i ? { ...r, ...patch } : r)),
      },
    })),
  removeReference: (field, i) =>
    set((s) => ({
      settings: { ...s.settings, [field]: s.settings[field].filter((_, idx) => idx !== i) },
    })),

  // ---- gallery ----
  images: [],
  galleryCount: 0,
  galleryClearRevision: 0,
  galleryNext: null,
  galleryLoadingMore: false,
  galleryRevision: 0,
  galleryStatus: "loading",
  galleryError: null,
  selectedBatch: null,
  selectedImage: null,
  applyGalleryReport: (report) => {
    set({ galleryCount: report.count });
  },
  loadGallery: async () => {
    const revision = get().galleryRevision + 1;
    set({ galleryStatus: "loading", galleryError: null, galleryRevision: revision, galleryLoadingMore: false });
    try {
      const report = await getGalleryReport();
      const page = await loadImages(undefined, historyPageSize());
      if (get().galleryRevision !== revision) return;
      get().applyGalleryReport(report);
      set({ images: page.images, galleryNext: page.next, galleryStatus: "ready" });
      if (page.images.length) get().selectBatch(page.images[0].batchId);
    } catch (e) {
      if (get().galleryRevision !== revision) return;
      set({ galleryStatus: "error", galleryError: e instanceof Error ? e.message : String(e) });
    }
  },
  loadMoreGallery: async () => {
    const { galleryNext, galleryLoadingMore, galleryRevision } = get();
    if (galleryNext === null || galleryLoadingMore) return;
    set({ galleryLoadingMore: true });
    try {
      const page = await loadImages(galleryNext, historyPageSize());
      if (get().galleryRevision !== galleryRevision) return;
      set(s => ({ images: [...s.images, ...page.images.filter(image => !s.images.some(existing => existing.id === image.id))], galleryNext: page.next }));
    } catch (e) { toast.error(translateUI("Couldn't load more history: {0}", String(e))); }
    finally { if (get().galleryRevision === galleryRevision) set({ galleryLoadingMore: false }); }
  },
  appendGalleryImages: async (images) => {
    set(s => ({ galleryRevision: s.galleryRevision + 1, galleryLoadingMore: false }));
    let saved: GalleryImage[];
    try {
      const result = await saveImages(images);
      saved = result.images;
      get().applyGalleryReport(result.report);
    } catch (e) {
      console.error("Could not save generated images", e);
      // A failed local write must not discard a paid generation or retry the request.
      saved = images.map((image, i) => ({ ...image, id: -(Date.now() + i) }));
      const message = isQuotaExceeded(e)
        ? translateUI("Local storage is full. Download these generated images before generating again or leaving.")
        : translateUI("Images generated, but local history could not be saved. Download the current images before generating again or leaving.");
      toast.error(message, { duration: 12000 });
    }
    set(s => {
      const images = [...saved.slice().reverse(), ...s.images.filter(image => (image.id ?? 0) >= 0)];
      // Keep the boundary batch intact. Older saved entries stay pageable from IndexedDB.
      let galleryNext = s.galleryNext;
      if (isCompactLayout() && images.length > COMPACT_HISTORY_SIZE && (saved[0]?.id ?? 0) > 0) {
        let end = COMPACT_HISTORY_SIZE;
        while (end < images.length && images[end].batchId === images[end - 1].batchId) end++;
        if (end < images.length) {
          images.length = end;
          galleryNext = images[end - 1].id!;
        }
      }
      // Generation can finish while the initial history read is still pending.
      if (galleryNext === null) {
        const persistedIds = images.map(image => image.id!).filter(id => id > 0);
        if (persistedIds.length && s.galleryCount > persistedIds.length) galleryNext = Math.min(...persistedIds);
      }
      return { images, galleryNext, galleryStatus: "ready", galleryRevision: s.galleryRevision + 1, galleryLoadingMore: false };
    });
    return saved;
  },
  selectBatch: (batchId, loadRecipe = false) => {
    const { images } = get();
    const batch = images.filter((i) => i.batchId === batchId).sort((a, b) => a.batchIndex - b.batchIndex);
    if (batch.length) {
      const originalId = batch[0].variationOriginalId;
      const original = originalId && images.find(image => image.id === originalId);
      const selectedBatch = original ? withVariationOriginal(batch, original) : batch;
      set({ selectedBatch, selectedImage: selectedBatch[0], focusedIndex: null, enhancement: null });
      if (originalId && !original) {
        void getExportImage(originalId).then(image => {
          if (image && get().selectedBatch === batch) set(s => ({
            selectedBatch: withVariationOriginal(batch, image),
            focusedIndex: s.focusedIndex === null ? null : s.focusedIndex + 1,
          }));
        }).catch(() => { /* The generated batch remains available when its source cannot be read. */ });
      }
      if (loadRecipe) {
        get().restoreSettings(batch[0].settings, {
          message: translateUI("Recipe loaded from gallery — seed {0}", batch[0].seed),
          toastId: "recipe-loaded",
        });
      }
    }
  },
  selectImage: (img, loadRecipe = false) => {
    set({ selectedImage: img, enhancement: null });
    if (loadRecipe) {
      get().restoreSettings(img.settings, {
        message: translateUI("Recipe loaded from gallery — seed {0}", img.seed),
        toastId: "recipe-loaded",
      });
    }
  },
  deleteImage: async (id) => {
    // Optimistic: drop from view immediately, hold the record in memory, and only touch IndexedDB
    // once the undo window closes. A misclick otherwise destroys an unreproducible image.
    const prevImages = get().images;
    const prevBatch = get().selectedBatch;
    const original = prevBatch?.find(i => i.id === id && i.isVariationOriginal);
    const doomed = prevImages.find(i => i.id === id) ?? original;
    if (!doomed) return;
    const prevSelected = get().selectedImage;

    const images = prevImages.filter((i) => i.id !== id);
    set({ images, ...(get().enhancement?.source.dataUrl === doomed.dataUrl ? { enhancement: null } : {}) });
    if (prevBatch) {
      const batch = prevBatch.filter((i) => i.id !== id);
      if (batch.length) {
        // Hold your place. This used to snap to batch[0] after every removal, so culling a batch
        // of 8 down to 1 meant delete → lose the image you were judging → navigate back → repeat.
        // If the selection survived, keep it; otherwise take the neighbour that slid into the
        // deleted slot.
        const stillThere = prevSelected && batch.some((i) => i.id === prevSelected.id);
        const deletedAt = prevBatch.findIndex((i) => i.id === id);
        const next = stillThere
          ? prevSelected
          : batch[Math.min(Math.max(deletedAt, 0), batch.length - 1)];
        set({ selectedBatch: batch, selectedImage: next });
      } else if (images.length) get().selectBatch(images[0].batchId);
      else set({ selectedBatch: null, selectedImage: null });
    }

    // Undo re-inserts this one image at its original index rather than restoring a whole array
    // snapshot. Each delete used to close over its own copy of `images`, so two deletes inside the
    // 6s window left two stale closures — undoing the first resurrected the second deleted image
    // and orphaned its pending dbDelete, leaving a phantom that reappeared on reload.
    const imageIndex = prevImages.findIndex((i) => i.id === id);
    const batchIndex = prevBatch?.findIndex((i) => i.id === id) ?? -1;
    const reinsert = <T extends { id?: number }>(list: T[], item: T, at: number) => {
      const copy = list.slice();
      copy.splice(Math.min(Math.max(at, 0), copy.length), 0, item);
      return copy;
    };

    const clearRevision = get().galleryClearRevision;
    let undone = false, deleting = false;
    const finishDelete = () => {
      if (undone || deleting) return;
      deleting = true;
      void dbDelete(id).then(report => get().applyGalleryReport(report)).catch(e => toast.error(String(e)));
    };
    toast(translateUI("Image deleted"), {
      duration: 6000,
      action: {
        label: translateUI("Undo"),
        onClick: () => {
          undone = true;
          if (get().galleryClearRevision !== clearRevision) return;
          set((s) => ({
            images: imageIndex < 0 ? s.images : reinsert(s.images, doomed, imageIndex),
            selectedBatch:
              s.selectedBatch && batchIndex >= 0
                ? reinsert(s.selectedBatch, original ?? doomed, batchIndex)
                : s.selectedBatch,
            selectedImage: original ?? doomed,
          }));
        },
      },
      onAutoClose: () => {
        finishDelete();
      },
      onDismiss: () => {
        finishDelete();
      },
    });
  },
  clearGallery: async () => {
    // clearImages() throws on quota, private browsing and corruption. Unhandled, the confirm modal
    // closed as if it had worked while every image was still there — loadGallery already treats
    // exactly this failure as worth a dedicated error state, so route into the same one.
    const n = get().galleryCount;
    set(s => ({ galleryRevision: s.galleryRevision + 1, galleryLoadingMore: false }));
    try {
      await clearImages();
      set(s => ({ images: [], selectedBatch: null, selectedImage: null, enhancement: null, galleryCount: 0, galleryClearRevision: s.galleryClearRevision + 1, galleryNext: null, galleryRevision: s.galleryRevision + 1, galleryLoadingMore: false }));
      toast.success(translateUI("Deleted {0} image{1}", n, n === 1 ? "" : "s"));
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      console.error(translateUI("Failed to clear gallery"), e);
      set({ galleryStatus: "error", galleryError: message });
      toast.error(translateUI("Couldn't delete your images: {0}", message));
    }
  },

  // ---- generation ----
  preferences: DEFAULT_PREFERENCES,
  patchPreferences: (patch) => {
    const preferences = { ...get().preferences, ...patch };
    set({ preferences }); saveGenerationPreferences(preferences);
  },
  account: null,
  accountLoading: false,
  refreshAccount: async () => {
    const client = get().client;
    if (!client) return;
    if (accountRequest?.client === client) return accountRequest.promise;
    set({ accountLoading: true });
    const promise = (async () => {
      try {
        const account = await client.account();
        if (get().client === client) set({ account, connectionStatus: "ok", connectionError: null });
      } catch (error) {
        if (get().client === client) {
          const invalid = error instanceof AccountQueryError && error.status === 401;
          const running = get().isGenerating || get().isDirectorProcessing;
          set({ account: null, connectionStatus: invalid ? "invalid" : "unknown",
            connectionError: error instanceof AccountQueryError ? error.message : "Cannot reach the server. Check the address, network and allowed origins.",
            ...(invalid ? { pendingPayment: null, ...(!running ? { client: null, showConnect: true } : {}) } : {}),
          });
        }
      } finally {
        if (get().client === client || (accountRequest?.client === client && !get().client)) set({ accountLoading: false });
        if (accountRequest?.client === client) accountRequest = null;
      }
    })();
    accountRequest = { client, promise };
    return promise;
  },
  isPreparing: false,
  emptyPromptWarned: false,
  paidAcknowledged: false,
  pendingPayment: null,
  cancelPayment: () => set({ pendingPayment: null }),
  confirmPayment: async () => {
    const pending = get().pendingPayment;
    if (!pending || get().client !== pending.client) { set({ pendingPayment: null }); return; }
    set({ pendingPayment: null });
    await get().generate({ settings: pending.settings, cost: pending.cost }, undefined, pending.variationOriginal);
  },
  runSettings: null,
  runPreview: true,
  isGenerating: false,
  streamingBatch: null,
  lastError: null,
  abortRequested: false,
  canCancelGeneration: false,
  runStartedAt: null,
  cancelGenerate: () => {
    const { isGenerating, canCancelGeneration } = get();
    if (!isGenerating) return;
    if (!canCancelGeneration) {
      toast.info(translateUI("Final-only generations cannot be stopped after submission."));
      return;
    }
    set({ abortRequested: true });
    get().client?.cancelGeneration();
  },
  clearError: () => set({ lastError: null }),
  generate: async (approved, submitted, variationOriginal) => {
    const { client } = get();
    const draft = approved?.settings ?? submitted ?? activeGenerationSettings(get().settings, get().enhancement);
    let settings = structuredClone(effectiveEffortSettings(effectiveInpaintingSettings(draft)));
    if (get().isGenerating || get().isPreparing || get().isDirectorProcessing || get().pendingPayment) return;
    if (!client || get().connectionStatus === "invalid") {
      set({ showConnect: true });
      return;
    }
    set({ isPreparing: true });
    try {
      settings = focusedRequestSettings(await resolveFocusedRegion(settings));
      settings.nSamples = Math.min(settings.nSamples, maxSamples(settings.width, settings.height));
      buildPayload(settings, settings.seed >= 0 ? settings.seed : 0);
      // Refresh before a request so exhausted V5 allowance cannot silently retain a 0-point label.
      await get().refreshAccount();
      settings.vibe = await resolveSavedVibes(settings.vibe, settings.model);
      if (get().client !== client) return;
      const estimate = estimateCost(settings, get().account, client.uncachedVibes(settings));
      if (!estimate.valid) throw new Error(translateUI(GENERATION_TOO_LONG));
      if (!checkAnlasBalance(estimate.requestTotal, get().account)) return;
      // A free quote can become payable when the aligned request crosses the Opus size limit.
      const cost = estimate.requestTotal > 0 ? estimate.total || estimate.requestTotal : 0;
      if (!get().emptyPromptWarned && !settings.prompt.trim() && !settings.imageSource &&
          !settings.characters.some(c => c.enabled && c.prompt.trim())) {
        set({ emptyPromptWarned: true });
        toast.warning(translateUI("An empty prompt can still consume Anlas."));
      }
      if (get().preferences.confirmPaid && cost > 0 &&
          ((!get().paidAcknowledged && approved === undefined) || (approved !== undefined && cost > approved.cost))) {
        set({ pendingPayment: { settings, cost, client, variationOriginal } });
        return;
      }
      set({ paidAcknowledged: cost > 0 });
    } catch (e) {
      toast.error(translateUI("Generation failed: {0}", e instanceof Error ? e.message : String(e)));
      return;
    } finally { set({ isPreparing: false }); }
    const preview = get().preferences.streamPreview;
    const n = Math.max(1, settings.nSamples);
    const canCancelGeneration = preview && supportsStreaming(settings.model);
    const compactLayout = isCompactLayout();
    // Deliberately does NOT clear selectedBatch/selectedImage: the success path below overwrites
    // them anyway, and keeping them means a failed run leaves the user's previous image intact
    // instead of dumping them on the first-run empty state.
    set({
      isGenerating: true,
      enhancement: null,
      runSettings: settings,
      runPreview: preview,
      lastError: null,
      abortRequested: false,
      canCancelGeneration,
      runStartedAt: Date.now(),
      // On compact layouts the composer is a drawer over the canvas. Committing the prompt should
      // reveal streaming immediately; the persistent desktop composer stays exactly where it is.
      ...(compactLayout ? { settingsCollapsed: true } : {}),
      streamingBatch: Array.from({ length: n }, (_, i) => ({
        sampleIndex: i,
        dataUrl: null,
        stepIndex: 0,
        progress: 0,
        status: "initializing" as const,
      })),
    });

    // Declared outside the try so the catch can still reach them: a run that dies mid-stream has
    // to be able to persist the samples that already finished.
    const finals: { dataUrl: string; sampleIndex: number }[] = [];
    const batchId = Date.now();
    let baseSeed = 0;

    // Persist whatever finished and reveal it. Called from both the success tail and the catch.
    const commit = async (): Promise<GalleryImage[]> => {
      if (!finals.length) return [];
      const ordered = finals.slice().sort((a, b) => a.sampleIndex - b.sampleIndex);
      const saved = await get().appendGalleryImages(
        ordered.map((f, i) => {
          // Per-image seed, not the batch base seed — otherwise "Use these settings" on image #3
          // silently restores image #1's recipe while the toolbar chip shows the correct seed.
          const img: GalleryImage = {
            dataUrl: f.dataUrl,
            timestamp: new Date().toISOString(),
            filename: `sakura_${batchId}_${i + 1}.png`,
            seed: (baseSeed + f.sampleIndex) >>> 0,
            settings: { ...settings, ...imageToolOutputSize(settings), seed: (baseSeed + f.sampleIndex) >>> 0,
              imageSource: settings.imageSource?.upscaledEnhance ? null : settings.imageSource },
            ...(variationOriginal?.id && variationOriginal.id > 0 ? { variationOriginalId: variationOriginal.id } : {}),
            batchId,
            batchIndex: i,
            batchSize: ordered.length,
          };
          return img;
        }),
      );

      // The gallery is an overlay below 1280px. Opening it here would cover the result at the exact
      // moment it resolves; on wide layouts it remains a useful persistent confirmation/history.
      const compact = typeof window !== "undefined" && window.matchMedia("(max-width: 1023px)").matches;
      const selectedBatch = variationOriginal ? withVariationOriginal(saved, variationOriginal) : saved;
      set({ selectedBatch, selectedImage: selectedBatch[0], focusedIndex: null, galleryOpen: !compact });
      if (get().preferences.autoDownload) downloadGeneratedImages(selectedBatch);
      return saved;
    };

    try {
      const { seed, streaming, events } = await client.generate(settings, preview, compactLayout ? 500 : 0);
      baseSeed = seed;

      for await (const ev of events) {
        // Closing the iterator also releases the response reader.
        if (streaming && get().abortRequested) break;
        if (ev.event_type === EventType.INTERMEDIATE && preview) {
          set((s) => ({
            streamingBatch:
              s.streamingBatch?.map((t) =>
                t.sampleIndex === ev.samp_ix
                  ? {
                      ...t,
                      dataUrl: ev.image.toDataURL(),
                      stepIndex: ev.step_ix,
                      progress: Math.min(1, ev.step_ix / settings.steps),
                      status: "generating",
                    }
                  : t,
              ) ?? null,
          }));
        } else if (ev.event_type === EventType.FINAL) {
          // The tile must adopt the FINAL image, not keep the last INTERMEDIATE. Previously the
          // frame that un-blurred on completion was the penultimate latent — legible only
          // *because* it was blurred — which then swapped to a different image once the batch
          // committed. And a stream that emits no intermediates at all left dataUrl null while
          // status flipped to "done", stranding the tile on a shimmer that never resolved.
          const dataUrl = ev.image.toDataURL();
          finals.push({ dataUrl, sampleIndex: ev.samp_ix });
          set((s) => ({
            streamingBatch:
              s.streamingBatch?.map((t) =>
                t.sampleIndex === ev.samp_ix ? { ...t, dataUrl: preview ? dataUrl : null, progress: 1, status: "done" } : t,
              ) ?? null,
          }));
        }
      }

      const saved = await commit();

      if (get().abortRequested) {
        toast(saved.length ? translateUI("Stopped — kept {0} finished image{1}", saved.length, saved.length > 1 ? "s" : "") : translateUI("Stopped"));
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      console.error(translateUI("Generation failed"), e);

      // Samples that already finished are paid for and unreproducible, so a late failure must not
      // discard them — the abort path above already keeps them, and diverging here was the bug.
      // Persisting is best-effort: a save failure must not mask the error that actually broke the run.
      let rescued: GalleryImage[] = [];
      try {
        rescued = await commit();
      } catch (saveErr) {
        console.error(translateUI("Could not persist images from the failed run"), saveErr);
      }

      if (get().abortRequested) {
        toast(rescued.length ? translateUI("Stopped — kept {0} finished image{1}", rescued.length, rescued.length > 1 ? "s" : "") : translateUI("Stopped"));
      } else if (rescued.length) {
        // Not an ErrorState: there are images on screen. A full-canvas error card would cover
        // the very thing that survived.
        toast.error(translateUI("Run failed — kept {0} finished image{1}", rescued.length, rescued.length > 1 ? "s" : ""));
      } else {
        set({ lastError: { message, at: Date.now(), settings } });
        toast.error(translateUI("Generation failed: {0}", message));
      }
    } finally {
      set({
        isGenerating: false,
        streamingBatch: null,
        abortRequested: false,
        canCancelGeneration: false,
        runStartedAt: null,
        runSettings: null,
      });
      void get().refreshAccount();
    }
  },

  // ---- director tools ----
  isDirectorProcessing: false,
  directorKind: null,
  runDirector: async (kind, opts) => {
    const { client } = get();
    const selectedImage = opts?.source ?? get().selectedImage;
    if (get().isDirectorProcessing || get().isGenerating || get().isPreparing) return;
    if ((!client || get().connectionStatus === "invalid") && kind !== "pixelSnap") {
      set({ showConnect: true });
      return;
    }
    if (!selectedImage) {
      toast.error(translateUI("Select an image first"));
      return;
    }
    set({ isDirectorProcessing: true, directorKind: kind, lastError: null });
    try {
      let toolSettings = selectedImage.settings;
      if (kind === "enhance") {
        toolSettings = { ...toolSettings, vibe: await resolveSavedVibes(toolSettings.vibe, toolSettings.model) };
      }
      if (kind !== "pixelSnap") {
        await get().refreshAccount();
        if (get().client !== client || get().connectionStatus === "invalid") return;
        const { width, height } = selectedImage.settings;
        const account = get().account;
        const enhanced: GenerationSettings = { ...toolSettings, nSamples: 1,
          imageSource: { dataUrl: selectedImage.dataUrl, width, height, mode: "img2img", tool: "enhance", strength: 0.2, noise: 0, inpaintStrength: 1 } };
        const cost = kind === "upscale" ? upscaleCost(width, height)
          : kind === "enhance" ? estimateCost(enhanced, account, client!.uncachedVibes(enhanced)).total
          : augmentCost(width, height, kind === "backgroundRemoval", account);
        if (cost === null) throw new Error("Upscale input must not exceed 3,145,728 pixels");
        if (!checkAnlasBalance(cost, account)) return;
      }
      const blob = await (await fetch(selectedImage.dataUrl)).blob();
      let results: Image[];
      switch (kind) {
        case "lineArt": results = [await client!.lineArt(blob)]; break;
        case "sketch": results = [await client!.sketch(blob)]; break;
        case "backgroundRemoval": results = await client!.backgroundRemovalAll(blob); break;
        case "declutter": results = [await client!.declutter(blob)]; break;
        case "colorize": results = [await client!.colorize(blob, opts?.prompt, opts?.defry)]; break;
        case "emotion": results = [await client!.changeEmotion(blob, opts?.emotion, opts?.prompt, opts?.level)]; break;
        case "upscale": results = [await client!.upscale(blob)]; break;
        case "enhance": results = await client!.enhance(blob, toolSettings); break;
        case "pixelSnap": results = [new NaiImage(base64ToBytes((await pixelSnap(selectedImage.dataUrl, opts ?? {})).split(",")[1]))]; break;
        default: results = [];
      }
      if (!results.length) return;

      const batchId = Date.now();
      const pending: GalleryImage[] = [];
      for (let i = 0; i < results.length; i++) {
        const dataUrl = results[i].toDataURL();
        const dimensions = await readImageDimensions(await (await fetch(dataUrl)).blob());
        const img: GalleryImage = {
          dataUrl,
          timestamp: new Date().toISOString(),
          filename: `sakura_${kind}_${batchId}_${i + 1}.png`,
          seed: selectedImage.seed,
          settings: { ...selectedImage.settings, ...dimensions, imageSource: null },
          batchId,
          batchIndex: i,
          batchSize: results.length,
          processedWith: kind,
        };
        pending.push(img);
      }
      const saved = await get().appendGalleryImages(pending);
      if (get().preferences.autoDownload) downloadGeneratedImages(saved);
      set(() => ({
        selectedBatch: saved,
        selectedImage: saved[0],
        galleryOpen: !(typeof window !== "undefined" && window.matchMedia("(max-width: 1023px)").matches),
        showDirector: kind !== "upscale" && kind !== "enhance",
      }));
      toast.success(translateUI("Applied director tool"));
      if (kind !== "pixelSnap") void get().refreshAccount();
    } catch (e) {
      console.error(translateUI("Director tool failed"), e);
      toast.error(translateUI("Director tool failed: {0}", e instanceof Error ? e.message : String(e)));
    } finally {
      set({ isDirectorProcessing: false, directorKind: null });
    }
  },

  // ---- ui ----
  settingsCollapsed: false,
  activeTab: "basic",
  galleryOpen: false,
  combinedPrompts: false,
  negativePromptActive: false,
  showConnect: false,
  showDirector: false,
  showPositions: false,
  imageEditor: null,
  imageImport: null,
  showStyleLibrary: false,
  styleAppend: true,
  styleImport: null,
  focusedIndex: null,
  setUI: (patch) => set(patch),

  // ---- lifecycle ----
  init: async () => {
    const cfg = loadConnection();
    // The recipe is the one piece of state the user actually authored, and it was the only thing
    // init() didn't restore — so ⌘R wiped it, one key away from the ⌘↵ generate gesture.
    set({ preferences: loadGenerationPreferences() });
    const savedSettings = loadSettings();
    if (savedSettings) get().patchSettings(savedSettings);
    const savedUI = loadUIPrefs();
    if (savedUI) set(savedUI);
    const initialReferences = get().settings;
    referenceLoad = Promise.all([loadStyleLibrary(), loadReferenceSession()]).then(async ([stylePresets, references]) => {
      const current = get().settings;
      const untouched = current.vibe === initialReferences.vibe && current.directorReference === initialReferences.directorReference;
      set({ stylePresets, styleStatus: "ready", ...(references && untouched ? { settings: normalizedDraft({ ...current, ...references }) } : {}) });
      await backfillVibeCache((references?.vibe ?? []).concat(stylePresets.flatMap(preset => preset.kind === "vibe" ? preset.vibes : [])), warnVibeCacheFull);
    }).catch(() => { set({ styleStatus: "error" }); });

    if (cfg) {
      set({ connection: cfg, client: newClient(cfg), account: null, connectionStatus: "verifying", connectionError: null });
      await Promise.all([referenceLoad, get().refreshAccount(), get().loadGallery()]);
      return;
    } else {
      set({ showConnect: true });
    }
    await Promise.all([referenceLoad, get().loadGallery()]);
  },
}));

// Persist the recipe and the panel layout. Debounced rather than per-keystroke — typing a prompt
// would otherwise serialise the whole settings object on every character.
if (typeof window !== "undefined") {
  useStore.subscribe((s, prev) => {
    const source = s.settings.imageSource;
    if (source === prev.settings.imageSource || source?.mode !== "infill" || !source.focused || source.focusedRegion) return;
    void resolveFocusedRegion(s.settings).then(resolved => {
      if (useStore.getState().settings.imageSource === source)
        useStore.getState().patchSettings({ imageSource: resolved.imageSource });
    }).catch(() => { /* The normal submission path reports an invalid mask. */ });
  });
  let lookup: ReturnType<typeof setTimeout> | undefined;
  useStore.subscribe((s, prev) => {
    const { vibe, model } = s.settings;
    if (vibe === prev.settings.vibe && model === prev.settings.model && s.stylePresets === prev.stylePresets) return;
    clearTimeout(lookup);
    if (!vibe.length || !isV4Model(model)) return;
    lookup = setTimeout(async () => {
      const restored = await resolveSavedVibes(vibe, model);
      const current = useStore.getState();
      if (restored !== vibe && current.settings.vibe === vibe && current.settings.model === model) {
        current.patchSettings({ vibe: restored });
      }
    }, 50);
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let last: GenerationSettings | null = null;
  let lastUI = "";
  let lastReferences: { vibe: ReferenceImage[]; directorReference: ReferenceImage[] } | null = null;
  let referenceWrite: Promise<void> = Promise.resolve();
  let storageWarning = false;

  useStore.subscribe((s) => {
    const uiKey = `${s.settingsCollapsed}|${s.activeTab}|${s.galleryOpen}|${s.combinedPrompts}|${s.styleAppend}`;
    if (s.settings === last && uiKey === lastUI) return;
    last = s.settings;
    lastUI = uiKey;
    clearTimeout(timer);
    timer = setTimeout(() => {
      saveSettings(s.settings);
      if (s.styleStatus === "ready" && (lastReferences?.vibe !== s.settings.vibe || lastReferences?.directorReference !== s.settings.directorReference)) {
        const references = { vibe: s.settings.vibe, directorReference: s.settings.directorReference };
        lastReferences = references;
        referenceWrite = referenceWrite.catch(() => {}).then(() => saveReferenceSession(references)).catch(() => {
          lastReferences = null;
          if (!storageWarning) { toast.error(translateUI("References could not be saved. Export your Vibes before closing this page.")); storageWarning = true; }
        });
      }
      saveUIPrefs({
        settingsCollapsed: s.settingsCollapsed,
        activeTab: s.activeTab,
        galleryOpen: s.galleryOpen,
        combinedPrompts: s.combinedPrompts,
        styleAppend: s.styleAppend,
      });
    }, 400);
  });
}

// One acknowledgement per paid episode. Any return to a known 0-point setup re-arms it,
// whether caused by a form edit, recipe restore, or refreshed account allowance.
useStore.subscribe((s, prev) => {
  if (!s.paidAcknowledged) return;
  if (prev.paidAcknowledged && s.settings === prev.settings && s.enhancement === prev.enhancement &&
      s.client === prev.client && s.account === prev.account) return;
  const settings = activeGenerationSettings(s.settings, s.enhancement);
  const source = settings.imageSource;
  if (source?.mode === "infill" && source.focused && !source.focusedRegion) return;
  if (estimateCost(settings, s.account, uncachedVibeCount(settings, s.client)).requestTotal === 0) {
    useStore.setState({ paidAcknowledged: false });
  }
});
