import test from "node:test";
import assert from "node:assert/strict";
import { ViewportTouches } from "../lib/viewport-touch";

const view = { zoom: 2, pan: { x: 12, y: -20 } };

test("pinching follows the moving midpoint from the first finger's latest position", () => {
  const touches = new ViewportTouches();
  touches.down(1, { x: 0, y: 0 }, view);
  assert.equal(touches.move(1, { x: 20, y: 10 }), null);
  assert.equal(touches.navigating, false);
  touches.down(2, { x: 60, y: 10 }, view);
  assert.equal(touches.navigating, true);
  // The midpoint moves from (40, 10) to (50, 30) as the distance doubles.
  touches.move(1, { x: 10, y: 30 });
  const next = touches.move(2, { x: 90, y: 30 })!;
  assert.deepEqual(next, { zoom: 4, pan: { x: -6, y: -30 } });
  touches.move(2, { x: 60, y: 10 });
  assert.deepEqual(touches.move(1, { x: 20, y: 10 }), view);
});

test("two fingers pan at constant separation and only release the tool after both lift", () => {
  const touches = new ViewportTouches();
  touches.down(1, { x: 10, y: -10 }, view);
  touches.down(2, { x: 10, y: 40 }, view);
  touches.move(1, { x: 30, y: -50 });
  const next = touches.move(2, { x: 30, y: 0 })!;
  assert.deepEqual(next, { zoom: 2, pan: { x: 32, y: -60 } });
  assert.equal(touches.up(1, next), true);
  assert.equal(touches.up(1, next), false);
  assert.equal(touches.move(2, { x: 0, y: 0 }), null);
  assert.equal(touches.navigating, true);
  touches.down(3, { x: 0, y: 80 }, next);
  assert.deepEqual(touches.move(3, { x: 0, y: 80 }), next);
  touches.up(3, next);
  touches.up(2, next);
  assert.equal(touches.navigating, false);
  touches.down(4, { x: 10, y: 10 }, next);
  assert.equal(touches.navigating, false);
});

test("an extra finger pauses navigation and the remaining pair resumes without jumping", () => {
  const touches = new ViewportTouches();
  touches.down(1, { x: -50, y: 0 }, view);
  touches.down(2, { x: 50, y: 0 }, view);
  const next = touches.move(2, { x: 150, y: 0 })!;
  touches.down(3, { x: 30, y: 20 }, next);
  assert.equal(touches.move(2, { x: 10, y: 20 }), null);
  touches.up(1, next);
  assert.deepEqual(touches.move(3, { x: 30, y: 20 }), next);
  assert.equal(touches.move(3, { x: 50, y: 20 })?.zoom, 8);
});

test("coincident touches stay finite and clamped zoom uses the actual scale for panning", () => {
  const touches = new ViewportTouches();
  touches.down(1, { x: -40, y: 0 }, view);
  touches.down(2, { x: 40, y: 0 }, view);
  const min = touches.move(2, { x: -40, y: 0 })!;
  assert.equal(min.zoom, 0.1);
  assert.equal(min.pan.x, -40 + view.pan.x * 0.1 / view.zoom);
  const max = touches.move(2, { x: 760, y: 0 })!;
  assert.deepEqual(max, { zoom: 16, pan: { x: 456, y: -160 } });
});
