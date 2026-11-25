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

/**
 * The manifest with each icon it names from `ASSETS` put in it as a data URL, its files read from `path(<name>)`.
 * Behind a proxy's login, a phone's browser fetches the manifest with the login but may fetch the icons without it, and
 * then shows a letter in place of the icon; an icon in the manifest needs no fetch.
 */
export async function inlineManifest(path: (name: string) => string): Promise<string> {
  const manifest = (await Bun.file(path("manifest.webmanifest")).json()) as { icons: { src: string }[] };
  for (const icon of manifest.icons) {
    const name = icon.src.slice(1);
    if (!Object.hasOwn(ASSETS, name)) continue;
    const bytes = Buffer.from(await Bun.file(path(name)).arrayBuffer());
    icon.src = `data:${ASSETS[name]};base64,${bytes.toString("base64")}`;
  }
  return JSON.stringify(manifest);
}
