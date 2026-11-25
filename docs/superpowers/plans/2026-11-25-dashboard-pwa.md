# Dashboard PWA Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The dashboard installs as an app (Firefox for Android: menu, Install) with meddle's first icon, A "Mesh
spark" on the dark tile.

**Architecture:** The icon is one SVG (`icon.svg`); `scripts/icons.ts` renders its PNGs with `@resvg/resvg-js` and
they are committed. `startDashboard` serves five static files beside the page from a name → content-type table,
read from `ui/` in a checkout or from `Embedded.assets` (name → `/$bunfs` path) in the binary. `index.html` links the
manifest with credentials, the icons and the theme colours.

**Tech Stack:** Bun, TypeScript, `@resvg/resvg-js` (devDependency), bun:test.

**Spec:** `docs/superpowers/specs/2026-11-25-dashboard-pwa-design.md`

## Global Constraints

- Bun is `~/.bun/bin/bun` (not on PATH). Typecheck: `~/.bun/bin/bun run typecheck` (it covers `test/` too).
- Run only the test files a task names, never the full suite.
- Commit with jj: `jj commit -m "<4-7 words>"`. No AI attribution. Start Task 1 with `jj new`, so the plan's
  revision keeps its description.
- Colours: tile `#18191d`; ring and nodes `#7d9fe6`; sparkle gradient `#c3d3ff` → `#5b83e0`. Light favicon: tile
  `#ffffff`, ring and nodes `#2f5fd0`, sparkle `#5b83e0` → `#2346a8`. Light theme colour `#ffffff`.
- The five files, by URL path and type: `/manifest.webmanifest` `application/manifest+json`, `/icon.svg` and
  `/favicon.svg` `image/svg+xml`, `/icon-192.png` and `/icon-512.png` `image/png`. Nothing else under `/` is new.
- The files go through the same `trusted` check as every route, and no `crossSite` check (they are public).
- Comment style: match the surrounding code (a header comment on each new file, doc comments on exports).

## Review Focus

1. The manifest fetched through the proxy as a browser does it: `host` the proxy's, `origin` either absent or the
   proxy's origin, no cookie. Expected 200, not 403. (Task 2 test.)
2. PNGs left stale after someone edits `icon.svg` and forgets `bun run icons`. Expected: a test fails. (Task 1 test.)
3. A path next to the five (`/icon-999.png`, `/icon.svg/x`, `/package.json`, `/constructor`, `/__proto__`) is not
   read from disk. Expected 404. (Bun collapses `/%2e%2e/…` to `/…` before the handler, so dot-segments need no case.) (Task 2 test.)
4. The single binary serving them: the `/$bunfs` paths from `with { type: "file" }` read back through `Bun.file`.
   Expected: the embedded bytes, with the table's type. (Task 2 test through `embed()`, plus a real `bun run build`.)
5. The manifest's icon `sizes` disagreeing with the PNGs' real dimensions. Expected: they match. (Task 1 test.)

---

### Task 1: The icon and its PNGs

**Files:**
- Create: `src/dashboard/ui/icon.svg`, `src/dashboard/ui/favicon.svg`, `scripts/icons.ts`,
  `src/dashboard/ui/icon-192.png`, `src/dashboard/ui/icon-512.png` (generated)
- Modify: `package.json` (`scripts.icons`, devDependency)
- Test: `test/dashboard-icons.test.ts`

**Interfaces:**
- Produces: `renderIcon(svg: string, size: number): Buffer` (PNG bytes) and `ICON_SIZES = [192, 512] as const`,
  exported from `scripts/icons.ts`; running the file writes `icon-<size>.png` beside `icon.svg`.

- [ ] **Step 1: Add the dependency and script**

Run: `~/.bun/bin/bun add -d @resvg/resvg-js` (pin the exact version, as `package.json` pins the others). Add
`"icons": "bun run scripts/icons.ts"` to `scripts`.

