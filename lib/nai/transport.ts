import { decode } from "@msgpack/msgpack";
import JSZip from "jszip";
import { EventType, Image, type MsgpackEvent, type GenerationPayload } from "./protocol";
import { abortReason, createAbortScope, throwIfAborted } from "./abort";

type Connection = { host: string; token: string; maxRetries: number; baseDelay: number };
const TIMEOUT = 120_000;

function extractErrorDetail(raw: string, token: string): string {
  const safe = raw.replaceAll(token, "[redacted]").trim();
  if (!safe) return "";
  try {
    const parsed = JSON.parse(safe) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const nested = parsed.error && typeof parsed.error === "object" ? (parsed.error as Record<string, unknown>).message : undefined;
      const text = [parsed.message, nested, typeof parsed.error === "string" ? parsed.error : undefined]
        .find((value): value is string => typeof value === "string" && value.trim().length > 0);
      if (text) return text.trim().slice(0, 800);
    }
  } catch { /* Plain text or non-JSON error body. */ }
  return safe.slice(0, 800);
}

export class NaiTransport {
  constructor(private readonly config: Connection) {}
  // Consume the body before disposing; fetch resolves as soon as headers arrive.
  async request<T>(path: string, read: (response: Response) => Promise<T>, body?: unknown, signal?: AbortSignal, accept = "application/zip, application/json"): Promise<T> {
    const scope = createAbortScope([signal], TIMEOUT);
    try {
      return await read(await this.fetchResponse(path, body, scope.signal, accept));
    } catch (error) {
      throwIfAborted(scope.signal);
      throw error;
    } finally { scope.dispose(); }
  }
  private async fetchResponse(path: string, body: unknown, requestSignal: AbortSignal, accept: string): Promise<Response> {
    const cfg = this.config;
    for (let attempt = 0;; attempt++) {
      throwIfAborted(requestSignal);
      const response = await fetch(`${cfg.host.replace(/\/+$/, "")}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { Authorization: `Bearer ${cfg.token}`, Accept: accept, ...(body === undefined || body instanceof FormData ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body), signal: requestSignal,
      });
      if (response.ok) return response;
      // Only retry explicit rejection before generation starts. Network failures, 5xx,
      // and partial streams may already represent a billed job and are never replayed.
      if (response.status === 429 && attempt < Math.min(10, Math.max(0, cfg.maxRetries))) {
        const retryAfter = Number(response.headers.get("retry-after"));
        const delay = Math.min(60000, Math.max(cfg.baseDelay * 2 ** attempt, retryAfter * 1000));
        await response.body?.cancel();
        await new Promise<void>((resolve, reject) => {
          const abort = () => { clearTimeout(timer); requestSignal.removeEventListener("abort", abort); reject(abortReason(requestSignal)); };
          const timer = setTimeout(() => { requestSignal.removeEventListener("abort", abort); resolve(); }, delay);
          requestSignal.addEventListener("abort", abort, { once: true });
          if (requestSignal.aborted) abort();
        });
        continue;
      }
      const detail = extractErrorDetail(await response.text(), cfg.token);
      throw new Error(detail ? `NovelAI HTTP ${response.status}: ${detail}` : `NovelAI HTTP ${response.status}`);
    }
  }
  async images(path: string, body: unknown, signal?: AbortSignal) {
    return this.request(path, decodeImages, body, signal);
  }
  async *generate(payload: GenerationPayload, streaming: boolean, signal?: AbortSignal): AsyncGenerator<MsgpackEvent> {
    const scope = createAbortScope([signal], TIMEOUT);
    try {
      if (!streaming) {
        const images = await decodeImages(await this.fetchResponse("/ai/generate-image", payload, scope.signal, "application/zip, application/json"));
        if (images.length !== Number(payload.parameters.n_samples)) throw new Error("Unexpected number of generated images");
        for (const [samp_ix, image] of images.entries()) yield { event_type: EventType.FINAL, samp_ix, step_ix: Number(payload.parameters.steps), image };
        return;
      }
      const response = await this.fetchResponse("/ai/generate-image-stream", payload, scope.signal, "application/x-msgpack, text/event-stream");
      yield* decodeStream(response, Number(payload.parameters.n_samples));
    } catch (error) {
      throwIfAborted(scope.signal);
      throw error;
    } finally { scope.dispose(); }
  }
}

export async function decodeImages(response: Response): Promise<Image[]> {
  const type = response.headers.get("content-type") ?? "";
  if (type.includes("application/json")) {
    const result = await response.json() as { images?: { image: string; index?: number }[] };
    if (!Array.isArray(result.images) || !result.images.length || result.images.some(i => !i.image)) throw new Error("No images in server response");
    return [...result.images].sort((a,b) => (a.index ?? 0) - (b.index ?? 0)).map(i => new Image(i.image));
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (type.startsWith("image/")) {
    if (!bytes.length) throw new Error("Empty image response");
    return [new Image(bytes)];
  }
  const zip = await JSZip.loadAsync(bytes);
  const names = Object.keys(zip.files).filter(n => !zip.files[n].dir && /\.(png|webp|jpe?g)$/i.test(n)).sort((a,b) => a.localeCompare(b, "en", { numeric: true }));
  if (!names.length) throw new Error("No images in server archive");
  return Promise.all(names.map(async n => {
    const image = await zip.files[n].async("uint8array");
    if (!image.length) throw new Error(`Empty image in server archive: ${n}`);
    return new Image(image);
  }));
}

function eventFrom(value: unknown): MsgpackEvent | null {
  if (!value || typeof value !== "object") throw new Error("Invalid generation event");
  const e = value as Record<string, unknown>;
  if (e.event_type === "error" || e.error) throw new Error(`NovelAI stream: ${String(e.message ?? e.error ?? "generation failed")}`);
  if (e.event_type !== EventType.FINAL && e.event_type !== EventType.INTERMEDIATE) return null;
  const data = e.image;
  if (!(typeof data === "string" || data instanceof Uint8Array || Array.isArray(data))) throw new Error("Generation event has no image");
  const image = new Image(Array.isArray(data) ? new Uint8Array(data) : data);
  if (!image.data.length) throw new Error("Generation event has an empty image");
  return { event_type: e.event_type, samp_ix: Number(e.samp_ix), step_ix: Number(e.step_ix ?? 0), image };
}

/** Fill each split frame once. A decoded image may retain its frame after the next read. */
async function* messagePackFrames(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const header = new Uint8Array(4);
  const headerView = new DataView(header.buffer);
  let headerBytes = 0, length = 0, written = 0;
  let partial: Uint8Array | undefined;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    let offset = 0;
    while (offset < value.length) {
      if (!length) {
        const take = Math.min(4 - headerBytes, value.length - offset);
        header.set(value.subarray(offset, offset + take), headerBytes);
        offset += take;
        headerBytes += take;
        if (headerBytes < 4) continue;
        length = headerView.getUint32(0);
        if (!length || length > 64 * 1024 * 1024) throw new Error("Invalid MessagePack frame length");
        headerBytes = 0;
        if (offset === value.length) continue;
      }
      const take = Math.min(length - written, value.length - offset);
      const piece = value.subarray(offset, offset + take);
      offset += take;
      if (!written && take === length) {
        length = 0;
        yield decode(piece);
        continue;
      }
      partial ??= new Uint8Array(length);
      partial.set(piece, written);
      written += take;
      if (written === length) {
        const frame = partial;
        partial = undefined;
        length = written = 0;
        yield decode(frame);
      }
    }
  }
  if (headerBytes || length) throw new Error("Truncated MessagePack frame");
}

/** Accept arbitrary network chunk boundaries; check complete frames and final sample count. */
export async function* decodeStream(response: Response, count: number): AsyncGenerator<MsgpackEvent> {
  if (!response.body) throw new Error("The generation response has no body.");
  const reader = response.body.getReader();
  const sse = response.headers.get("content-type")?.includes("text/event-stream");
  let text = "";
  const decoder = new TextDecoder(), finals = new Set<number>();
  const check = (value: unknown) => {
    const event = eventFrom(value);
    if (!event) return null;
    if (!Number.isInteger(event.samp_ix) || event.samp_ix < 0 || event.samp_ix >= count) throw new Error("The server returned an invalid image index.");
    if (finals.has(event.samp_ix)) return null;
    if (event.event_type === EventType.FINAL) finals.add(event.samp_ix);
    return event;
  };
  const parseSSE = (record: string) => {
    const lines = record.split(/\r?\n/);
    const kind = lines.find(l => l.startsWith("event:"))?.slice(6).trim();
    const data = lines.filter(l => l.startsWith("data:")).map(l => l.slice(5).trimStart()).join("\n");
    if (kind === "error") {
      let detail = data.trim();
      try {
        const parsed = JSON.parse(detail) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const text = [parsed.message, parsed.error].find((v): v is string => typeof v === "string" && v.trim().length > 0);
          if (text) detail = text.trim();
        }
      } catch { /* Plain text SSE error payload. */ }
      throw new Error(`NovelAI stream: ${detail || "generation failed"}`);
    }
    if (!data || data === "[DONE]") return null;
    const parsed = JSON.parse(data);
    return check({ ...parsed, event_type: parsed.event_type ?? kind });
  };
  try {
    if (sse) {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
        let match: RegExpExecArray | null;
        while ((match = /\r?\n\r?\n/.exec(text))) {
          const event = parseSSE(text.slice(0, match.index));
          text = text.slice(match.index + match[0].length);
          if (event) yield event;
        }
        if (text.length > 64 * 1024 * 1024) throw new Error("Generation event is too large");
      }
      text += decoder.decode();
      if (text.trim()) { const event = parseSSE(text); if (event) yield event; }
    } else {
      for await (const frame of messagePackFrames(reader)) {
        const event = check(frame);
        if (event) yield event;
      }
    }
    if (finals.size !== count) throw new Error("The stream ended before all final images arrived.");
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
