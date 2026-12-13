/** The cache (specs/web-fetch.md#cache-location, specs/web-fetch.md#entry-layout, specs/web-fetch.md#writing): location, entry layout, writing. */

import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { WebFetchError, errorMessage } from "./errors.ts";
import { ACCEPT } from "./http.ts";
import { relativeUnder, type CacheLocation } from "./location.ts";
import { EntryLockError, checkEntryLock, withEntryLock } from "./lock.ts";

export const NOTICE_UNREADABLE = "The cache entry was unreadable and has been replaced.";

/** The reasons of specs/web-fetch.md#kept-chunks, in that table's order. */
export const KEPT_REASONS = [
  "too long",
  "timed out",
  "model error",
  "truncated",
  "empty output",
  "code changed",
  "links changed",
  "text changed",
] as const;
export type KeptReason = (typeof KEPT_REASONS)[number];
export type PartResult = "reformatted" | "pending" | KeptReason;
/** The results a chunk file holds (specs/web-fetch.md#reformat-task). */
export const CHUNK_FILE_RESULTS = [
  "reformatted",
  "truncated",
  "empty output",
  "code changed",
  "links changed",
  "text changed",
] as const;
export type ChunkFileResult = (typeof CHUNK_FILE_RESULTS)[number];
/** `chunk limit`, a result of older versions, is read as `timed out` (specs/web-fetch.md#kept-chunks). */
const LEGACY_CHUNK_LIMIT = "chunk limit";

export interface ReformatPart {
  readonly result: PartResult;
  readonly length: number;
}

export type ReformatState = "running" | "done" | "interrupted";

/** `reformat` of `meta.json` (specs/web-fetch.md#entry-layout). */
export interface ReformatMeta {
  readonly model: string;
  readonly sourceSha256: string;
  readonly state: ReformatState;
  /** The id of the process the task runs in; null when an older version wrote the object. */
  readonly pid: number | null;
  readonly startedAt: string | null;
  readonly progressAt: string | null;
  readonly updatedAt: string | null;
  readonly finishedAt: string | null;
  readonly report: string | null;
  readonly chunks: number;
  readonly pending: number;
  readonly reformatted: number;
  readonly kept: Partial<Record<KeptReason, number>>;
  readonly parts: readonly ReformatPart[];
}

/** A chunk file `reformat/<n>.json` (specs/web-fetch.md#reformat-task). */
export interface ChunkFile {
  readonly model: string;
  readonly sourceSha256: string;
  readonly chunkSha256: string;
  readonly result: ChunkFileResult;
  readonly text: string | null;
}

export interface Meta {
  readonly url: string;
  readonly canonicalUrl: string;
  readonly finalUrl: string;
  readonly fetchedAt: string;
  readonly status: number;
  readonly contentType: string;
  readonly etag: string | null;
  readonly lastModified: string | null;
  /** The `Accept` value of the fetch (specs/web-fetch.md#entry-layout); absent only in an older entry. */
  readonly accept?: string;
  readonly title: string | null;
  readonly bytes: number;
  /** The raw file's name (`file.<ext>`, specs/web-fetch.md#raw-file), null when the entry holds none. */
  readonly fileName?: string | null;
  /** The raw file's size in bytes, null when the entry holds none. */
  readonly fileBytes?: number | null;
  readonly extractedSha256: string;
  /** Whether the extraction is the fallback of specs/web-fetch.md#extraction-worker; absent only in an older entry. */
  readonly plainText?: boolean;
  /** SHA-256 of `content.md`; absent only in an entry written by an older version (specs/web-fetch.md#entry-layout). */
  readonly contentSha256?: string;
  /** SHA-256 of the raw file, null when the entry holds none; absent only in an older entry (specs/web-fetch.md#entry-layout). */
  readonly fileSha256?: string | null;
  /** The model whose output `content.md` holds; absent only in an older entry (specs/web-fetch.md#entry-layout). */
  readonly contentModel?: string | null;
  readonly reformat: ReformatMeta | null;
}

