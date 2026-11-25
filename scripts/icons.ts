// scripts/icons.ts — `bun run icons`: renders the app icon's PNGs (icon-<size>.png) from src/dashboard/ui/icon.svg, for
// the dashboard's manifest. The PNGs are committed; rerun this after editing the SVG.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Resvg } from "@resvg/resvg-js";

/** The sizes the manifest names. */
export const ICON_SIZES = [192, 512] as const;

/** `svg` rendered as a `size`×`size` PNG. */
export function renderIcon(svg: string, size: number): Buffer {
  return new Resvg(svg, { fitTo: { mode: "width", value: size } }).render().asPng();
}

if (import.meta.main) {
  const ui = join(import.meta.dir, "../src/dashboard/ui");
  const svg = await Bun.file(join(ui, "icon.svg")).text();
  for (const size of ICON_SIZES) {
    const path = join(ui, `icon-${size}.png`);
    writeFileSync(path, renderIcon(svg, size));
    console.log(path);
  }
}
