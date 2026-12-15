"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { zoomAt, type Point } from "./editor-geometry";
import { clampZoom, ViewportTouches } from "./viewport-touch";

function touchPoint(e: React.PointerEvent<HTMLDivElement>) {
  const r = e.currentTarget.getBoundingClientRect();
  return { x: e.clientX - r.left - r.width / 2, y: e.clientY - r.top - r.height / 2 };
}

export function useImageViewport(width: number, height: number, cancelTool?: () => void) {
  const [node, container] = useState<HTMLDivElement | null>(null);
  const [fit, setFit] = useState(0);
  const [view, setView] = useState({ zoom: 1, pan: { x: 0, y: 0 } });
  const [drag, setDrag] = useState<(Point & { pan: Point }) | null>(null);
  const touches = useRef(new ViewportTouches());
  useEffect(() => {
    if (!node) return;
    const observer = new ResizeObserver(([e]) => setFit(Math.max(0, Math.min((e.contentRect.width - 48) / width, (e.contentRect.height - 48) / height))));
    observer.observe(node);
    return () => observer.disconnect();
  }, [node, width, height]);
  const changeZoom = useCallback((value: number, pointer: Point = { x: 0, y: 0 }, relative = false) => {
    setView(old => {
      const zoom = clampZoom(relative ? old.zoom * value : value);
      return { zoom, pan: zoomAt(old.pan, pointer, zoom / old.zoom) };
    });
  }, []);
  useEffect(() => {
    if (!node) return;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      if (drag) return;
      const r = node.getBoundingClientRect();
      const delta = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? r.height : 1);
      changeZoom(Math.exp(-Math.max(-200, Math.min(200, delta)) * 0.002), { x: e.clientX - r.left - r.width / 2, y: e.clientY - r.top - r.height / 2 }, true);
    };
    node.addEventListener("wheel", wheel, { passive: false });
    return () => node.removeEventListener("wheel", wheel);
  }, [node, changeZoom, drag]);
  const startPan = (e: React.PointerEvent) => { setDrag({ x: e.clientX, y: e.clientY, pan: { ...view.pan } }); e.currentTarget.setPointerCapture(e.pointerId); };
  const movePan = (e: React.PointerEvent) => {
    if (!drag) return false;
    const d = drag;
    setView(v => ({ ...v, pan: { x: d.pan.x + e.clientX - d.x, y: d.pan.y + e.clientY - d.y } }));
    return true;
  };
  const endPan = () => setDrag(null);
  const reset = () => setView({ zoom: 1, pan: { x: 0, y: 0 } });
  // Intercept touches before the canvas, crop handles or focus overlay can act on them.
  const finishTouch = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== "touch") return;
    const navigating = touches.current.navigating;
    if (!touches.current.up(e.pointerId, view)) return;
    if (navigating || e.type !== "pointerup") {
      e.stopPropagation();
      if (!navigating) { endPan(); cancelTool?.(); }
    }
  };
  const touchHandlers: React.DOMAttributes<HTMLDivElement> = {
    onPointerDownCapture(e) {
      if (e.pointerType !== "touch") return;
      const navigating = touches.current.navigating;
      touches.current.down(e.pointerId, touchPoint(e), view);
      e.currentTarget.setPointerCapture(e.pointerId);
      if (!touches.current.navigating) return;
      e.stopPropagation();
      if (!navigating) { endPan(); cancelTool?.(); }
    },
    onPointerMoveCapture(e) {
      if (e.pointerType !== "touch") return;
      const next = touches.current.move(e.pointerId, touchPoint(e));
      if (touches.current.navigating) e.stopPropagation();
      if (next) setView(next);
    },
    onPointerUpCapture: finishTouch,
    onPointerCancelCapture: finishTouch,
    onLostPointerCaptureCapture: finishTouch,
  };
  return { container, zoom: view.zoom, fit, scale: fit * view.zoom, pan: view.pan, panning: !!drag, startPan, movePan, endPan, changeZoom, reset, touchHandlers,
    style: { width: width * fit, height: height * fit, left: "50%", top: "50%", transform: `translate(-50%, -50%) translate(${view.pan.x}px, ${view.pan.y}px) scale(${view.zoom})` } };
}
