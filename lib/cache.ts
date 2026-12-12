/** The cache (specs/web-fetch.md#cache-location, specs/web-fetch.md#entry-layout, specs/web-fetch.md#writing): location, entry layout, writing. */

import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { WebFetchError, errorMessage } from "./errors.ts";
import { relativeUnder, type CacheLocation } from "./location.ts";
import { createTurns } from "./turns.ts";

export const NOTICE_UNREADABLE = "The cache entry was unreadable and has been replaced.";

export const KEPT_REASONS = [
  "too long",
  "chunk limit",
  "timed out",
  "model error",
  "truncated",
  "empty output",
  "code changed",
  "links changed",
  "text changed",
] as const;
export type KeptReason = (typeof KEPT_REASONS)[number];
export type PartResult = "reformatted" | KeptReason;

export interface ReformatPart {
  readonly result: PartResult;
  readonly length: number;
}

export interface ReformatMeta {
  readonly model: string;
  readonly sourceSha256: string;
  readonly chunks: number;
  readonly reformatted: number;
  readonly kept: Partial<Record<KeptReason, number>>;
  readonly parts: readonly ReformatPart[];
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
  readonly title: string | null;
  readonly bytes: number;
  /** The stored file's name (`file.<ext>`, 5.8), null when the entry stores no file. */
  readonly fileName?: string | null;
  /** The stored file's size in bytes, null when the entry stores no file. */
  readonly fileBytes?: number | null;
  readonly extractedSha256: string;
  /** SHA-256 of `content.md`; absent only in an entry written by an older version (specs/web-fetch.md#entry-layout). */
  readonly contentSha256?: string;
  /** SHA-256 of the stored file, null when the entry stores none; absent only in an older entry (specs/web-fetch.md#entry-layout). */
  readonly fileSha256?: string | null;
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
  /** `content.md` relative to cwd, with `/` separators, when it is under cwd (specs/web-fetch.md#cache-location). */
  readonly relativeContent: string | undefined;
  /** The display paths of specs/web-fetch.md#cache-location. */
  readonly displayContent: string;
  readonly displayExtracted: string;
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

const turns = createTurns();

/**
 * Runs `work` in a turn of the entry at `dir` (specs/web-fetch.md#writing): no two turns of one
 * entry overlap within this instance, and a turn taken again inside one is part of it.
 */
export function withEntryTurn<T>(dir: string, work: () => Promise<T>): Promise<T> {
  return turns.run(dir, work);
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
  const relativeContent = relativeUnder(cwd, content);
  return {
    dir,
    content,
    extracted,
    meta: join(dir, "meta.json"),
    relativeContent,
    displayContent: relativeContent ?? content,
    displayExtracted: relativeUnder(cwd, extracted) ?? extracted,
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

function isReason(value: unknown): value is KeptReason {
  return KEPT_REASONS.some((reason) => reason === value);
}

function isPart(value: unknown): value is ReformatPart {
  return (
    isRecord(value) &&
    (value.result === "reformatted" || isReason(value.result)) &&
    isNumber(value.length)
  );
}

function isReformat(value: unknown): value is ReformatMeta {
  if (!isRecord(value)) return false;
  const kept = value.kept;
  return (
    isString(value.model) &&
    isString(value.sourceSha256) &&
    isNumber(value.chunks) &&
    isNumber(value.reformatted) &&
    isRecord(kept) &&
    Object.entries(kept).every(([key, count]) => isReason(key) && isNumber(count)) &&
    Array.isArray(value.parts) &&
    value.parts.every(isPart)
  );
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
    isNullableString(value.title) &&
    isNumber(value.bytes) &&
    // Entries written by an older version may lack both fields; they store no file.
    (value.fileName === undefined ||
      (isNullableString(value.fileName) &&
        (value.fileName === null || STORED_NAME.test(value.fileName)))) &&
    (value.fileBytes === undefined || isNullableNumber(value.fileBytes)) &&
    ((value.fileName ?? null) === null) === ((value.fileBytes ?? null) === null) &&
    isHash(value.extractedSha256) &&
    // An entry written by an older version may lack the hashes of content.md and the stored file.
    (value.contentSha256 === undefined || isHash(value.contentSha256)) &&
    (value.fileSha256 === undefined || value.fileSha256 === null || isHash(value.fileSha256)) &&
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
 * checked against the hash `meta.json` states, so a file replaced without it is detected.
 */
export async function readEntry(paths: EntryPaths): Promise<Entry | "absent" | "unreadable"> {
  return withEntryTurn(paths.dir, () => readEntryFiles(paths));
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
  if (!isMeta(parsed)) return "unreadable";
  const meta = normalizeMeta(parsed);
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
}

export interface WriteOutcome {
  /** The `meta.json` written, holding the hashes of the files renamed before it. */
  readonly meta: Meta;
  /** What the call reports, e.g. a stored file that could not be removed (specs/web-fetch.md#writing). */
  readonly notices: readonly string[];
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
 * does not name. Stops between renames when `signal` fires.
 */
export async function writeEntryFiles(
  location: CacheLocation,
  paths: EntryPaths,
  entry: EntryWrite,
  signal?: AbortSignal,
): Promise<WriteOutcome> {
  const notices: string[] = [];
  // One turn covers the renames and what the write removes after them, so no other turn of the entry
  // can rename a stored file into the path this write is about to clear (specs/web-fetch.md#writing).
  const meta = await withEntryTurn(paths.dir, async () => {
    const next = await hashEntry(paths, entry);
    const separate = entry.extracted !== entry.content;
    const files: (readonly [path: string, content: string | Buffer])[] = [
      ...(entry.file === undefined ? [] : [entry.file]),
      ...(separate ? [[paths.extracted, entry.extracted] as const] : []),
      [paths.content, entry.content],
      [paths.meta, serializeMeta(next)],
    ];
    const keep = new Set<string>(next.fileName == null ? [] : [next.fileName]);
    if (entry.file !== undefined) keep.add(basename(entry.file[0]));
    await writeEntry(location, paths, files, signal);
    if (!separate) await removeDuplicate(paths.dir, paths.extracted);
    await removeStrayFiles(paths.dir, keep, notices);
    return next;
  });
  return { meta, notices };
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
    const stored = await readOptionalBytes(filePath(paths.dir, name));
    fileSha256 = stored === undefined ? null : sha256Bytes(stored);
  }
  return {
    ...entry.meta,
    extractedSha256: sha256(entry.extracted),
    contentSha256: sha256(entry.content),
    fileSha256,
  };
}

/** Removes an `extracted.md` that would equal `content.md` (specs/web-fetch.md#writing). */
async function removeDuplicate(dir: string, extracted: string): Promise<void> {
  try {
    await rm(extracted, { force: true });
  } catch (error) {
    // meta.json already describes the files beside it, so the entry stays valid here.
    throw new CacheWriteError(dir, errorMessage(error), { renamed: false, cut: false });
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
    if (!(await isFile(path))) continue;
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

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/** Fills the fields an older entry may lack (specs/web-fetch.md#entry-layout). */
function normalizeMeta(meta: Meta): Meta {
  return meta.fileName === undefined ? { ...meta, fileName: null, fileBytes: null } : meta;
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

/**
 * Writes the given files of an entry in order, each through a temporary file and a rename,
 * skipping a file whose content is unchanged, in one turn of the entry (specs/web-fetch.md#writing).
 * A `Buffer` is written as bytes, a string as UTF-8 text. `meta.json` is the caller's last file.
 */
export async function writeEntry(
  location: CacheLocation,
  paths: EntryPaths,
  files: readonly (readonly [path: string, content: string | Buffer])[],
  signal?: AbortSignal,
): Promise<void> {
  await ensureCacheDirectory(location);
  await mkdir(paths.dir, { recursive: true });
  await withEntryTurn(paths.dir, () => renameFiles(paths.dir, files, signal));
}

/** Renames each file that changed onto its final name, or stops before the next rename when cut. */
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
      await rename(temp, path);
      renamed = true;
    }
  } catch (error) {
    await Promise.all(temporary.map((temp) => rm(temp, { force: true })));
    if (error instanceof CacheWriteError) throw error;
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
