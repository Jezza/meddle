// test/dashboard-icons.test.ts — the app icon's PNGs are icon.svg as `bun run icons` renders it.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { ICON_SIZES, renderIcon } from "../scripts/icons";

const UI = join(import.meta.dir, "../src/dashboard/ui");

/** A PNG's width and height, from its IHDR chunk. */
function pngSize(png: Uint8Array): { width: number; height: number } {
  expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

// Byte for byte, for the pinned resvg on one architecture: another CPU (tiny-skia's SIMD paths) could differ with
// nothing stale.
test("each PNG is icon.svg rendered at its size, so editing the SVG without `bun run icons` fails here", async () => {
  const svg = await Bun.file(join(UI, "icon.svg")).text();
  for (const size of ICON_SIZES) {
    const png = new Uint8Array(await Bun.file(join(UI, `icon-${size}.png`)).arrayBuffer());
    expect(pngSize(png)).toEqual({ width: size, height: size });
    expect(Buffer.compare(Buffer.from(png), renderIcon(svg, size))).toBe(0);
  }
});
