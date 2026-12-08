"use client";

import { useEffect, useId, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, ExternalLink, Megaphone, X } from "lucide-react";
import { useLocale } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { cn } from "@/lib/utils";

const MAINTENANCE_START = Date.parse("2026-12-08T17:00:00Z"); // 北京时间 2026-12-09 01:00
const PRE_NOTICE_START = MAINTENANCE_START - 2 * 60 * 60 * 1000; // 提前 2 小时（北京时间 2026-12-08 23:00）
const MAINTENANCE_END = Date.parse("2026-12-08T23:00:00Z"); // 北京时间 2026-12-09 07:00
const NOTICE_URL = "https://status.novelai.net/pages/maintenance/654839612cedb404d4d5f578/6b1331de21e01b03cf7902e2";
const STATUS_URL = "https://status.novelai.net/";
const SESSION_KEY_PREFIX = "sakura-nai-web-maint-20261208-";

type Phase = "upcoming" | "active" | "ended";

type NoticeSnapshot = {
  now: number;
  phase: Phase;
  modalOpen: boolean;
};

const SERVER_SNAPSHOT: NoticeSnapshot | null = null;

function computePhase(ts: number): Phase {
  if (ts < PRE_NOTICE_START || ts >= MAINTENANCE_END) return "ended";
  if (ts >= MAINTENANCE_START) return "active";
  return "upcoming";
}

function readSeen(phase: "upcoming" | "active"): boolean {
  if (typeof window === "undefined") return true;
  try {
    return window.sessionStorage.getItem(`${SESSION_KEY_PREFIX}${phase}`) === "1";
  } catch {
    return false;
  }
}

function markSeen(phase: "upcoming" | "active") {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(`${SESSION_KEY_PREFIX}${phase}`, "1");
  } catch {
    // Ignore storage errors (e.g. private browsing).
  }
}

let snapshot: NoticeSnapshot | null = null;
let lastEvaluatedPhase: Phase | null = null;
let tickTimer: ReturnType<typeof setInterval> | null = null;
const listeners = new Set<() => void>();

function emit() {
  listeners.forEach((listener) => listener());
}

function syncClock() {
  const now = Date.now();
  const phase = computePhase(now);
  let modalOpen = snapshot?.modalOpen ?? false;

  if (phase === "ended") {
    modalOpen = false;
  } else if (phase !== lastEvaluatedPhase) {
    if (!readSeen(phase)) {
      markSeen(phase);
      modalOpen = true;
    }
  }

  lastEvaluatedPhase = phase;
  snapshot = { now, phase, modalOpen };
  emit();
}

function getClientSnapshot(): NoticeSnapshot | null {
  return snapshot;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1 && typeof window !== "undefined") {
    syncClock();
    tickTimer = setInterval(syncClock, 30_000);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  };
}

function openMaintenanceModal() {
  const cur = getClientSnapshot();
  if (!cur || cur.phase === "ended") return;
  snapshot = { ...cur, modalOpen: true };
  emit();
}

function closeMaintenanceModal() {
  const cur = getClientSnapshot();
  if (!cur || !cur.modalOpen) return;
  snapshot = { ...cur, modalOpen: false };
  emit();
}

