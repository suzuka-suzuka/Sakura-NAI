import { base64ToBytes, bytesToBase64 } from "../nai/protocol";
import { isV4Model, type GenerationModel } from "../nai/models";
import type { ReferenceImage, VibeEncoding } from "../nai/types";
import { matchingVibeEncoding, rememberEncoding, vibeEncoding } from "../nai/vibes";

const MAX_BYTES = 32 * 1024 * 1024;
const fingerprints = new WeakMap<ReferenceImage, Promise<string | undefined>>();

export function vibeFingerprint(ref: ReferenceImage) {
  let pending = fingerprints.get(ref);
  if (!pending && ref.base64 && globalThis.crypto?.subtle) {
    pending = (async () => {
      const digest = await crypto.subtle.digest("SHA-256", base64ToBytes(ref.base64));
      return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    })().catch(() => undefined);
    fingerprints.set(ref, pending);
  }
  return pending;
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// Keep access times separate so a cache hit only rewrites small metadata.
async function access<T>(work: (data: IDBObjectStore, meta: IDBObjectStore) => Promise<T>): Promise<T | undefined> {
  if (typeof indexedDB === "undefined") return;
  let db: IDBDatabase | undefined;
  try {
    const open = indexedDB.open("sakura-vibe-cache", 1);
    open.onupgradeneeded = () => {
      open.result.createObjectStore("data");
      open.result.createObjectStore("meta").createIndex("recent", "order");
    };
    db = await request(open);
    const tx = db.transaction(["data", "meta"], "readwrite");
    const committed = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
    const result = work(tx.objectStore("data"), tx.objectStore("meta")).catch(error => {
      try { tx.abort(); } catch { /* already aborted */ }
      throw error;
    });
    return (await Promise.all([result, committed]))[0];
  } catch {
    // Storage can be unavailable or full. The active reference still carries its encoding.
    return undefined;
  } finally { db?.close(); }
}

type Budget = { bytes: number; sequence: number };
const budget = async (meta: IDBObjectStore): Promise<Budget> =>
  (await request(meta.get("budget"))) ?? { bytes: 0, sequence: 0 };

export function vibeCacheKey(hash: string, model: GenerationModel, informationExtracted: number) {
  return `${hash}/${model}/${informationExtracted}`;
}

export async function readCachedVibe(key: string): Promise<string | undefined> {
  const bytes = await access(async (data, meta) => {
    const entry = await request(meta.get(key));
    if (!entry) return;
    const totals = await budget(meta);
    meta.put({ ...entry, order: ++totals.sequence }, key);
    meta.put(totals, "budget");
    return request<Uint8Array | undefined>(data.get(key));
  });
  return bytes && bytesToBase64(bytes);
}

/** Return the original array on a miss. Quotes and submission can use the same snapshot. */
export async function restoreCachedVibes(refs: ReferenceImage[], model: GenerationModel, sources: ReferenceImage[],
  recent?: (ref: ReferenceImage, model: GenerationModel, key?: string) => VibeEncoding | undefined) {
  let result = refs;
  if (!isV4Model(model)) return result;
  for (const [index, ref] of refs.entries()) {
    if (!ref.base64 || vibeEncoding(ref, model)) continue;
    let encoding = matchingVibeEncoding(ref, model, result) ?? matchingVibeEncoding(ref, model, sources) ?? recent?.(ref, model);
    if (!encoding) {
      const hash = await vibeFingerprint(ref);
      if (!hash) continue;
      const key = vibeCacheKey(hash, model, ref.informationExtracted);
      encoding = recent?.(ref, model, key);
      if (!encoding) {
        const data = await readCachedVibe(key);
        if (!data) continue;
        encoding = { model, informationExtracted: ref.informationExtracted, data };
      }
    }
    if (result === refs) result = refs.slice();
    result[index] = rememberEncoding(ref, encoding);
  }
  return result;
}

export async function writeCachedVibe(key: string, value: Uint8Array | string) {
  return access(async (data, meta) => {
    const totals = await budget(meta);
    const previous = await request(meta.get(key));
    if (previous) {
      meta.put({ ...previous, order: ++totals.sequence }, key);
      meta.put(totals, "budget");
      return true;
    }
    // Count the binary payload and budget space for keys and per-entry metadata.
    const bytes = typeof value === "string" ? base64ToBytes(value) : value;
    const size = bytes.byteLength + key.length * 4 + 128;
    if (size > MAX_BYTES) return;
    while (totals.bytes + size > MAX_BYTES) {
      const oldest = await request(meta.index("recent").openCursor());
      if (!oldest) throw new Error("Incomplete Vibe cache index");
      totals.bytes -= oldest.value.size;
      data.delete(oldest.primaryKey);
      oldest.delete();
    }
    data.put(bytes, key);
    meta.put({ size, order: ++totals.sequence }, key);
    totals.bytes += size;
    meta.put(totals, "budget");
    return true;
  });
}

export async function backfillVibeCache(refs: ReferenceImage[]) {
  if (!globalThis.crypto?.subtle || await access((_, meta) => request(meta.get("backfilled")))) return;
  for (const ref of refs) {
    if (!ref.base64 || !ref.encodings?.length) continue;
    const hash = await vibeFingerprint(ref);
    if (!hash) continue;
    for (const encoding of ref.encodings) {
      if (!await writeCachedVibe(vibeCacheKey(hash, encoding.model, encoding.informationExtracted), encoding.data)) return;
    }
  }
  await access((_, meta) => request(meta.put(true, "backfilled")));
}
