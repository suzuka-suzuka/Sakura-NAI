"use client";

import { useStore } from "@/lib/store";
import { translateUI as t } from "@/lib/i18n";
import { isV3Model, migrateSmea, resolveSmea, supportsSmea } from "@/lib/nai/models";
import { focusedRequestSettings } from "@/lib/nai/focused-inpainting";
import { SwitchRow } from "@/components/ui/switch";

export function SmeaControls() {
  const draft = useStore(s => s.settings), patch = useStore(s => s.patchSettings);
  if (!isV3Model(draft.model)) return null;
  const settings = focusedRequestSettings(migrateSmea(draft));
  const { sm } = resolveSmea(settings);
  const disabled = !supportsSmea(settings);
  return <div className="space-y-2">
    <SwitchRow label={t("Auto SMEA")} disabled={disabled} checked={settings.autoSmea}
      onCheckedChange={autoSmea => patch({ autoSmea, smea: settings.smea ?? false })} />
    <SwitchRow label="SMEA" disabled={disabled} checked={sm}
      onCheckedChange={smea => patch({ smea, autoSmea: false })} />
    {sm && <SwitchRow label="DYN" checked={settings.smeaDyn} onCheckedChange={smeaDyn => patch({ smeaDyn })} />}
  </div>;
}
