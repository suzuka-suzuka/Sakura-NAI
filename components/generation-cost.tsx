"use client";
import { useStore } from "@/lib/store";
import { estimateCost, GENERATION_TOO_LONG, uncachedVibeCount } from "@/lib/nai/cost";
import { translateUI, useLocale } from "@/lib/i18n";
import { activeGenerationSettings } from "@/lib/nai/image-tools";

export function useGenerationCost() {
  const draft = useStore(s => s.settings);
  const enhancement = useStore(s => s.enhancement);
  const settings = activeGenerationSettings(draft, enhancement);
  const account = useStore(s => s.account);
  const client = useStore(s => s.client);
  const source = settings.imageSource;
  const pendingSize = source?.mode === "infill" && source.focused === true && !source.focusedRegion;
  const cost = estimateCost(settings, account, uncachedVibeCount(settings, client));
  return { ...cost, pendingSize, valid: pendingSize || cost.valid };
}
export function GenerationCost() {
  useLocale();
  const cost = useGenerationCost();
  return <span data-testid="generation-cost" className="whitespace-nowrap text-[12px] font-medium tabular-nums"
    title={translateUI(cost.accountKnown ? "Estimated Anlas cost for the whole batch. The connected service determines the final charge." : "Subscription status unavailable; showing the estimate without a free allowance.")}>
    {cost.pendingSize ? "\u2014" : !cost.valid ? translateUI(GENERATION_TOO_LONG) : translateUI("{0} points", cost.total)}
  </span>;
}
