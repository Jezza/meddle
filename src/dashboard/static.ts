// src/dashboard/static.ts — a file the dashboard serves from memory (its page, its script, its manifest and icons):
// with an ETag, so that a browser holding it already is answered with a 304, and sent as brotli or gzip to a browser
// that accepts it, so that a phone on a slow link fetches a fraction of it.
import { promisify } from "node:util";
import zlib from "node:zlib";

const brotliCompress = promisify(zlib.brotliCompress);
const gzip = promisify(zlib.gzip);

/** The cache rule of a file the browser keeps but asks about at every use: an unchanged one costs a 304. */
export const REVALIDATE = "no-cache";

/** The cache rule of a file whose address names its content: it never changes, so the browser keeps it and never asks. */
export const IMMUTABLE = "private, max-age=31536000, immutable";

type Encoding = "br" | "gzip";

/** The weight an `Accept-Encoding` gives each coding it names, lower-cased (`*` included); `q=0` refuses one. */
function acceptedCodings(header: string): Map<string, number> {
  const codings = new Map<string, number>();
  for (const part of header.split(",")) {
    const [name, ...params] = part.split(";").map((s) => s.trim());
    if (name === undefined || name === "") continue;
    let q = 1;
    for (const param of params) {
      const [key, value] = param.split("=").map((s) => s.trim());
      if (key?.toLowerCase() === "q" && value !== undefined) q = Number(value);
    }
    codings.set(name.toLowerCase(), Number.isNaN(q) ? 0 : q);
  }
  return codings;
}

/** The encoding to answer an `Accept-Encoding` with: `br` if it takes it, else `gzip`, else null. `q=0` refuses one. */
export function pickEncoding(header: string | null): Encoding | null {
  if (header === null) return null;
  const codings = acceptedCodings(header);
  const takes = (coding: Encoding) => (codings.get(coding) ?? codings.get("*") ?? 0) > 0;
  if (takes("br")) return "br";
  if (takes("gzip")) return "gzip";
  return null;
}

/**
 * Whether an `If-None-Match` names `etag`: compared weakly (a `W/` prefix is ignored), in a list, or as `*`. Weakly,
 * because a proxy that gzips a response on its way marks its ETag weak, and the browser then asks with that one.
 */
export function etagMatches(header: string | null, etag: string): boolean {
  if (header === null) return false;
  const strip = (tag: string) => (tag.startsWith("W/") ? tag.slice(2) : tag);
  return header.split(",").some((tag) => {
    const t = tag.trim();
    return t === "*" || strip(t) === strip(etag);
  });
}

/** Whether a file of `type` gains by compression: text, the manifest and SVG do; PNGs are compressed already. */
function compressible(type: string): boolean {
  const base = type.split(";")[0]!.trim().toLowerCase();
  return base.startsWith("text/") || base === "application/manifest+json" || base === "image/svg+xml";
}

/** A file the dashboard serves from memory. */
export class StaticFile {
  /** The first 16 hex digits of the bytes' SHA-256. */
  readonly hash: string;
  /** `hash`, quoted. */
  readonly etag: string;
  readonly #bytes: Uint8Array;
  readonly #type: string;
  readonly #compressible: boolean;
  /** Each encoding, made at its first request and kept; null when it is no smaller than the bytes. */
  readonly #encoded = new Map<Encoding, Promise<Uint8Array | null>>();

  constructor(bytes: Uint8Array, type: string) {
    this.#bytes = bytes;
    this.#type = type;
    this.#compressible = compressible(type);
    this.hash = new Bun.CryptoHasher("sha256").update(bytes).digest("hex").slice(0, 16);
    this.etag = `"${this.hash}"`;
  }

  /** A 304 when the request's `If-None-Match` names the ETag, else the bytes in the best encoding the request accepts. */
  async respond(request: Request, cacheControl: string): Promise<Response> {
    const headers: Record<string, string> = { etag: this.etag, "cache-control": cacheControl };
    if (this.#compressible) headers.vary = "accept-encoding";
    if (etagMatches(request.headers.get("if-none-match"), this.etag)) return new Response(null, { status: 304, headers });
    headers["content-type"] = this.#type;
    const encoding = this.#compressible ? pickEncoding(request.headers.get("accept-encoding")) : null;
    const encoded = encoding === null ? null : await this.#encode(encoding);
    if (encoding !== null && encoded !== null) {
      headers["content-encoding"] = encoding;
      return new Response(encoded, { headers });
    }
    return new Response(this.#bytes, { headers });
  }

  /**
   * The bytes in `encoding`, made off the event loop at the first request for it and kept (brotli at quality 9: near
   * its best, in a tenth of a second for the script); null when that saves nothing.
   */
  #encode(encoding: Encoding): Promise<Uint8Array | null> {
    let encoded = this.#encoded.get(encoding);
    if (encoded === undefined) {
      const made = encoding === "br"
        ? brotliCompress(this.#bytes, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9 } })
        : gzip(this.#bytes, { level: 9 });
      encoded = made.then((out) => (out.length < this.#bytes.length ? new Uint8Array(out) : null));
      this.#encoded.set(encoding, encoded);
    }
    return encoded;
  }
}
