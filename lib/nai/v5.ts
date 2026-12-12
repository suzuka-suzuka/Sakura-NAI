import { effectiveEffortSettings } from "./effort";
import { qualityText, negativeText, qualityPreset } from "./presets";
import { Sampler } from "./protocol";
import type { CharacterSetting, GenerationSettings } from "./types";
import { isV5Model, maxSamples } from "./models";
import { translateUI } from "../i18n";
import { isRequestSize } from "./dimensions";
import { normalizePromptSettings, TEXT_MARKER } from "./prompt-weights";

export { TEXT_MARKER };

// Protocol references and capability boundaries are documented in docs/NAI-V5.md.
// Keep V5 capabilities separate from legacy models.

const AUTO_TEXT_MARKER = /(?:^|\s|[,.:[\]{}、。])teXt:(?!:)/;
const PIPE_SENTINEL = "\u{103b9}";
const CHOICE_SENTINEL = "\u{12137}";
const QUOTE_PAIRS: Record<string, string> = { '"': '"', "“": "”", "「": "」", "'": "'", "‘": "’" };
const SINGLE_QUOTE_PREFIX = /[\s,.]/;
const WORD_CHAR = /^[\p{L}\p{N}]/u;
const CJK_CHAR = /[\u3000-\u303F\u3040-\u309F\u30A0-\u30FF\uFF00-\uFF9F\u4E00-\u9FAF\u3400-\u4DBF]/g;

/** Official prompt mixing split: `|` outside `||...||` randomizers; at most 6 segments. */
export function splitPromptParts(text: string): string[] {
  const hidden = text
    .split("||")
    .map((segment, index) => (index % 2 === 1 ? segment.replaceAll("|", PIPE_SENTINEL) : segment))
    .join(CHOICE_SENTINEL);
  const parts = hidden.split("|");
  const merged = parts.length > 5 ? [...parts.slice(0, 5), parts.slice(5).join("|")] : parts;
  return merged.map(part => part.replaceAll(PIPE_SENTINEL, "|").replaceAll(CHOICE_SENTINEL, "||"));
}

/** Extract quoted text following official V5 rules (5 quote styles + apostrophe handling). */
function quotedTexts(text: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    const open = text[i];
    const close = QUOTE_PAIRS[open];
    const opens = close !== undefined && (open !== "'" || i === 0 || SINGLE_QUOTE_PREFIX.test(text[i - 1]));
    if (!opens) { i++; continue; }
    const apostrophe = close === "'" || close === "’";
    let j = i + 1;
    while (
      j < text.length &&
      (text[j] !== close || (apostrophe && j + 1 < text.length && WORD_CHAR.test(text.slice(j + 1))))
    ) j++;
    if (j >= text.length) { i++; continue; }
    const content = text.slice(i + 1, j).trim();
    if (content) out.push(content);
    i = j + 1;
  }
  return out;
}

function splitCharacterRows<T extends Pick<CharacterSetting, "center">>(list: T[]): T[][] {
  if (list.length <= 1) return [list];
  const spread = list[list.length - 1].center.y - list[0].center.y;
  let at = 1;
  let gap = -1;
  for (let i = 1; i < list.length; i++) {
    const d = list[i].center.y - list[i - 1].center.y;
    if (d > gap) { gap = d; at = i; }
  }
  if (spread <= 0.15 && gap <= 0.1) return [list];
  return [...splitCharacterRows(list.slice(0, at)), ...splitCharacterRows(list.slice(at))];
}

function autoTextQuotes(
  prompt: string,
  chars: Pick<CharacterSetting, "prompt" | "center">[],
  useCoords: boolean,
): string[] {
  const ordered = useCoords
    ? splitCharacterRows([...chars].sort((a, b) => a.center.y - b.center.y))
        .flatMap(row => [...row].sort((a, b) => a.center.x - b.center.x))
    : chars;
  const groups = [quotedTexts(prompt), ...ordered.map(c => quotedTexts(c.prompt))];
  const all = groups.flat().join("");
  const cjk = all.match(CJK_CHAR)?.length ?? 0;
  if (cjk > 0 && cjk / all.length > 0.3) return groups.flatMap(g => [...g].reverse());
  return groups.flat();
}

/** Official V5 auto text: collect quoted text from segment 1 and enabled characters into `teXt: ...`. */
export function addAutoText(
  text: string,
  characters: Pick<CharacterSetting, "prompt" | "center" | "enabled">[],
  useCoords: boolean,
): string {
  const chars = characters.filter(c => c.enabled && c.prompt.trim());
  if (TEXT_MARKER.test(text) || chars.some(c => TEXT_MARKER.test(c.prompt))) return text;
  const parts = splitPromptParts(text);
  const quotes = autoTextQuotes(parts[0], chars, useCoords);
  if (!quotes.length) return text;
  const block = `teXt: ${quotes.join("\n\n")}`;
  const head = parts[0].replace(/[\s,]+$/, "");
  parts[0] = head ? `${head}, ${block}` : block;
  return parts.join("|");
}

