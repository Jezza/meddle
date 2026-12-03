// test/dashboard-static.test.ts — the dashboard's files as it serves them from memory: an ETag that turns an unchanged
// one into a 304, and brotli or gzip by what the browser accepts.
import { afterAll, beforeAll, expect, test } from "bun:test";
import zlib from "node:zlib";
import { createHost } from "@earendil-works/chord";
import { startDashboard, type Dashboard } from "../src/dashboard/server";
import { etagMatches, IMMUTABLE, pickEncoding, REVALIDATE, StaticFile } from "../src/dashboard/static";

let dashboard: Dashboard;

beforeAll(async () => {
  dashboard = await startDashboard({ port: 0 }, createHost({ name: "node", self: "node" }));
});
afterAll(() => dashboard.stop());

function fetchPath(path: string, init: RequestInit & { decompress?: boolean } = {}): Promise<Response> {
  return fetch(new URL(path, dashboard.url), init);
}

const text = new TextEncoder().encode("const meddle = 1;\n".repeat(400));
const get = (headers: Record<string, string> = {}) => new Request("http://x/", { headers });

async function body(response: Response): Promise<Uint8Array> {
  return new Uint8Array(await response.arrayBuffer());
}

test("a file answers with its bytes, type, ETag and the cache rule given", async () => {
  const file = new StaticFile(text, "text/javascript; charset=utf-8");
  const hash = new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, 16);
  expect(file.hash).toBe(hash);
  expect(file.etag).toBe(`"${hash}"`);

  const response = await file.respond(get(), REVALIDATE);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
  expect(response.headers.get("etag")).toBe(`"${hash}"`);
  expect(response.headers.get("cache-control")).toBe("no-cache");
  expect(response.headers.get("vary")).toBe("accept-encoding");
  expect(response.headers.get("content-encoding")).toBeNull();
  expect(await body(response)).toEqual(text);

  const forGood = await file.respond(get(), IMMUTABLE);
  expect(forGood.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
});

test("it is sent as brotli, else gzip, by what the request accepts", async () => {
  const file = new StaticFile(text, "text/javascript; charset=utf-8");

  const br = await file.respond(get({ "accept-encoding": "br" }), REVALIDATE);
  expect(br.headers.get("content-encoding")).toBe("br");
  const brBody = await body(br);
  expect(brBody.length).toBeLessThan(text.length);
  expect<Uint8Array>(new Uint8Array(zlib.brotliDecompressSync(brBody))).toEqual(text);

  const gzip = await file.respond(get({ "accept-encoding": "gzip" }), REVALIDATE);
  expect(gzip.headers.get("content-encoding")).toBe("gzip");
  const gzipBody = await body(gzip);
  expect(gzipBody.length).toBeLessThan(text.length);
  expect<Uint8Array>(new Uint8Array(zlib.gunzipSync(gzipBody))).toEqual(text);

  expect((await file.respond(get({ "accept-encoding": "gzip, deflate, br, zstd" }), REVALIDATE)).headers.get("content-encoding")).toBe("br");
  expect((await file.respond(get({ "accept-encoding": "br;q=0, gzip" }), REVALIDATE)).headers.get("content-encoding")).toBe("gzip");
  for (const headers of [{ "accept-encoding": "identity" }, { "accept-encoding": "br;q=0" }, {}] as Record<string, string>[]) {
    const plain = await file.respond(get(headers), REVALIDATE);
    expect(plain.headers.get("content-encoding")).toBeNull();
    expect(await body(plain)).toEqual(text);
  }
});

test("an unchanged file costs a 304", async () => {
  const file = new StaticFile(text, "text/javascript; charset=utf-8");
  const { etag } = file;
  for (const header of [etag, `W/${etag}`, `"other", ${etag}`, "*"]) {
    const response = await file.respond(get({ "if-none-match": header }), REVALIDATE);
    expect(response.status).toBe(304);
    expect((await body(response)).length).toBe(0);
    expect(response.headers.get("etag")).toBe(etag);
    expect(response.headers.get("cache-control")).toBe("no-cache");
  }
  expect((await file.respond(get({ "if-none-match": `"other"` }), REVALIDATE)).status).toBe(200);
});

test("a PNG is never compressed, nor a file compression does not shrink", async () => {
  const png = await new StaticFile(new Uint8Array(4000), "image/png").respond(get({ "accept-encoding": "br" }), REVALIDATE);
  expect(png.headers.get("content-encoding")).toBeNull();
  expect(png.headers.get("vary")).toBeNull();

  const small = new TextEncoder().encode("<p>packed page</p>");
  const page = await new StaticFile(small, "text/html; charset=utf-8").respond(get({ "accept-encoding": "br" }), REVALIDATE);
  expect(page.headers.get("content-encoding")).toBeNull();
  expect(await body(page)).toEqual(small);
});

test("pickEncoding and etagMatches read their headers", () => {
  expect(pickEncoding(null)).toBeNull();
  expect(pickEncoding("BR")).toBe("br");
  expect(pickEncoding("gzip;q=0.5, br;q=0.0")).toBe("gzip");
  expect(etagMatches(null, '"a"')).toBe(false);
  expect(etagMatches('W/"a"', '"a"')).toBe(true);
  expect(etagMatches('"b"', '"a"')).toBe(false);
});

test("the page names its script by content, and that script is cached for good", async () => {
  const page = await (await fetchPath("/")).text();
  const named = /<script type="module" src="(\/main\.[0-9a-f]{16}\.js)"><\/script>/.exec(page);
  expect(named).not.toBeNull();
  const script = await fetchPath(named![1]!);
  expect(script.status).toBe(200);
  expect(script.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
  expect(script.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
  const plain = await fetchPath("/main.js");
  expect(plain.headers.get("cache-control")).toBe("no-cache");
  expect(await plain.text()).toBe(await script.text());
});

test("an older page's script is gone", async () => {
  expect((await fetchPath("/main.0123456789abcdef.js")).status).toBe(404);
  expect((await fetchPath("/main..js")).status).toBe(404);
});

test("the page and each file revalidate to a 304", async () => {
  for (const path of ["/", "/index.html", "/main.js", "/manifest.webmanifest", "/favicon.svg", "/icon-192.png"]) {
    const first = await fetchPath(path);
    expect(first.headers.get("cache-control")).toBe("no-cache");
    const etag = first.headers.get("etag");
    expect(etag).not.toBeNull();
    await first.arrayBuffer();
    const again = await fetchPath(path, { headers: { "if-none-match": etag! } });
    expect(again.status).toBe(304);
  }
});

test("the script is minified, and comes compressed", async () => {
  const compressed = await fetchPath("/main.js", { headers: { "accept-encoding": "br" }, decompress: false });
  expect(compressed.headers.get("content-encoding")).toBe("br");
  expect((await compressed.arrayBuffer()).byteLength).toBeLessThan(300_000);
  const plain = await fetchPath("/main.js", { headers: { "accept-encoding": "identity" } });
  expect((await plain.arrayBuffer()).byteLength).toBeLessThan(1_000_000);
});
