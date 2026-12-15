import { zoomAt, type Point } from "./editor-geometry";

type View = { zoom: number; pan: Point };

export const clampZoom = (zoom: number) => Math.max(0.1, Math.min(16, zoom));

function measure(points: Map<number, Point>) {
  const [a, b] = points.values();
  return {
    center: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
    distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
  };
}

/** Points are in screen pixels relative to the viewport center. */
export class ViewportTouches {
  private points = new Map<number, Point>();
  private pinch: (ReturnType<typeof measure> & { view: View }) | null = null;

  // Keep ownership of the last finger until it lifts, even if another joins it.
  get navigating() { return this.pinch !== null; }

  down(id: number, point: Point, view: View) {
    this.points.set(id, point);
    if (this.points.size === 2) this.pinch = { ...measure(this.points), view };
  }

  move(id: number, point: Point): View | null {
    if (!this.points.has(id)) return null;
    this.points.set(id, point);
    const start = this.pinch;
    if (!start || this.points.size !== 2) return null;
    const { center, distance } = measure(this.points);
    const zoom = clampZoom(start.view.zoom * distance / start.distance);
    const anchor = zoomAt(start.view.pan, start.center, zoom / start.view.zoom);
    return {
      zoom,
      pan: { x: anchor.x + center.x - start.center.x, y: anchor.y + center.y - start.center.y },
    };
  }

  up(id: number, view: View) {
    if (!this.points.delete(id)) return false;
    if (!this.points.size) this.pinch = null;
    // Resume without a jump if an extra finger interrupted the pair.
    if (this.points.size === 2) this.pinch = { ...measure(this.points), view };
    return true;
  }
}