/** Strip an auto-generated `teXt: ...` block during PNG import when it matches the extracted quotes. */
export function removeAutoText(
  text: string,
  characters: Pick<CharacterSetting, "prompt" | "center" | "enabled">[],
  useCoords: boolean,
): string {
  const chars = characters.filter(c => c.enabled && c.prompt.trim());
  return splitPromptParts(text)
    .map(part => {
      const match = AUTO_TEXT_MARKER.exec(part);
      if (!match) return part;
      const head = part.slice(0, match.index);
      const block = part.slice(match.index + match[0].length).trim();
      if (block !== autoTextQuotes(head, chars, useCoords).join("\n\n")) return part;
      return head.replace(/[\s,]+$/, "");
    })
    .join("|");
}

const withSuffix = (text: string, suffix: string) =>
  !suffix ? text : text ? `${text}, ${suffix}` : suffix;

function v5QualitySuffix(s: Pick<GenerationSettings, "qualityToggle" | "qualityPreset" | "transparentBackground">) {
  const q = qualityText(s);
  if (!s.transparentBackground) return q;
  return q ? `transparent background, ${q}` : "transparent background";
}

function applyQualitySuffix(text: string, suffix: string): string {
  if (!suffix) return text;
  const parts = splitPromptParts(text);
  const first = parts[0];
  const marker = TEXT_MARKER.exec(first);
  if (!marker) {
    parts[0] = withSuffix(first, suffix);
  } else {
    const segments = first.split(TEXT_MARKER);
    segments[0] = withSuffix(segments[0], suffix);
    const sep = /^text:/i.test(marker[0]) && segments[0] ? `, ${marker[0]}` : marker[0];
    parts[0] = segments.join(sep);
  }
  return parts.join("|");
}

/** Keep user text verbatim; assemble in official V5 order: Furry prefix -> Auto text -> Transparent + Quality tags. */
export function v5Prompt(s: GenerationSettings) {
  let text = s.prompt;
  if (s.promptMode === "furry" && !text.startsWith("fur dataset") && !text.startsWith("background dataset")) {
    text = `fur dataset, ${text}`;
  }
  if (s.autoText !== false) {
    text = addAutoText(text, s.characters, s.useCoords !== false);
  }
  return applyQualitySuffix(text, v5QualitySuffix(s));
}

export function buildV5Payload(s: GenerationSettings, seed: number) {
  s = normalizePromptSettings(effectiveEffortSettings(s));
  if (!isV5Model(s.model)) throw new Error("Not a V5 model");
  if (!isRequestSize(s)) throw new Error(translateUI("Invalid generation dimensions"));
  if (!Number.isInteger(s.nSamples) || s.nSamples < 1 || s.nSamples > maxSamples(s.width, s.height))
    throw new Error(translateUI("This resolution supports at most {0} images per batch.", maxSamples(s.width, s.height)));
  if (!Number.isInteger(s.steps) || s.steps < 1 || s.steps > 50 || !Number.isFinite(s.scale) || s.scale < 1 || s.scale > 10)
    throw new Error(translateUI("V5 needs 1–50 steps and guidance between 1 and 10."));
  const characters = s.characters.filter(c => c.enabled && c.prompt.trim());
  if (characters.length > 22) throw new Error(translateUI("V5 supports at most 22 enabled characters."));
  const centers = characters.map(c => {
    if (![c.center.x, c.center.y].every(v => Number.isFinite(v) && v >= 0 && v <= 1))
      throw new Error(translateUI("Character coordinates must be between 0 and 1."));
    return [{ x: c.center.x, y: c.center.y }];
  });
  const input = v5Prompt(s);
  const negative = [negativeText(s), s.negativePrompt].filter(Boolean).join(", ");
  const useCoords = s.useCoords !== false && characters.length > 0;
  return {
    input,
    model: s.model,
    action: "generate",
    parameters: {
      params_version: 4,
      qualityPresetId: qualityPreset(s),
      ucPresetId: ({ 0: "heavy", 1: "light", 2: "human", 3: "none", 4: "furry" } as const)[s.ucPreset],
      ...(qualityPreset(s) === "light" ? { tag_hint_qt: 3 } : {}),
      ...(s.ucPreset === 0 ? { tag_hint_uc_preset: 2 } : {}),
      width: s.width, height: s.height,
      steps: s.steps, scale: s.scale, seed, n_samples: s.nSamples,
      sampler: s.sampler === Sampler.DDIM ? Sampler.EULER_ANC : s.sampler,
      noise_schedule: "karras", cfg_rescale: s.cfgRescale,
      dynamic_thresholding: false,
      legacy: false, legacy_uc: false, legacy_v3_extend: false,
      deliberate_euler_ancestral_bug: false, prefer_brownian: true,
      negative_prompt: negative,
      use_coords: useCoords,
      characterPrompts: characters.map(c => ({ prompt: c.prompt, uc: c.uc, center: c.center, enabled: true })),
      v4_prompt: {
        caption: { base_caption: input, char_captions: characters.map((c, i) => ({ char_caption: c.prompt, centers: centers[i] })) },
        use_coords: useCoords, use_order: true,
      },
      v4_negative_prompt: {
        caption: { base_caption: negative, char_captions: characters.map((c, i) => ({ char_caption: c.uc, centers: centers[i] })) },
        legacy_uc: false,
      },
      straight_alpha: true,
      tag_hint_transparent_background: s.transparentBackground || /\b(?:transparent background|has alpha|alpha transparency)\b/i.test(s.prompt),
      image_format: "png",
      stream: "msgpack",
    },
  };
}