- [ ] **Step 2: Write `icon.svg`** (exact copy: the mockup's geometry)

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
  <defs>
    <linearGradient id="spark" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#c3d3ff"/><stop offset="1" stop-color="#5b83e0"/>
    </linearGradient>
  </defs>
  <rect width="100" height="100" fill="#18191d"/>
  <g fill="none" stroke="#7d9fe6" stroke-width="1.8" stroke-opacity="0.55">
    <path d="M50 21 L70.5 29.5 L79 50 L70.5 70.5 L50 79 L29.5 70.5 L21 50 L29.5 29.5 Z"/>
    <path d="M50 21 L79 50 L50 79 L21 50 Z"/>
  </g>
  <g fill="#7d9fe6">
    <circle cx="50" cy="21" r="3.4"/><circle cx="79" cy="50" r="3.4"/><circle cx="50" cy="79" r="3.4"/><circle cx="21" cy="50" r="3.4"/>
    <circle cx="29.5" cy="29.5" r="2.6"/><circle cx="70.5" cy="29.5" r="2.6"/><circle cx="70.5" cy="70.5" r="2.6"/><circle cx="29.5" cy="70.5" r="2.6"/>
  </g>
  <path d="M50 30 Q54 46 70 50 Q54 54 50 70 Q46 54 30 50 Q46 46 50 30Z" fill="url(#spark)" stroke="#18191d" stroke-width="3" paint-order="stroke"/>
</svg>
```

(A header comment as an XML comment after the `<svg>` line: what it is, and that `bun run icons` renders the PNGs.)

- [ ] **Step 3: Write `favicon.svg`**

The same drawing on a rounded tile (`<rect width="100" height="100" rx="22"/>`), coloured through classes in a
`<style>` (tile fill, ring stroke, node fill, sparkle outline stroke, the two gradient stops' `stop-color`) with the dark
colours by default and `@media (prefers-color-scheme: light)` switching to the light ones (Global Constraints).

- [ ] **Step 4: Write the failing test** `test/dashboard-icons.test.ts`

```ts
test("each PNG is icon.svg rendered at its size, so editing the SVG without `bun run icons` fails here", async () => {
  const svg = await Bun.file(join(UI, "icon.svg")).text();
  for (const size of ICON_SIZES) {
    const png = new Uint8Array(await Bun.file(join(UI, `icon-${size}.png`)).arrayBuffer());
    expect(pngSize(png)).toEqual({ width: size, height: size });
    expect(Buffer.compare(Buffer.from(png), renderIcon(svg, size))).toBe(0);
  }
});
```

`UI` is `join(import.meta.dir, "../src/dashboard/ui")`. The test's comment notes that the byte comparison holds for
the pinned resvg on one architecture; another CPU (tiny-skia's SIMD paths) could differ with nothing stale.
`pngSize` reads the IHDR's big-endian width and height (bytes 16–23) after checking the 8-byte PNG signature; define it
in the test file.

- [ ] **Step 5: Run it to verify it fails**

Run: `~/.bun/bin/bun test test/dashboard-icons.test.ts`
Expected: FAIL (`scripts/icons.ts` missing).

- [ ] **Step 6: Implement `scripts/icons.ts`**

`renderIcon` uses `new Resvg(svg, { fitTo: { mode: "width", value: size } }).render().asPng()`. Under
`import.meta.main`, render each size from `src/dashboard/ui/icon.svg` and write the file, printing each path.

- [ ] **Step 7: Render and run the test**

Run: `~/.bun/bin/bun run icons && ~/.bun/bin/bun test test/dashboard-icons.test.ts`
Expected: two paths printed; PASS. Look at `icon-512.png` (Read it): the dark tile, ring of eight nodes, pale sparkle.

- [ ] **Step 8: Typecheck and commit**

Run: `~/.bun/bin/bun run typecheck` (expected: no errors), then `jj commit -m "Add meddle icon and renderer"`.

### Task 2: Serve the manifest and icons

**Files:**
- Create: `src/dashboard/ui/manifest.webmanifest`, `src/dashboard/assets.ts`, `test/dashboard-pwa.test.ts`
- Modify: `src/dashboard/server.ts` (route), `src/embedded.ts` (`assets`), `scripts/build.ts` (entry
  imports), `src/dashboard/ui/index.html` (head), `test/embedded.test.ts`, `README.md` (Dashboard section)

**Interfaces:**
- Consumes: the files from Task 1.
- Produces: `Embedded.assets: Record<string, string>` (file name → path to read with `Bun.file`), required;
  `ASSETS: Readonly<Record<string, string>>` (file name → content type) in `src/dashboard/assets.ts`, a module with
  no imports, so `scripts/build.ts` can read it without loading the server.

- [ ] **Step 1: Write `manifest.webmanifest`** (exact values from the spec)

```json
{
  "id": "/",
  "name": "meddle",
  "short_name": "meddle",
  "start_url": "/",
  "scope": "/",
  "display": "standalone",
  "background_color": "#18191d",
  "theme_color": "#18191d",
  "icons": [
    { "src": "/icon-192.png", "sizes": "192x192", "type": "image/png", "purpose": "any" },
    { "src": "/icon-512.png", "sizes": "512x512", "type": "image/png", "purpose": "any" },
    { "src": "/icon-512.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable" }
  ]
}
```

- [ ] **Step 2: Add to `index.html`'s head**, after `<title>` (exact copy; PNG before SVG, so a browser that takes
  SVG takes the later one)

```html
<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials">
<link rel="icon" href="/icon-192.png" type="image/png" sizes="192x192">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#18191d" media="(prefers-color-scheme: dark)">
```

Above them, a one-line HTML comment in the file's style: the manifest is fetched with credentials because the proxy
in front is behind a login, and without them Install becomes a shortcut.

- [ ] **Step 3: Write the failing tests** `test/dashboard-pwa.test.ts`

Set up as `test/dashboard-origin.test.ts` does (`ORIGIN`, `startDashboard({ port: 0, dashboardOrigin: ORIGIN }, …)`).

- `"the page links the manifest with credentials, the icons and both theme colours"`: the page fetched with the
  proxy's `host` contains each of the five lines of Step 2.
- `"the manifest comes through the proxy as a browser fetches it"`: `/manifest.webmanifest` with `{ host }` and with
  `{ host, origin: ORIGIN }`: both 200, `content-type` `application/manifest+json`, and the JSON equals Step 1's.
- `"each file is served with its type"`: `/icon.svg`, `/favicon.svg` → `image/svg+xml`; `/icon-192.png`,
  `/icon-512.png` → `image/png`; every body is non-empty and equals the file in `src/dashboard/ui/`.
- `"every icon the manifest names is served"`: each `icons[].src` from the fetched manifest → 200.
- `"nothing beside the five is read"`: `/icon-999.png`, `/icon.svg/x`, `/package.json`, `/constructor`, `/__proto__`,
  `/index.html.bak` → 404.
- `"another site cannot fetch them through the proxy's name"`: `/manifest.webmanifest` with
  `{ host, origin: "https://evil.example" }` → 403.

In `test/embedded.test.ts`'s first test: write a temp `x.svg` and `x.png` with known bytes, pass
`assets: { "favicon.svg": svgPath, "icon-192.png": pngPath }` to `embed(...)`, and assert `/favicon.svg` and
`/icon-192.png` return those bytes with `image/svg+xml` and `image/png`.

- [ ] **Step 4: Run them to verify they fail**

Run: `~/.bun/bin/bun test test/dashboard-pwa.test.ts test/embedded.test.ts`
Expected: FAIL (404s; `assets` not on `Embedded` is a typecheck error, the test fails on the bytes).

- [ ] **Step 5: Implement**

- `src/embedded.ts`: `assets: Record<string, string>` on `Embedded`, documented as the dashboard's static files by
  name, each a path in the binary's virtual filesystem.
- `src/dashboard/assets.ts`: `ASSETS`, the five of Global Constraints.
- `src/dashboard/server.ts`: a branch after `/main.js`: when `pathname.slice(1)` is an own key of `ASSETS`, answer
  `new Response(Bun.file(embedded()?.assets[name] ?? join(UI_DIR, name)), { headers: { "content-type": type } })`.
  Look up with `Object.hasOwn`, never the raw path on disk.
- `scripts/build.ts`: in the generated entry, one `import asset<i> from <abs path> with { type: "file" };` per key of
  `ASSETS` (imported from `src/dashboard/assets.ts`), and pass
  `assets: { "<name>": asset<i>, … }` to `embed`. `tsconfig.json` covers only `src` and `test`, so `bun run build`
  (Step 7.1) is the only check of this change.
- `README.md`, Dashboard section, after the paragraph on the proxy: the line from the spec (behind an HTTPS
  `MEDDLE_DASHBOARD_ORIGIN` a phone's browser can install it, Firefox for Android: menu, Install; over plain HTTP only a
  shortcut; if the home-screen icon is blank behind an authenticating proxy, the proxy may let the icon files through,
  they hold nothing private).

- [ ] **Step 6: Run the tests**

Run: `~/.bun/bin/bun test test/dashboard-pwa.test.ts test/embedded.test.ts test/dashboard-origin.test.ts test/dashboard-icons.test.ts && ~/.bun/bin/bun run typecheck`
Expected: all PASS, no type errors.

- [ ] **Step 7: Check the binary and a browser's reading of the manifest**

1. `~/.bun/bin/bun run build`. Expected: `dist/meddle: build …`. If it stops on a missing Claude Code package, say so
   and skip; the `embed()` test stands in.
2. Start a dashboard from a scratch script (`startDashboard({ port: 0 }, createHost({ name: "node", self: "node" }))`),
   open it in headless Chromium (playwright-core from `~/.bun/install/cache/playwright-core@1.56.1@@@1/index.mjs`,
   executable `~/.cache/ms-playwright/chromium_headless_shell-1194/chrome-linux/headless_shell`), and over CDP call
   `Page.getAppManifest`. Expected: `errors` empty, `manifest.display` `"kStandalone"`, `manifest.icons` of length 3 (CDP's `parsed`
   holds only `scope`). Then stop it.

- [ ] **Step 8: Commit**

`jj commit -m "Serve dashboard manifest and icons"`
