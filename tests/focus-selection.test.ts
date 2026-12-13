import test from "node:test";
import assert from "node:assert/strict";
import { applyFocusMask, focusAreas, moveFocus, selectFocus } from "../lib/focus-selection";
import { opaqueMask } from "../lib/canvas-tools";
import { focusedRequestSize } from "../lib/nai/focused-inpainting";

test("focus boxes snap in both directions, reject tiny drags and cap area", () => {
  const a = { x: 14, y: 34 }, b = { x: 333, y: 351 };
  const box = { x: 16, y: 32, width: 320, height: 320 };
  assert.deepEqual(selectFocus(a, b, 512, 512), box);
  assert.deepEqual(selectFocus(b, a, 512, 512), box);
  assert.equal(selectFocus(a, { x: 40, y: 510 }, 512, 512), null);
  assert.deepEqual(selectFocus({ x: 0, y: 0 }, { x: 1500, y: 1500 }, 1024, 1024),
    { x: 0, y: 0, width: 768, height: 768 });
  const wide = selectFocus({ x: 0, y: 0 }, { x: 2048, y: 512 }, 2048, 1024)!;
  assert.equal(wide.width / wide.height, 4);
  assert.ok(wide.width * wide.height <= 589824);
});

test("focus context may extend past an image edge, but the request and mask stay inside", () => {
  const box = { x: 96, y: 96, width: 320, height: 320 };
  const moved = moveFocus(box, { x: 800, y: -800 }, 512, 512, 32);
  assert.deepEqual(moved, { ...box, x: 224, y: -32 });
  const { crop, inner } = focusAreas(moved, 32, 512, 512);
  assert.deepEqual(crop, { x: 224, y: 0, width: 288, height: 288 });
  assert.deepEqual(inner, { x: 256, y: 0, width: 256, height: 256 });
  assert.deepEqual(focusedRequestSize(crop.width, crop.height), { width: 1024, height: 1024 });
  assert.deepEqual(moveFocus(moved, { x: 0, y: 0 }, 512, 512, 0), { ...box, x: 192, y: 0 });
});

test("only strokes inside the editable area count, otherwise the whole interior is filled", () => {
  const pixels = new Uint8ClampedArray(128 * 128 * 4);
  const box = { x: 16, y: 16, width: 96, height: 96 };
  const { inner } = focusAreas(box, 32, 128, 128);
  const at = (x: number, y: number) => (y * 128 + x) * 4;
  pixels[at(0,0)+3] = pixels[at(47,64)+3] = 255;
  const empty = pixels.slice();
  assert.equal(applyFocusMask(empty, 128, inner), true);
  const mask = opaqueMask(empty);
  assert.equal(mask.filter((v,i) => i%4 === 0 && v === 255).length, 32 * 32);
  assert.equal(mask[at(48,48)], 255);
  assert.equal(mask[at(79,79)], 255);
  assert.equal(mask[at(80,79)], 0);
  pixels[at(60,60)+3] = 200;
  assert.equal(applyFocusMask(pixels, 128, inner), false);
  assert.equal(pixels[at(60,60)+3], 200);
  assert.equal(pixels.filter(Boolean).length, 1);
  assert.throws(() => applyFocusMask(pixels, 128, focusAreas(box, 48, 128, 128).inner), /Empty/);
});
