"use client";

import { useImperativeHandle, useRef, useState } from "react";
import type { Frame, Point } from "@/lib/editor-geometry";
import { focusAreas, moveFocus, selectFocus } from "@/lib/focus-selection";
import { translateUI as t } from "@/lib/i18n";

type Drag = { pointer: number; start: Point; moving: boolean };
type Props = {
  ref?: React.Ref<{ cancel: () => void }>;
  width: number; height: number; scale: number; active: boolean;
  box: Frame | null; context: number;
  onChange: (box: Frame | null) => void;
};

const path = (r: Frame) => `M${r.x} ${r.y}h${r.width}v${r.height}h${-r.width}Z`;

export function FocusOverlay({ ref, width, height, scale, active, box, context, onChange }: Props) {
  const drag = useRef<Drag | null>(null);
  const [draft, setDraft] = useState<Frame | null>();
  const cancel = () => { drag.current = null; setDraft(undefined); };
  useImperativeHandle(ref, () => ({ cancel }));
  const selection = draft === undefined ? box : draft;
  const areas = selection && focusAreas(selection, context, width, height);
  const radius = 6 / (scale || 1);
  const point = (e: React.PointerEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return { x: (e.clientX - rect.left) * width / rect.width, y: (e.clientY - rect.top) * height / rect.height };
  };
  const down = (e: React.PointerEvent<SVGSVGElement>) => {
    if (e.button !== 0 || drag.current) return;
    const start = point(e);
    const handle = (e.target as SVGElement).getAttribute("data-corner");
    const moving = !!box && !handle && start.x >= box.x && start.y >= box.y &&
      start.x <= box.x + box.width && start.y <= box.y + box.height;
    if (handle && box) {
      start.x = handle.includes("w") ? box.x + box.width : box.x;
      start.y = handle.includes("n") ? box.y + box.height : box.y;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { pointer: e.pointerId, start, moving };
  };
  const update = (e: React.PointerEvent<SVGSVGElement>, finish: boolean) => {
    const current = drag.current;
    if (!current || e.pointerId !== current.pointer) return;
    const end = point(e), { start, moving } = current;
    const next = moving && box
      ? moveFocus(box, { x: end.x - start.x, y: end.y - start.y }, width, height, context)
      : selectFocus(start, end, width, height);
    if (!finish) return setDraft(next);
    drag.current = null;
    setDraft(undefined);
    onChange(next);
  };

  return <svg viewBox={`0 0 ${width} ${height}`} aria-label={t("Focus selection")}
    className="absolute inset-0 z-40 h-full w-full touch-none"
    style={{ pointerEvents: active ? "auto" : "none", cursor: "crosshair" }}
    onPointerDown={down} onPointerMove={e => update(e, false)} onPointerUp={e => update(e, true)}
    onLostPointerCapture={cancel}>
    {areas && <>
      <path fill="rgba(0,0,0,.4)" fillRule="evenodd" d={path({ x: 0, y: 0, width, height }) + path(areas.crop)} />
      <path fill="rgba(239,68,68,.32)" fillRule="evenodd" d={path(areas.crop) + path(areas.inner)} />
      <rect {...areas.inner} fill="none" stroke="white" strokeDasharray="5 4" vectorEffect="non-scaling-stroke" />
      <rect {...areas.crop} fill="transparent" stroke="white" strokeWidth={2} vectorEffect="non-scaling-stroke" style={{ cursor: "move" }} />
      {active && ["nw", "ne", "sw", "se"].map(corner => <circle key={corner} data-corner={corner}
        cx={areas.crop.x + (corner.includes("e") ? areas.crop.width : 0)}
        cy={areas.crop.y + (corner.includes("s") ? areas.crop.height : 0)}
        r={radius} fill="white" stroke="#222" vectorEffect="non-scaling-stroke"
        style={{ cursor: corner === "nw" || corner === "se" ? "nwse-resize" : "nesw-resize" }} />)}
    </>}
  </svg>;
}
