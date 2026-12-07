import { base64ToBytes, bytesToBase64 } from "../nai/protocol";
import { isV4Model, type GenerationModel } from "../nai/models";
import type { ReferenceImage, VibeEncoding } from "../nai/types";
import { matchingVibeEncoding, rememberEncoding, vibeEncoding } from "../nai/vibes";
import { isQuotaExceeded } from "./storage-quota";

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

async function access<T>(store: "data" | "meta", mode: IDBTransactionMode,
  work: (records: IDBObjectStore) => Promise<T>, onQuotaExceeded?: () => void): Promise<T | undefined> {
  if (typeof indexedDB === "undefined") return;
  let db: IDBDatabase | undefined;
  try {
    const open = indexedDB.open("sakura-vibe-cache", 2);
    open.onupgradeneeded = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains("data")) db.createObjectStore("data");
      // Drop v1 eviction bookkeeping and let saved references seed any missing encodings again.
      if (db.objectStoreNames.contains("meta")) db.deleteObjectStore("meta");
      db.createObjectStore("meta");
    };
    db = await request(open);
    const tx = db.transaction(store, mode);
    const committed = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
    const result = work(tx.objectStore(store)).catch(error => {
      try { tx.abort(); } catch { /* already aborted */ }
      throw error;
    });
    return (await Promise.all([result, committed]))[0];
  } catch (error) {
    // Storage can be unavailable or full. The active reference still carries its encoding.
    if (isQuotaExceeded(error)) onQuotaExceeded?.();
    return undefined;
  } finally { db?.close(); }
}

export function vibeCacheKey(hash: string, model: GenerationModel, informationExtracted: number) {
  return `${hash}/${model}/${informationExtracted}`;
}

export async function readCachedVibe(key: string): Promise<string | undefined> {
  const bytes = await access("data", "readonly", data => request<Uint8Array | undefined>(data.get(key)));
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

export async function writeCachedVibe(key: string, value: Uint8Array | string, onQuotaExceeded?: () => void) {
  return access("data", "readwrite", async data => {
    if (await request(data.getKey(key)) === undefined) {
      const bytes = typeof value === "string" ? base64ToBytes(value) : value;
      await request(data.add(bytes, key));
    }
    return true;
  }, onQuotaExceeded);
}

export async function backfillVibeCache(refs: ReferenceImage[], onQuotaExceeded?: () => void) {
  if (!globalThis.crypto?.subtle || await access("meta", "readonly", meta => request(meta.get("backfilled")))) return;
  for (const ref of refs) {
    if (!ref.base64 || !ref.encodings?.length) continue;
    const hash = await vibeFingerprint(ref);
    if (!hash) continue;
    for (const encoding of ref.encodings) {
      if (!await writeCachedVibe(vibeCacheKey(hash, encoding.model, encoding.informationExtracted), encoding.data, onQuotaExceeded)) return;
    }
  }
  await access("meta", "readwrite", meta => request(meta.put(true, "backfilled")));
}
