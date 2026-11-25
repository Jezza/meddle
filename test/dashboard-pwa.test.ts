// test/dashboard-pwa.test.ts — the dashboard as an installable app: its manifest and icons, through the proxy as a
// phone's browser fetches them.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { createHost } from "@earendil-works/chord";
import { startDashboard, type Dashboard } from "../src/dashboard/server";

const ORIGIN = "https://meddle.example.com";
const host = "meddle.example.com";
const UI = join(import.meta.dir, "../src/dashboard/ui");

let dashboard: Dashboard;
let url: string;

beforeAll(async () => {
  dashboard = await startDashboard({ port: 0, dashboardOrigin: ORIGIN }, createHost({ name: "node", self: "node" }));
  url = dashboard.url;
});
afterAll(() => dashboard.stop());

/** The PNG `name` in `ui/` as a data URL. */
async function png(name: string): Promise<string> {
  return `data:image/png;base64,${Buffer.from(await Bun.file(join(UI, name)).arrayBuffer()).toString("base64")}`;
}

function get(path: string, headers: Record<string, string> = { host }): Promise<Response> {
  return fetch(new URL(path, url), { headers });
}

test("the page links the manifest with credentials, the icons and both theme colours", async () => {
  const page = await (await get("/")).text();
  for (const line of [
    `<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials">`,
    `<link rel="icon" href="/icon-192.png" type="image/png" sizes="192x192">`,
    `<link rel="icon" href="/favicon.svg" type="image/svg+xml">`,
    `<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">`,
    `<meta name="theme-color" content="#18191d" media="(prefers-color-scheme: dark)">`,
  ]) {
    expect(page).toContain(line);
  }
});

test("the manifest comes through the proxy as a browser fetches it", async () => {
  for (const headers of [{ host }, { host, origin: ORIGIN }] as Record<string, string>[]) {
    const response = await get("/manifest.webmanifest", headers);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/manifest+json");
    expect(await response.json()).toEqual({
      id: "/",
      name: "meddle",
      short_name: "meddle",
      start_url: "/",
      scope: "/",
      display: "standalone",
      background_color: "#18191d",
      theme_color: "#18191d",
      icons: [
        { src: await png("icon-192.png"), sizes: "192x192", type: "image/png", purpose: "any" },
        { src: await png("icon-512.png"), sizes: "512x512", type: "image/png", purpose: "any" },
        { src: await png("icon-512.png"), sizes: "512x512", type: "image/png", purpose: "maskable" },
      ],
    });
  }
});

test("each file is served with its type", async () => {
  for (const [name, type] of [
    ["icon.svg", "image/svg+xml"],
    ["favicon.svg", "image/svg+xml"],
    ["icon-192.png", "image/png"],
    ["icon-512.png", "image/png"],
  ]) {
    const response = await get(`/${name}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(type);
    const body = new Uint8Array(await response.arrayBuffer());
    expect(body.length).toBeGreaterThan(0);
    expect(body).toEqual(new Uint8Array(await Bun.file(join(UI, name)).arrayBuffer()));
  }
});

// Behind a proxy's login, a phone's icon loader may fetch without it and fall back to a letter; a data URL needs no fetch.
test("the manifest holds its icons, so installing fetches nothing more", async () => {
  const { icons } = (await (await get("/manifest.webmanifest")).json()) as { icons: { src: string }[] };
  for (const { src } of icons) expect(src).toStartWith("data:image/png;base64,");
});

test("nothing beside the five is read", async () => {
  for (const path of ["/icon-999.png", "/icon.svg/x", "/package.json", "/constructor", "/__proto__", "/index.html.bak"]) {
    expect((await get(path)).status).toBe(404);
  }
});

test("another site cannot fetch them through the proxy's name", async () => {
  expect((await get("/manifest.webmanifest", { host, origin: "https://evil.example" })).status).toBe(403);
});
