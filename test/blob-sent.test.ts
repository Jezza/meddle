import { test, expect, afterEach, beforeEach } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { MAX_BLOB_BYTES } from "../src/blobs/attachment";
import { sentPaths, storeSent } from "../src/blobs/sent";
import { BlobStore } from "../src/blobs/store";

let home: string;
let store: BlobStore;
beforeEach(async () => {
  home = await mkdtemp("/tmp/blob-sent-");
  store = new BlobStore(join(home, "blobs"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

test("a call's paths are absolute: relative ones under its cwd, ~/ under home; a lone path is a list of one", () => {
  expect(sentPaths(["a.png", "/x/b.txt", "~/c.md", 3, ""], "/w")).toEqual(["/w/a.png", "/x/b.txt", join(homedir(), "c.md")]);
  expect(sentPaths("out/r.html", "/w")).toEqual(["/w/out/r.html"]);
  expect(sentPaths(undefined, "/w")).toEqual([]);
});

test("each file is kept in the blob store by its bytes, named and typed by its name; what can't be sent says why", async () => {
  const png = join(home, "shot.png");
  const notes = join(home, "notes.txt");
  const big = join(home, "big.bin");
  await writeFile(png, new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  await writeFile(notes, "hello\n");
  await writeFile(big, "");
  await truncate(big, MAX_BLOB_BYTES + 1); // sparse: nothing is written
  await mkdir(join(home, "dir"));
  const { files, missed } = await storeSent(store, [png, join(home, "dir"), notes, join(home, "gone.txt"), big]);
  expect(files.map(({ name, type, size }) => ({ name, type, size }))).toEqual([
    { name: "shot.png", type: "image/png", size: 4 },
    { name: "notes.txt", type: "text/plain", size: 6 },
  ]);
  expect(await readFile(store.path(files[1]!.hash), "utf8")).toBe("hello\n");
  expect(missed).toEqual([
    { name: "dir", why: "not a file" },
    { name: "gone.txt", why: "no such file" },
    { name: "big.bin", why: "exceeds 64 MB" },
  ]);
});

test("a file of no known type goes as application/octet-stream", async () => {
  const odd = join(home, "data.zzqq");
  await writeFile(odd, "x");
  expect((await storeSent(store, [odd])).files[0]!.type).toBe("application/octet-stream");
});
