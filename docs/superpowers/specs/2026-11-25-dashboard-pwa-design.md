# Dashboard as an installable app

## Intent

On a phone, the dashboard is a bookmark: a browser tab with an address bar that the keyboard squeezes the composer
against. Firefox for Android installs a site that serves a web app manifest over HTTPS as an app of its own: a
home-screen icon, its own window without browser chrome, its own entry in the app switcher. Give the dashboard a
manifest and an icon, so that it installs that way.

meddle has no mark yet (the sidebar's "meddle" is plain text). The icon is its first one, also used as the tab's favicon.

Non-goals: offline use, a service worker, push notifications, iOS (`apple-touch-icon`), using the mark anywhere else in
the UI.

## The icon

Picked from mockups (directions A–H; key words mesh, AI sparkle, movement, harden, parallel): **A, Mesh spark**, on the
**dark tile**.

- A four-point sparkle (concave sides, gradient `#c3d3ff` → `#5b83e0`, outlined in the tile colour) at the centre of a
  mesh: eight nodes on an octagon (four larger at the sparkle's tips, four smaller between), joined as an octagon ring
  and an inner diamond, in `#7d9fe6` at 55%.
- Tile `#18191d` (the dashboard's dark `--bg`). Drawn on a 100×100 square, full bleed, the mark within a centred circle
  of 65% of the width (inside the maskable safe zone's 80%), so any launcher shape crops only background.
- Favicon: the same mark on a rounded tile, which follows the page's scheme: dark tile in dark mode, white tile with
  the mark in `#2f5fd0` / `#5b83e0` → `#2346a8` in light mode (a `prefers-color-scheme` rule inside the SVG).

## Approaches (for the PNGs)

Launchers want PNGs; Bun cannot rasterise SVG.

- **Picked:** a script, `scripts/icons.ts`, renders the PNGs from the SVG with `@resvg/resvg-js` (new devDependency);
  the PNGs are committed, so a checkout and the binary only read files. Edit the SVG, rerun it.
- Render once by hand with a headless Chromium: no dependency, but no repeatable way to redo it.
- SVG only in the manifest: Firefox or the launcher may not install it and fall back to a plain shortcut.

## Design

Files, beside `index.html` in `src/dashboard/ui/`:

- `icon.svg`: the app icon (source of the PNGs). `favicon.svg`: the favicon.
- `icon-192.png`, `icon-512.png`: rendered by `bun run icons` (a `package.json` script running `scripts/icons.ts`).
- `manifest.webmanifest`: `name` and `short_name` "meddle", `id`, `start_url` and `scope` "/", `display`
  "standalone", `background_color` and `theme_color` `#18191d`, icons 192 and 512 with purpose `any` and 512 again
  with purpose `maskable`.

`index.html` gains `<link rel="manifest" crossorigin="use-credentials">`, `<link rel="icon" type="image/svg+xml">`
with `icon-192.png` as a PNG fallback (Firefox for Android's own icon loader may not decode SVG), and two `theme-color`
metas with `media` for light (`#ffffff`) and dark (`#18191d`).

The proxy sits behind authentication (README, Dashboard). A browser fetches the manifest with credentials omitted
unless the link says `use-credentials`, and an omitted cookie or basic-auth header would get the manifest a 401 or a
login page, and Install would quietly become a shortcut. The fetch is same-origin, so no CORS headers are needed.

`startDashboard` serves the five files at `/<name>` with explicit types (`application/manifest+json`, `image/svg+xml`,
`image/png`), behind the same `trusted` check as every route (they are public, so no `crossSite` check). A checkout
reads them from `ui/`; the single binary embeds them, imported `with { type: "file" }` into one name → path map on
`Embedded`, served with `Bun.file` on one code path for text and binary alike.

README's Dashboard section gains a line: behind an HTTPS `MEDDLE_DASHBOARD_ORIGIN`, a phone's browser can install it
(Firefox for Android: menu, Install); over plain HTTP it only adds a shortcut. If the home-screen icon comes out blank
behind an authenticating proxy (the browser's icon loader may not send the login), the proxy can let the icon files
through: they hold nothing private.

## Left to the builder

- Tests: the routes' status and content types through a proxied `host` (as `test/dashboard-origin.test.ts` does), the
  manifest's fields, the page's links, and the embedded path (`embed({...})`, then `embed(null)`).
- Verifying for real: Install needs HTTPS, so a headless check of the manifest's parse (Chromium's
  `Page.getAppManifest`) stands in for the phone; the user tries Install on their phone.
