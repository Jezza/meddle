// The files a task's agent sends you (Claude Code's `SendUserFile`): copied into the node's blob store as the call
// is made, so that what the thread shows stays as it was sent, whatever happens to the file after, and any node in the
// pool can fetch it.
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, resolve } from "node:path";
import { type Attachment, cleanName, MAX_BLOB_BYTES } from "./attachment";
import type { BlobStore } from "./store";

/** A file the agent named that was not sent, and why. */
export type Missed = { name: string; why: string };

/**
 * The paths a `SendUserFile` call names (`files`, a list or one path), absolute: a relative one is under `cwd`, and
 * `~/` is the home folder. Anything that is not a string is left out.
 */
export function sentPaths(files: unknown, cwd: string): string[] {
  const list = typeof files === "string" ? [files] : Array.isArray(files) ? files : [];
  return list
    .filter((f): f is string => typeof f === "string" && f !== "")
    .map((f) => (f === "~" || f.startsWith("~/") ? resolve(homedir(), f.slice(2)) : isAbsolute(f) ? f : resolve(cwd, f)));
}

/** A file's media type by its name, without parameters (`text/plain`, not `text/plain;charset=utf-8`). */
function typeOf(path: string): string {
  return Bun.file(path).type.split(";")[0]!.trim() || "application/octet-stream";
}

/**
 * Stores each file at `paths` in `store`, in order, and says what each became: an `Attachment` (its base name, made
 * safe, its type by its name), or why it was not sent (not a file, more than the 64 MB a blob store takes, unreadable).
 */
export async function storeSent(store: BlobStore, paths: readonly string[]): Promise<{ files: Attachment[]; missed: Missed[] }> {
  const files: Attachment[] = [];
  const missed: Missed[] = [];
  for (const path of paths) {
    const name = cleanName(basename(path));
    try {
      const info = await stat(path);
      if (!info.isFile()) {
        missed.push({ name, why: "not a file" });
        continue;
      }
      if (info.size > MAX_BLOB_BYTES) {
        missed.push({ name, why: "exceeds 64 MB" });
        continue;
      }
      const { hash, size } = await store.write(Bun.file(path).stream());
      files.push({ hash, name, type: typeOf(path), size });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      missed.push({ name, why: code === "ENOENT" ? "no such file" : err instanceof Error ? err.message : String(err) });
    }
  }
  return { files, missed };
}
