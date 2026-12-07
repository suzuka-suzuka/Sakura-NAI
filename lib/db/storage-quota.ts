export function isQuotaExceeded(error: unknown): boolean {
  return typeof error === "object" && error !== null && "name" in error && error.name === "QuotaExceededError";
}

/** Report site-wide storage pressure only when the browser has a usable estimate. */
export async function highStorageUsagePercent(): Promise<number | undefined> {
  try {
    const estimate = await globalThis.navigator?.storage?.estimate?.();
    const usage = estimate?.usage, quota = estimate?.quota;
    if (usage === undefined || quota === undefined || !Number.isFinite(usage) || !Number.isFinite(quota) || quota <= 0) return;
    if (usage / quota >= 0.9) return Math.min(100, Math.round(100 * (usage / quota)));
  } catch {
    // Browsers can deny access to storage estimates.
  }
}