export interface Entry {
  readonly meta: Meta;
  readonly extracted: string;
  readonly content: string;
}

export interface EntryPaths {
  readonly dir: string;
  readonly content: string;
  readonly extracted: string;
  readonly meta: string;
  /** The directory of the chunk files (specs/web-fetch.md#entry-layout). */
  readonly chunks: string;
  /** `content.md` relative to cwd, with `/` separators, when it is under cwd (specs/web-fetch.md#cache-location). */
  readonly relativeContent: string | undefined;
  /** The display paths of specs/web-fetch.md#cache-location. */
  readonly displayContent: string;
  readonly displayExtracted: string;
  readonly displayMeta: string;
}

/** The path of a stored file inside the entry (specs/web-fetch.md#stored-files). */
export function filePath(dir: string, name: string): string {
  return join(dir, name);
}

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** SHA-256 of a stored file's bytes, in the form `fileSha256` holds (specs/web-fetch.md#entry-layout). */
export function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** `<host>` of specs/web-fetch.md#entry-layout. */
export function hostDirectory(url: URL): string {
  const host = url.hostname.replace(/[[\]]/g, "").replace(/:/g, "_");
  return url.port === "" ? host : `${host}_${url.port}`;
}

/** `<slug>` of specs/web-fetch.md#entry-layout. */
export function slug(url: URL): string {
  const text = url.pathname
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  return text === "" ? "index" : text;
}

/** The entry's directory under the cache directory: `<host>/<slug>-<hash>`. */
export function entryDirectory(canonical: string): string {
  const url = new URL(canonical);
  return join(hostDirectory(url), `${slug(url)}-${sha256(canonical).slice(0, 8)}`);
}

export function entryPaths(cwd: string, cacheDir: string, canonical: string): EntryPaths {
  const dir = join(cacheDir, entryDirectory(canonical));
  const content = join(dir, "content.md");
  const extracted = join(dir, "extracted.md");
  const meta = join(dir, "meta.json");
  const relativeContent = relativeUnder(cwd, content);
  return {
    dir,
    content,
    extracted,
    meta,
    chunks: join(dir, "reformat"),
    relativeContent,
    displayContent: relativeContent ?? content,
    displayExtracted: relativeUnder(cwd, extracted) ?? extracted,
    displayMeta: relativeUnder(cwd, meta) ?? meta,
  };
}