function formatCountdown(now: number, phase: "upcoming" | "active", isZh: boolean): string {
  const target = phase === "active" ? MAINTENANCE_END : MAINTENANCE_START;
  const diffMs = Math.max(0, target - now);
  const totalMinutes = Math.ceil(diffMs / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;

  if (isZh) {
    const duration =
      hours > 0 ? (minutes > 0 ? `${hours} 小时 ${minutes} 分钟` : `${hours} 小时`) : `${minutes} 分钟`;
    return phase === "active" ? `距离预计结束约 ${duration}` : `距离维护开始约 ${duration}`;
  }
  const duration = hours > 0 ? (minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`) : `${minutes}m`;
  return phase === "active" ? `Est. ${duration} remaining` : `Starts in ~${duration}`;
}

export function MaintenanceNotice() {
  const locale = useLocale();
  const isZh = locale === "zh-CN";
  const state = useSyncExternalStore(subscribe, getClientSnapshot, () => SERVER_SNAPSHOT);
  const titleId = useId();

  const modalOpen = Boolean(state && state.phase !== "ended" && state.modalOpen);

  useEffect(() => {
    if (!modalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        closeMaintenanceModal();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
    };
  }, [modalOpen]);

  if (!state || state.phase === "ended") return null;

  const isActive = state.phase === "active";
  const countdown = formatCountdown(state.now, state.phase, isZh);

  return (
    <>
      <div
        role="region"
        aria-label={isZh ? "NovelAI 官方维护通知" : "NovelAI Scheduled Maintenance"}
        className={cn(
          "shrink-0 border-b px-3 py-2 text-[12.5px] leading-snug sm:px-4",
          isActive
            ? "border-danger/35 bg-danger/12 text-fg"
            : "border-warn/35 bg-warn/12 text-fg",
        )}
      >
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span
              className={cn(
                "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-bold",
                isActive ? "bg-danger/20 text-danger" : "bg-warn/20 text-warn",
              )}
            >
              {isActive ? <AlertTriangle className="size-3" /> : <Megaphone className="size-3" />}
              {isZh
                ? isActive
                  ? "官方维护中"
                  : "维护预告"
                : isActive
                  ? "Maintenance Active"
                  : "Upcoming Maintenance"}
            </span>
            <p className="min-w-0 text-fg-2">
              {isZh ? (
                isActive ? (
                  <>
                    NovelAI 官方正在例行维护（预计北京时间 <strong className="text-fg">12月9日 07:00</strong> 前恢复），期间绘图暂不可用。
                  </>
                ) : (
                  <>
                    NovelAI 官方将于北京时间 <strong className="text-fg">12月9日 01:00 – 07:00</strong> 停服维护（最长约 6 小时），期间无法出图。
                  </>
                )
              ) : isActive ? (
                <>
                  NovelAI is undergoing major maintenance (expected to finish before <strong className="text-fg">23:00 UTC</strong>). Image generation is temporarily unavailable.
                </>
              ) : (
                <>
                  NovelAI scheduled major maintenance on <strong className="text-fg">Dec 8, 17:00 – 23:00 UTC</strong> (up to 6h). Image generation will be unavailable.
                </>
              )}
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={openMaintenanceModal}
              className="cursor-pointer rounded-full border border-border bg-surface/70 px-2.5 py-0.5 text-[11.5px] font-semibold text-fg transition-colors hover:bg-surface-2"
            >
              {isZh ? "查看详情" : "Details"}
            </button>
            <a
              href={NOTICE_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-[11.5px] font-semibold text-accent hover:underline"
            >
              {isZh ? "官方通知" : "Official Notice"}
              <ExternalLink className="size-3" />
            </a>
          </div>
        </div>
      </div>

      {modalOpen &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            className="nai-modal-shell fixed inset-0 z-[60] flex items-center justify-center p-4"
            data-state="open"
          >
            <div
              className="absolute inset-0 bg-black/60 backdrop-blur-sm"
              style={{ animation: "fadeIn var(--duration-fast) var(--ease-out)" }}
              onClick={closeMaintenanceModal}
            />
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby={titleId}
              className={cn(
                "nai-modal-panel relative z-10 min-h-0 w-full max-w-lg overflow-y-auto overscroll-contain rounded-[var(--radius-card-lg)] border bg-surface p-5 shadow-2xl outline-none sm:p-6",
                isActive ? "border-danger/45" : "border-border",
              )}
              style={{ animation: "fadeUp var(--duration-base) var(--ease-out)" }}
            >
              <div className="mb-3 flex items-start justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[12px] font-bold",
                      isActive ? "bg-danger/15 text-danger" : "bg-warn/15 text-warn",
                    )}
                  >
                    {isActive ? <AlertTriangle className="size-3.5" /> : <Megaphone className="size-3.5" />}
                    {isZh
                      ? isActive
                        ? "NovelAI 官方维护中"
                        : "NovelAI 官方维护预告"
                      : isActive
                        ? "NovelAI Maintenance In Progress"
                        : "NovelAI Scheduled Maintenance"}
                  </span>
                  <span className="text-[12px] font-medium text-muted">{countdown}</span>
                </div>
                <IconButton
                  label={isZh ? "关闭" : "Close"}
                  size="sm"
                  onClick={closeMaintenanceModal}
                  className="-mr-1 -mt-1"
                >
                  <X />
                </IconButton>
              </div>

              <h2
                id={titleId}
                className="font-[family-name:var(--font-display)] text-[19px] font-bold tracking-[-0.02em] text-fg"
              >
                {isZh
                  ? isActive
                    ? "NovelAI 官方正在进行大规模例行维护"
                    : "NovelAI 官方即将进行全站停服维护"
                  : isActive
                    ? "NovelAI is currently undergoing major maintenance"
                    : "NovelAI has scheduled major maintenance"}
              </h2>

              <p className="mt-2 text-[13.5px] leading-relaxed text-fg-2">
                {isZh
                  ? isActive
                    ? "当前 NovelAI 上游服务器正在维护，所有出图与账号验证请求均会暂时失败。这属于官方停服维护，并非本站或您的密钥异常。"
                    : "为提升服务长期稳定性，NovelAI 官方将于今晚凌晨进行全站停服维护。维护期间无法生成图片，请提前做好安排。"
                  : isActive
                    ? "NovelAI's upstream servers are currently offline for maintenance. Generation and token checks will temporarily fail until maintenance completes."
                    : "NovelAI.net will undergo major maintenance focused on long-term service stability. Image generation and API access will be unavailable during this window."}
              </p>

              <div className="mt-4 space-y-2.5 rounded-[12px] border border-border-soft bg-surface-2/80 p-3.5 text-[13px]">
                <div>
                  <div className="text-[11.5px] font-semibold text-muted">
                    {isZh ? "维护时间（北京时间）" : "Maintenance Window (UTC+8 / Beijing)"}
                  </div>
                  <div className="mt-0.5 font-semibold text-fg">
                    {isZh
                      ? "2026年12月9日（周三）01:00 – 07:00（最长约 6 小时）"
                      : "Dec 9, 2026 (Wed) 01:00 – 07:00 CST (up to 6 hours)"}
                  </div>
                </div>
                <div>
                  <div className="text-[11.5px] font-semibold text-muted">
                    {isZh ? "官方原定时间（UTC）" : "Official Schedule (UTC)"}
                  </div>
                  <div className="mt-0.5 font-mono text-[12.5px] text-fg-2">
                    Dec 8, 2026 17:00 – 23:00 UTC
                  </div>
                </div>
                <div>
                  <div className="text-[11.5px] font-semibold text-muted">
                    {isZh ? "受影响范围" : "Affected Services"}
                  </div>
                  <div className="mt-0.5 text-fg-2">
                    {isZh
                      ? "NovelAI 绘图、小说生成、登录与支付全站不可用；您的本地图库和密钥配置不受影响，维护结束后自动恢复。"
                      : "All of NovelAI.net (Image Generation, Text Generation, Login, Payments, Explore). Your local gallery and saved key remain safe."}
                  </div>
                </div>
              </div>

              <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex flex-wrap items-center gap-2">
                  <a
                    href={NOTICE_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex h-9 items-center gap-1.5 rounded-[9px] border border-border bg-surface-2 px-3 text-[13px] font-semibold text-accent transition-colors hover:bg-surface-3"
                  >
                    {isZh ? "查看官方维护通知" : "Official Notice"}
                    <ExternalLink className="size-3.5" />
                  </a>
                  <a
                    href={STATUS_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex h-9 items-center gap-1 rounded-[9px] px-2.5 text-[13px] font-semibold text-fg-2 transition-colors hover:bg-surface-2 hover:text-fg"
                  >
                    {isZh ? "官方状态页" : "Status Page"}
                    <ExternalLink className="size-3.5" />
                  </a>
                </div>
                <Button size="sm" onClick={closeMaintenanceModal} className="w-full sm:w-auto">
                  {isZh ? "我知道了" : "Got it"}
                </Button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
