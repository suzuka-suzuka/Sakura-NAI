import { parseAccount, type AccountInfo } from "./cost";
import { createAbortScope } from "./abort";

export class AccountQueryError extends Error {
  constructor(message: string, readonly status?: number, readonly code?: string) { super(message); }
}

async function readStructuredError(response: Response, token: string): Promise<{ message?: string; code?: string }> {
  const type = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (!type.includes("json")) {
    await response.body?.cancel().catch(() => {});
    return {};
  }
  try {
    const text = (await response.text()).slice(0, 8192);
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const nested = parsed.error && typeof parsed.error === "object" ? (parsed.error as Record<string, unknown>).message : undefined;
    const raw = [parsed.message, nested, typeof parsed.error === "string" ? parsed.error : undefined]
      .find((value): value is string => typeof value === "string" && value.trim().length > 0);
    const message = raw ? raw.trim().replaceAll(token, "[redacted]").slice(0, 240) : undefined;
    const code = typeof parsed.code === "string" && parsed.code.trim() ? parsed.code.trim() : undefined;
    return { message, code };
  } catch {
    return {};
  }
}

/** A successful HTTP response alone is not proof: a proxy may return its HTML homepage. */
export async function queryAccount(cfg: { host: string; token: string }): Promise<AccountInfo> {
  let endpoint: string;
  try {
    const base = new URL(cfg.host.trim());
    if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw new Error();
    endpoint = `${base.href.replace(/\/+$/, "")}/user/subscription`;
  } catch {
    throw new AccountQueryError("Enter a valid HTTP or HTTPS host URL without query parameters.");
  }
  const scope = createAbortScope([], 8000);
  try {
    // Do not retry or follow redirects while checking credentials. Use exactly the configured host.
    const response = await fetch(endpoint, {
      headers: { Authorization: `Bearer ${cfg.token}`, Accept: "application/json" },
      signal: scope.signal, cache: "no-store", redirect: "error",
    });
    if (!response.ok) {
      const structured = await readStructuredError(response, cfg.token);
      const fallback = response.status === 401 ? "Access key is invalid or disabled."
        : response.status === 403 ? "Connection forbidden. Check the server's allowed origins and access permissions."
        : [404, 405, 501].includes(response.status) ? "This server does not support account verification."
        : response.status === 429 ? "The server is busy. Try again shortly."
        : response.status >= 500 ? "The service is unavailable. Try again later."
        : "The server rejected the account query.";
      throw new AccountQueryError(structured.message || fallback, response.status, structured.code);
    }
    try { return parseAccount(await response.json()); }
    catch (error) {
      if (error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name)) throw error;
      throw new AccountQueryError("The server returned invalid account data. Check the host URL.");
    }
  } catch (error) {
    if (error instanceof AccountQueryError) throw error;
    throw new AccountQueryError(scope.signal.aborted || (error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name))
      ? "Connection timed out. Try again."
      : "Cannot reach the server. Check the address, network and allowed origins.");
  } finally { scope.dispose(); }
}