/** The paths of the entry at the absolute directory `dir`, each display path absolute: a task's (specs/web-fetch.md#reformat-task). */
export function pathsOfEntry(dir: string): EntryPaths {
  const content = join(dir, "content.md");
  const extracted = join(dir, "extracted.md");
  const meta = join(dir, "meta.json");
  return {
    dir,
    content,
    extracted,
    meta,
    chunks: join(dir, "reformat"),
    relativeContent: undefined,
    displayContent: content,
    displayExtracted: extracted,
    displayMeta: meta,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const isString = (value: unknown): value is string => typeof value === "string";
const isNumber = (value: unknown): value is number => typeof value === "number";
const isNullableString = (value: unknown): value is string | null =>
  value === null || typeof value === "string";
const isNullableNumber = (value: unknown): value is number | null =>
  value === null || typeof value === "number";

const STORED_NAME = /^file\.[a-z0-9]{1,8}$/;
const HASH = /^[0-9a-f]{64}$/;
const isHash = (value: unknown): value is string => isString(value) && HASH.test(value);

function isReason(value: unknown): boolean {
  return value === LEGACY_CHUNK_LIMIT || KEPT_REASONS.some((reason) => reason === value);
}

function isPart(value: unknown): boolean {
  return (
    isRecord(value) &&
    (value.result === "reformatted" || value.result === "pending" || isReason(value.result)) &&
    isNumber(value.length)
  );
}

const STATES: readonly unknown[] = ["running", "done", "interrupted"];

/** A `reformat` object, of this version or an older one (specs/web-fetch.md#entry-layout). */
function isReformat(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const kept = value.kept;
  const shared =
    isString(value.model) &&
    isString(value.sourceSha256) &&
    isNumber(value.chunks) &&
    isNumber(value.reformatted) &&
    isRecord(kept) &&
    Object.entries(kept).every(([key, count]) => isReason(key) && isNumber(count)) &&
    Array.isArray(value.parts) &&
    value.parts.every(isPart);
  // An older version wrote no state, and none of the fields that come with it.
  if (!shared || value.state === undefined) return shared;
  return (
    STATES.includes(value.state) &&
    isNullableString(value.startedAt) &&
    isNullableString(value.progressAt) &&
    isNullableString(value.updatedAt) &&
    isNullableString(value.finishedAt) &&
    (value.report === undefined || isNullableString(value.report)) &&
    (value.pid === undefined || value.pid === null || Number.isInteger(value.pid)) &&
    isNumber(value.pending)
  );
}

function keptReason(value: unknown): KeptReason | undefined {
  if (value === LEGACY_CHUNK_LIMIT) return "timed out";
  return KEPT_REASONS.find((reason) => reason === value);
}

function partOf(value: unknown): ReformatPart {
  const part = isRecord(value) ? value : {};
  const length = isNumber(part.length) ? part.length : 0;
  const result: PartResult =
    part.result === "reformatted" || part.result === "pending"
      ? part.result
      : (keptReason(part.result) ?? "model error");
  return { result, length };
}

/** A `reformat` object checked by `isReformat`, in this version's form (specs/web-fetch.md#entry-layout). */
function normalizeReformat(value: Record<string, unknown>): ReformatMeta {
  const kept: Partial<Record<KeptReason, number>> = {};
  const counts = isRecord(value.kept) ? value.kept : {};
  for (const [key, count] of Object.entries(counts)) {
    const reason = keptReason(key);
    if (reason !== undefined && isNumber(count)) kept[reason] = (kept[reason] ?? 0) + count;
  }
  const ordered: Partial<Record<KeptReason, number>> = {};
  for (const reason of KEPT_REASONS) {
    const count = kept[reason];
    if (count !== undefined) ordered[reason] = count;
  }
  const text = (key: string): string | null => {
    const field = value[key];
    return isString(field) ? field : null;
  };
  const state = value.state;
  return {
    model: text("model") ?? "",
    sourceSha256: text("sourceSha256") ?? "",
    state: state === "running" || state === "interrupted" ? state : "done",
    pid: isNumber(value.pid) ? value.pid : null,
    startedAt: text("startedAt"),
    progressAt: text("progressAt"),
    updatedAt: text("updatedAt"),
    finishedAt: text("finishedAt"),
    report: text("report"),
    chunks: isNumber(value.chunks) ? value.chunks : 0,
    pending: state === undefined || !isNumber(value.pending) ? 0 : value.pending,
    reformatted: isNumber(value.reformatted) ? value.reformatted : 0,
    kept: ordered,
    parts: Array.isArray(value.parts) ? value.parts.map(partOf) : [],
  };
}

export function isMeta(value: unknown): value is Meta {
  return (
    isRecord(value) &&
    isString(value.url) &&
    isString(value.canonicalUrl) &&
    isString(value.finalUrl) &&
    isString(value.fetchedAt) &&
    isNumber(value.status) &&
    isString(value.contentType) &&
    isNullableString(value.etag) &&
    isNullableString(value.lastModified) &&
    // An entry written by an older version may lack `accept`, which is read as the default.
    (value.accept === undefined || isString(value.accept)) &&
    isNullableString(value.title) &&
    isNumber(value.bytes) &&
    // Entries written by an older version may lack both fields; they store no file.
    (value.fileName === undefined ||
      (isNullableString(value.fileName) &&
        (value.fileName === null || STORED_NAME.test(value.fileName)))) &&
    (value.fileBytes === undefined || isNullableNumber(value.fileBytes)) &&
    ((value.fileName ?? null) === null) === ((value.fileBytes ?? null) === null) &&
    isHash(value.extractedSha256) &&
    // An entry written by an older version may lack `plainText`, which is read as false.
    (value.plainText === undefined || typeof value.plainText === "boolean") &&
    // An entry written by an older version may lack the hashes of content.md and the stored file.
    (value.contentSha256 === undefined || isHash(value.contentSha256)) &&
    (value.fileSha256 === undefined || value.fileSha256 === null || isHash(value.fileSha256)) &&
    (value.contentModel === undefined || isNullableString(value.contentModel)) &&
    (value.reformat === null || isReformat(value.reformat))
  );
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * The entry, `"absent"` when its directory holds none of its files, or `"unreadable"` when some
 * file is missing or `meta.json` is not valid (specs/web-fetch.md#entry-layout). Every file is
 * checked against the hash `meta.json` states, so a file replaced without it is detected. The read
 * holds the entry's lock, taking none when the entry directory does not exist; `signal` ends its
 * wait for the lock (specs/web-fetch.md#entry-lock).
 */
export async function readEntry(
  paths: EntryPaths,
  signal?: AbortSignal,
): Promise<Entry | "absent" | "unreadable"> {
  return withEntryLock(paths.dir, () => readEntryFiles(paths), { signal, read: true });
}

async function readEntryFiles(paths: EntryPaths): Promise<Entry | "absent" | "unreadable"> {
  let metaText: string | undefined;
  let extractedText: string | undefined;
  let contentText: string | undefined;
  try {
    [metaText, extractedText, contentText] = await Promise.all(
      [paths.meta, paths.extracted, paths.content].map(readOptional),
    );
  } catch {
    // A read error other than a missing file counts as an unreadable entry, which is reported.
    return "unreadable";
  }
  if (metaText === undefined && extractedText === undefined && contentText === undefined) {
    return "absent";
  }
  if (metaText === undefined || contentText === undefined) return "unreadable";
  let parsed: unknown;
  try {
    parsed = JSON.parse(metaText);
  } catch {
    return "unreadable";
  }
  if (!isMeta(parsed) || !isRecord(parsed)) return "unreadable";
  const meta = normalizeMeta(parsed, parsed.reformat, extractedText !== undefined);
  const name: string | null = meta.fileName ?? null;
  let stored: Buffer | undefined;
  if (name !== null) {
    try {
      stored = await readOptionalBytes(filePath(paths.dir, name));
    } catch {
      return "unreadable";
    }
    // A stored file the entry names counts: it must exist (specs/web-fetch.md#stored-files).
    if (stored === undefined) return "unreadable";
  }
  if (!hashesMatch(meta, contentText, extractedText, stored)) return "unreadable";
  return { meta, extracted: extractedText ?? contentText, content: contentText };
}

/** Whether each file has the SHA-256 its `meta.json` states (specs/web-fetch.md#entry-layout). */
function hashesMatch(
  meta: Meta,
  content: string,
  extracted: string | undefined,
  stored: Buffer | undefined,
): boolean {
  const contentSha256 = sha256(content);
  if (meta.contentSha256 !== undefined && contentSha256 !== meta.contentSha256) return false;
  if (extracted !== undefined) {
    if (sha256(extracted) !== meta.extractedSha256) return false;
    // specs/web-fetch.md#entry-layout: without extracted.md, content.md is the extraction.
  } else if ((meta.contentSha256 ?? contentSha256) !== meta.extractedSha256) {
    return false;
  }
  if (meta.fileName == null) return true;
  if (stored === undefined || meta.fileSha256 === null) return false;
  // An older entry's stored file may lack a hash: it is only required to exist.
  return meta.fileSha256 === undefined || sha256Bytes(stored) === meta.fileSha256;
}

/** An entry to write (specs/web-fetch.md#writing): its text, its stored file and its fields. */
export interface EntryWrite {
  readonly extracted: string;
  readonly content: string;
  /** The entry's fields; `extractedSha256`, `contentSha256` and `fileSha256` are set by the write. */
  readonly meta: Meta;
  /** The stored file and its `file.<ext>` path in the entry directory (specs/web-fetch.md#stored-files). */
  readonly file?: readonly [path: string, content: Buffer];
  /**
   * A fetch's write (specs/web-fetch.md#writing): it keeps the latest `reformat`, `contentModel` and
   * `content.md` when that reformat's source is this extraction, else sets both fields to null
   * and removes the chunk files.
   */
  readonly fromFetch?: boolean;
  /**
   * A 304's write (specs/web-fetch.md#freshness): the entry it revalidates. When `meta.json` no
   * longer has its `fetchedAt`, `contentSha256` and `fileSha256`, the write writes nothing and
   * returns the entry on disk as `replaced`.
   */
  readonly revalidates?: Meta;
}

export interface WriteOutcome {
  /** The `meta.json` written, holding the hashes of the files renamed before it. */
  readonly meta: Meta;
  /** The `content.md` written. */
  readonly content: string;
  /** What the call reports, e.g. a stored file that could not be removed (specs/web-fetch.md#writing). */
  readonly notices: readonly string[];
  /** The entry another write left in place of the one a 304 revalidates; nothing was written. */
  readonly replaced?: Entry;
}

/**
 * A failed or cut entry write (specs/web-fetch.md#writing). `intact` states whether the entry the
 * `meta.json` describes is still the one on disk: when it is not, no stale copy may stand in
 * (specs/web-fetch.md#stale-copy).
 */
export class CacheWriteError extends WebFetchError {
  /** Whether the write renamed a file before it failed. */
  readonly renamed: boolean;
  /** Whether the write's signal fired and stopped it between renames. */
  readonly cut: boolean;

  constructor(dir: string, reason: string, outcome: { renamed: boolean; cut: boolean }) {
    super("fetch", `WebFetch: cannot write the cache entry ${dir}: ${reason}`);
    this.renamed = outcome.renamed;
    this.cut = outcome.cut;
  }

  /** False when the entry on disk no longer matches the `meta.json` beside it. */
  get intact(): boolean {
    return !this.cut && !this.renamed;
  }
}

/**
 * Writes an entry's files (specs/web-fetch.md#writing): the stored file, `extracted.md` only when
 * the extraction differs from `content.md`, `content.md` and last `meta.json` with their hashes;
 * then removes an `extracted.md` that would equal `content.md` and every stored file `meta.json`
 * does not name. Stops between renames when `signal` fires, which also ends the wait for the lock.
 */
export async function writeEntryFiles(
  location: CacheLocation,
  paths: EntryPaths,
  entry: EntryWrite,
  signal?: AbortSignal,
): Promise<WriteOutcome> {
  const notices: string[] = [];
  // specs/web-fetch.md#entry-lock: a write creates the entry directory before it takes the lock.
  await createDirectories(location, paths);
  // One hold covers the renames and what the write removes after them, so no other holder of the
  // entry can rename a stored file into the path this write is about to clear (specs/web-fetch.md#writing).
  return withEntryLock(
    paths.dir,
    async () => {
      // specs/web-fetch.md#writing: a call's write first removes the temporary files a writer ended
      // mid-write left behind.
      if (entry.fromFetch === true) await removeTemporary(paths, notices);
      return writeLocked(paths, entry, notices, signal);
    },
    { signal },
  );
}

/** The write of `writeEntryFiles`, holding the entry's lock. */
async function writeLocked(
  paths: EntryPaths,
  entry: EntryWrite,
  notices: string[],
  signal: AbortSignal | undefined,
): Promise<WriteOutcome> {
  if (entry.revalidates !== undefined) {
    // specs/web-fetch.md#freshness: a 304 whose entry another write replaced writes nothing.
    const latest = await readEntryFiles(paths);
    if (typeof latest === "string") {
      throw new CacheWriteError(paths.dir, "the entry changed during revalidation", {
        renamed: false,
        cut: false,
      });
    }
    const was = entry.revalidates;
    if (
      latest.meta.fetchedAt !== was.fetchedAt ||
      latest.meta.contentSha256 !== was.contentSha256 ||
      latest.meta.fileSha256 !== was.fileSha256
    ) {
      return { meta: latest.meta, content: latest.content, notices, replaced: latest };
    }
  }
  const { write, dropChunks } =
    entry.fromFetch === true
      ? await mergeLatest(paths, entry)
      : { write: entry, dropChunks: false };
  const next = await hashEntry(paths, write);
  const separate = write.extracted !== write.content;
  const files: (readonly [path: string, content: string | Buffer])[] = [
    ...(write.file === undefined ? [] : [write.file]),
    ...(separate ? [[paths.extracted, write.extracted] as const] : []),
    [paths.content, write.content],
    [paths.meta, serializeMeta(next)],
  ];
  const keep = new Set<string>(next.fileName == null ? [] : [next.fileName]);
  if (write.file !== undefined) keep.add(basename(write.file[0]));
  await renameFiles(paths.dir, files, signal);
  if (!separate) await removeDuplicate(paths.dir, paths.extracted, notices);
  await removeStrayFiles(paths.dir, keep, notices);
  if (dropChunks) {
    await checkEntryLock(paths.dir);
    try {
      await rm(paths.chunks, { recursive: true, force: true });
    } catch (error) {
      notices.push(removeNotice(paths.chunks, error));
    }
  }
  return { meta: next, content: write.content, notices };
}

/**
 * Removes every file of the entry directory and of its `reformat` directory whose name starts with
 * `.` and ends in `.tmp`, reporting each removal that fails (specs/web-fetch.md#writing).
 */
async function removeTemporary(paths: EntryPaths, notices: string[]): Promise<void> {
  for (const dir of [paths.dir, paths.chunks]) {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (error) {
      if (isRecord(error) && error.code === "ENOENT") continue;
      notices.push(removeNotice(dir, error));
      continue;
    }
    for (const name of names) {
      if (!name.startsWith(".") || !name.endsWith(".tmp")) continue;
      const path = join(dir, name);
      await checkEntryLock(paths.dir);
      try {
        await rm(path, { force: true });
      } catch (error) {
        notices.push(removeNotice(path, error));
      }
    }
  }
}

/**
 * A fetch's write started from the latest `meta.json` (specs/web-fetch.md#writing): the latest
 * reformat, its `contentModel` and `content.md` are kept when its source is this extraction.
 */
async function mergeLatest(
  paths: EntryPaths,
  entry: EntryWrite,
): Promise<{ write: EntryWrite; dropChunks: boolean }> {
  const latest = await readEntryFiles(paths);
  const reformat = typeof latest === "string" ? null : latest.meta.reformat;
  if (typeof latest !== "string" && reformat?.sourceSha256 === sha256(entry.extracted)) {
    const meta: Meta = {
      ...entry.meta,
      contentModel: latest.meta.contentModel ?? null,
      reformat,
    };
    return { write: { ...entry, content: latest.content, meta }, dropChunks: false };
  }
  const meta: Meta = { ...entry.meta, contentModel: null, reformat: null };
  return { write: { ...entry, content: entry.extracted, meta }, dropChunks: true };
}

function isChunkFile(value: unknown): value is ChunkFile {
  return (
    isRecord(value) &&
    isString(value.model) &&
    isString(value.sourceSha256) &&
    isString(value.chunkSha256) &&
    CHUNK_FILE_RESULTS.some((result) => result === value.result) &&
    isNullableString(value.text)
  );
}

/** The path of chunk file `<n>` (specs/web-fetch.md#entry-layout). */
export function chunkFilePath(paths: EntryPaths, index: number): string {
  return join(paths.chunks, `${index}.json`);
}

/** Chunk file `<n>`, `"absent"`, or `"unreadable"` when it does not parse with its types (specs/web-fetch.md#reformat-task). */
export async function readChunkFile(
  paths: EntryPaths,
  index: number,
): Promise<ChunkFile | "absent" | "unreadable"> {
  let text: string | undefined;
  try {
    text = await readOptional(chunkFilePath(paths, index));
  } catch {
    // A chunk file that cannot be read is reported as unreadable by the task's result.
    return "unreadable";
  }
  if (text === undefined) return "absent";
  try {
    const parsed: unknown = JSON.parse(text);
    return isChunkFile(parsed) ? parsed : "unreadable";
  } catch {
    return "unreadable";
  }
}

/**
 * Writes chunk file `<n>` through a temporary file and a rename (specs/web-fetch.md#writing), in a
 * hold of the entry's lock that the caller took.
 */
export async function writeChunkFile(
  paths: EntryPaths,
  index: number,
  file: ChunkFile,
): Promise<void> {
  const temp = join(paths.chunks, `.${randomBytes(6).toString("hex")}.tmp`);
  try {
    await mkdir(paths.chunks, { recursive: true });
    await writeFile(temp, `${JSON.stringify(file)}\n`);
    await checkEntryLock(paths.dir);
    await rename(temp, chunkFilePath(paths, index));
  } catch (error) {
    await rm(temp, { force: true });
    if (error instanceof EntryLockError) throw error;
    throw new CacheWriteError(paths.dir, errorMessage(error), { renamed: false, cut: false });
  }
}

/**
 * The entry's fields with the SHA-256 of each file the write leaves in place: the content written,
 * the stored file written or the one an earlier write left, and the extraction
 * (specs/web-fetch.md#entry-layout).
 */
async function hashEntry(paths: EntryPaths, entry: EntryWrite): Promise<Meta> {
  const name = entry.meta.fileName ?? null;
  let fileSha256: string | null = null;
  if (entry.file !== undefined) {
    fileSha256 = sha256Bytes(entry.file[1]);
  } else if (name !== null) {
    let stored: Buffer | undefined;
    try {
      stored = await readOptionalBytes(filePath(paths.dir, name));
    } catch (error) {
      throw new CacheWriteError(paths.dir, errorMessage(error), { renamed: false, cut: false });
    }
    fileSha256 = stored === undefined ? null : sha256Bytes(stored);
  }
  return {
    ...entry.meta,
    extractedSha256: sha256(entry.extracted),
    contentSha256: sha256(entry.content),
    fileSha256,
  };
}

/**
 * Removes an `extracted.md` that would equal `content.md` (specs/web-fetch.md#writing). The write's
 * `meta.json` is already renamed, so a failed removal is a notice, not a failed write.
 */
async function removeDuplicate(dir: string, extracted: string, notices: string[]): Promise<void> {
  await checkEntryLock(dir);
  try {
    await rm(extracted, { force: true });
  } catch (error) {
    notices.push(removeNotice(extracted, error));
  }
}

/**
 * Removes every stored file of the entry that this `meta.json` does not name, reporting each
 * removal that fails (specs/web-fetch.md#writing).
 */
async function removeStrayFiles(
  dir: string,
  keep: ReadonlySet<string>,
  notices: string[],
): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return;
    notices.push(removeNotice(dir, error));
    return;
  }
  for (const name of names) {
    if (!name.startsWith("file.") || keep.has(name)) continue;
    const path = join(dir, name);
    let file: boolean;
    try {
      file = (await stat(path)).isFile();
    } catch (error) {
      notices.push(removeNotice(path, error));
      continue;
    }
    if (!file) continue;
    await checkEntryLock(dir);
    try {
      await rm(path, { force: true });
    } catch (error) {
      notices.push(removeNotice(path, error));
    }
  }
}

function removeNotice(path: string, error: unknown): string {
  return `Cannot remove ${path}: ${errorMessage(error)}.`;
}

/**
 * Fills the fields an older entry may lack and reads its `reformat` in this version's form
 * (specs/web-fetch.md#entry-layout).
 */
function normalizeMeta(meta: Meta, rawReformat: unknown, hasExtracted: boolean): Meta {
  const reformat = isRecord(rawReformat) ? normalizeReformat(rawReformat) : null;
  const legacy = hasExtracted ? (reformat?.model ?? null) : null;
  const contentModel = meta.contentModel === undefined ? legacy : meta.contentModel;
  const files = meta.fileName === undefined ? { fileName: null, fileBytes: null } : {};
  return {
    ...meta,
    ...files,
    accept: meta.accept ?? ACCEPT,
    contentModel,
    reformat,
    plainText: meta.plainText ?? false,
  };
}

/**
 * Creates the cache directory when absent, and its `.gitignore` when absent for an owned location,
 * or when this call created a folder-path location (specs/web-fetch.md#cache-location).
 */
export async function ensureCacheDirectory(location: CacheLocation): Promise<void> {
  const created = await mkdir(location.dir, { recursive: true });
  if (!location.owned && created === undefined) return;
  try {
    await writeFile(join(location.dir, ".gitignore"), "*\n", { flag: "wx" });
  } catch (error) {
    if (!(isRecord(error) && error.code === "EEXIST")) throw error;
  }
}

/** Creates the cache directory and the entry directory, before a write takes the lock. */
async function createDirectories(location: CacheLocation, paths: EntryPaths): Promise<void> {
  try {
    await ensureCacheDirectory(location);
    await mkdir(paths.dir, { recursive: true });
  } catch (error) {
    throw new CacheWriteError(paths.dir, errorMessage(error), { renamed: false, cut: false });
  }
}

/**
 * Writes the given files of an entry in order, each through a temporary file and a rename,
 * skipping a file whose content is unchanged (specs/web-fetch.md#writing), in a hold of the entry's
 * lock, checked before each rename (specs/web-fetch.md#entry-lock). A `Buffer` is written as
 * bytes, a string as UTF-8 text. `meta.json` is the caller's last file. Stops before the next
 * rename when cut or when the hold is lost.
 */
async function renameFiles(
  dir: string,
  files: readonly (readonly [path: string, content: string | Buffer])[],
  signal: AbortSignal | undefined,
): Promise<void> {
  const temporary: string[] = [];
  let renamed = false;
  const cut = (): CacheWriteError =>
    new CacheWriteError(dir, "the write was cut", { renamed, cut: true });
  const aborting = (): boolean => signal?.aborted === true;
  try {
    for (const [path, content] of files) {
      const unchanged =
        typeof content === "string"
          ? (await readOptional(path)) === content
          : (await readOptionalBytes(path))?.equals(content) === true;
      if (unchanged) continue;
      if (aborting()) throw cut();
      const temp = join(dir, `.${randomBytes(6).toString("hex")}.tmp`);
      temporary.push(temp);
      await writeFile(temp, content);
      if (aborting()) throw cut();
      await checkEntryLock(dir);
      await rename(temp, path);
      renamed = true;
    }
  } catch (error) {
    // The write's own temporary files, unique to it, are removed even when the hold is lost.
    await Promise.all(temporary.map((temp) => rm(temp, { force: true })));
    if (error instanceof CacheWriteError || error instanceof EntryLockError) throw error;
    throw new CacheWriteError(dir, errorMessage(error), { renamed, cut: false });
  }
}

async function readOptionalBytes(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path);
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return undefined;
    throw error;
  }
}

export function serializeMeta(meta: Meta): string {
  return `${JSON.stringify(meta, null, 2)}\n`;
}
