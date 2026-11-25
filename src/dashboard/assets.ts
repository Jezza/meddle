// src/dashboard/assets.ts — the dashboard's static files beside its page and script: what installs it as an app (its
// manifest and icons). Each is served at `/<name>` from `ui/`, or from the single binary, which embeds them.

/** Each file by name, with its content type. */
export const ASSETS: Readonly<Record<string, string>> = {
  "manifest.webmanifest": "application/manifest+json",
  "icon.svg": "image/svg+xml",
  "favicon.svg": "image/svg+xml",
  "icon-192.png": "image/png",
  "icon-512.png": "image/png",
};
