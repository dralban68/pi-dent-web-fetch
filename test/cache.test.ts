/** specs/web-fetch.md#cache, specs/web-fetch.md#result: cache location, entries, freshness, stale copies, result. */

import assert from "node:assert/strict";
import { chmod, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import {
  CacheWriteError,
  entryPaths,
  readEntry,
  sha256,
  sha256Bytes,
  withEntryTurn,
  writeEntryFiles,
  type EntryPaths,
  type Meta,
} from "../lib/cache.ts";
import type { CacheLocation } from "../lib/location.ts";
import { boundTurns, type Turns } from "../lib/turns.ts";
import { call, html, resultText, startServer, tempDir, text } from "./helpers.ts";

const PAGE = `<article><h1>Cached</h1><p>${"Text worth caching for later reading. ".repeat(10)}</p></article>`;
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const CANONICAL = "http://127.0.0.1/doc";

async function readMeta(cwd: string, path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(cwd, path, "..", "meta.json"), "utf8"));
}

async function age(cwd: string, path: string, hours: number): Promise<void> {
  const file = join(cwd, path, "..", "meta.json");
  const meta = JSON.parse(await readFile(file, "utf8"));
  meta.fetchedAt = new Date(Date.now() - hours * 3_600_000).toISOString();
  await writeFile(file, JSON.stringify(meta));
}

/** An entry's fields; a write sets the three hashes itself (specs/web-fetch.md#writing). */
function fixture(overrides: Partial<Meta> = {}): Meta {
  return {
    url: CANONICAL,
    canonicalUrl: CANONICAL,
    finalUrl: CANONICAL,
    fetchedAt: "2025-01-01T00:00:00.000Z",
    status: 200,
    contentType: "text/markdown",
    etag: null,
    lastModified: null,
    title: null,
    bytes: 6,
    fileName: null,
    fileBytes: null,
    extractedSha256: sha256("first\n"),
    reformat: null,
    ...overrides,
  };
}

interface Store {
  readonly location: CacheLocation;
  readonly paths: EntryPaths;
}

function store(cwd: string): Store {
  const location: CacheLocation = { dir: join(cwd, "store"), owned: true };
  return { location, paths: entryPaths(cwd, location.dir, CANONICAL) };
}

/** The outcome of `work`, or the error it threw. */
async function attempt<T>(work: Promise<T>): Promise<T | unknown> {
  return work.then(
    (value) => value,
    (error: unknown) => error,
  );
}

test("4.1 creates the cache directory with a .gitignore of *", async (t) => {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  server.route("/", html(PAGE));
  await call(cwd, { url: `${server.origin}/` });
  assert.equal(await readFile(join(cwd, ".pi", "web-cache", ".gitignore"), "utf8"), "*\n");
});

test("4.1 leaves an existing cache .gitignore and the project's own unchanged", async (t) => {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  server.route("/", html(PAGE));
  await mkdir(join(cwd, ".pi", "web-cache"), { recursive: true });
  await writeFile(join(cwd, ".pi", "web-cache", ".gitignore"), "custom\n");
  await call(cwd, { url: `${server.origin}/` });
  assert.equal(await readFile(join(cwd, ".pi", "web-cache", ".gitignore"), "utf8"), "custom\n");
  await assert.rejects(readFile(join(cwd, ".gitignore")), { code: "ENOENT" });
});

test("4.2 an unreformatted entry holds content.md, meta.json with every field and the raw file, no extracted.md", async (t) => {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  server.route("/doc", (_req, res) => {
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      etag: '"v1"',
      "last-modified": "Wed, 01 Jan 2025 00:00:00 GMT",
    });
    res.end(`<html><head><title>Doc</title></head><body>${PAGE}</body></html>`);
  });
  const result = await call(cwd, { url: `${server.origin}/doc#part` });
  const { details } = result;
  const port = new URL(server.origin).port;
  assert.match(
    details.path,
    new RegExp(`^\\.pi/web-cache/127\\.0\\.0\\.1_${port}/doc-[0-9a-f]{8}/content\\.md$`),
  );
  assert.equal(details.absolutePath, join(cwd, details.path));
  assert.equal(details.extractedPath, details.path);
  const dir = join(cwd, details.path, "..");
  assert.deepEqual((await readdir(dir)).toSorted(), ["content.md", "file.html", "meta.json"]);
  const meta = await readMeta(cwd, details.path);
  assert.deepEqual(Object.keys(meta).toSorted(), [
    "accept",
    "bytes",
    "canonicalUrl",
    "contentModel",
    "contentSha256",
    "contentType",
    "etag",
    "extractedSha256",
    "fetchedAt",
    "fileBytes",
    "fileName",
    "fileSha256",
    "finalUrl",
    "lastModified",
    "plainText",
    "reformat",
    "status",
    "title",
    "url",
  ]);
  assert.equal(meta.url, `${server.origin}/doc#part`);
  assert.equal(meta.canonicalUrl, `${server.origin}/doc`);
  assert.equal(meta.status, 200);
  assert.equal(meta.etag, '"v1"');
  assert.equal(meta.lastModified, "Wed, 01 Jan 2025 00:00:00 GMT");
  assert.equal(meta.contentType, "text/html; charset=utf-8");
  assert.equal(meta.title, "Doc");
  assert.equal(meta.reformat, null);
  assert.equal(meta.contentModel, null);
  assert.match(String(meta.fetchedAt), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.equal(sha256(await readFile(join(dir, "content.md"), "utf8")), meta.contentSha256);
  assert.equal(meta.extractedSha256, meta.contentSha256);
  assert.equal(meta.fileName, "file.html");
  assert.equal(meta.fileBytes, meta.bytes);
  assert.equal(meta.fileSha256, sha256Bytes(await readFile(join(dir, "file.html"))));
});

test("4.2 URLs with one canonical form share one entry", async (t) => {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  server.route("/a", html(PAGE));
  const first = await call(cwd, { url: `${server.origin}/a?x=1&utm_campaign=c` });
  const second = await call(cwd, { url: `${server.origin}/a?x=1#y` });
  assert.equal(first.details.path, second.details.path);
  assert.equal(second.details.status, "cached");
});

test("4.4 a fresh entry is served from disk with no request", async (t) => {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  server.route("/", html(PAGE));
  await call(cwd, { url: `${server.origin}/` });
  const again = await call(cwd, { url: `${server.origin}/` });
  assert.equal(again.details.status, "cached");
  assert.equal(server.requests.length, 1);
  assert.ok(resultText(again).startsWith("WebFetch: cached\n"));
});

test("4.4 an old entry is revalidated with its validators; a 304 changes only fetchedAt", async (t) => {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  server.route("/", (req, res) => {
    if (req.headers["if-none-match"] === '"v1"') return void res.writeHead(304).end();
    res.writeHead(200, {
      "content-type": "text/markdown",
      etag: '"v1"',
      "last-modified": "Wed, 01 Jan 2025 00:00:00 GMT",
    });
    res.end("# Page\n");
  });
  const first = await call(cwd, { url: `${server.origin}/` });
  await age(cwd, first.details.path, 25);
  const before = await readMeta(cwd, first.details.path);
  const second = await call(cwd, { url: `${server.origin}/` });
  assert.equal(second.details.status, "revalidated");
  assert.equal(server.requests[1]?.headers["if-none-match"], '"v1"');
  assert.equal(server.requests[1]?.headers["if-modified-since"], "Wed, 01 Jan 2025 00:00:00 GMT");
  const after = await readMeta(cwd, first.details.path);
  assert.notEqual(after.fetchedAt, before.fetchedAt);
  assert.deepEqual({ ...after, fetchedAt: null }, { ...before, fetchedAt: null });
});

test("4.4 maxAgeHours 0 revalidates at once; refresh fetches with no validators", async (t) => {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  let version = 1;
  server.route("/", (_req, res) => {
    res.writeHead(200, { "content-type": "text/markdown", etag: `"v${version}"` });
    res.end(`# Version ${version}\n`);
  });
  await call(cwd, { url: `${server.origin}/` });
  version = 2;
  const zero = await call(cwd, { url: `${server.origin}/`, maxAgeHours: 0 });
  assert.equal(zero.details.status, "fetched");
  assert.equal(server.requests[1]?.headers["if-none-match"], '"v1"');
  const refreshed = await call(cwd, { url: `${server.origin}/`, refresh: true });
  assert.equal(refreshed.details.status, "fetched");
  assert.equal(server.requests[2]?.headers["if-none-match"], undefined);
  assert.equal(refreshed.details.title, "Version 2");
});

test("2.1 refuses a negative maxAgeHours", async (t) => {
  await assert.rejects(call(await tempDir(t), { url: "https://example.com/", maxAgeHours: -1 }), {
    message: "WebFetch: maxAgeHours must be a number of 0 or more",
  });
});

test("4.5 a failed refetch serves the entry as stale, with its date", async (t) => {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  let fail = false;
  server.route("/", (_req, res) => {
    if (fail) return void res.writeHead(500).end();
    res.writeHead(200, { "content-type": "text/markdown" }).end("# Kept\n");
  });
  const first = await call(cwd, { url: `${server.origin}/` });
  fail = true;
  const stale = await call(cwd, { url: `${server.origin}/`, refresh: true });
  assert.equal(stale.details.status, "stale");
  assert.ok(
    stale.details.notices.includes(
      `Refetch failed (WebFetch: HTTP 500 from ${server.origin}/); serving the copy fetched at ${first.details.fetchedAt}.`,
    ),
  );
  assert.ok(resultText(stale).includes("# Kept"));
});

test("4.5 a body past the cap on refetch also serves the stale copy", async (t) => {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  let big = false;
  server.route("/", (_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(big ? "a".repeat(10 * 1024 * 1024 + 1) : "small");
  });
  await call(cwd, { url: `${server.origin}/` });
  big = true;
  const stale = await call(cwd, { url: `${server.origin}/`, refresh: true });
  assert.equal(stale.details.status, "stale");
  assert.match(stale.details.notices[0] ?? "", /exceeds 10485760 bytes; nothing was cached/);
});

test("4.5 an invalid URL is an error even when nothing could be served", async (t) => {
  await assert.rejects(call(await tempDir(t), { url: "mailto:a@b" }), /only http and https/);
});

test("4.2 an unreadable entry is replaced, with a notice", async (t) => {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  server.route("/", text("# Fine\n"));
  const first = await call(cwd, { url: `${server.origin}/` });
  await writeFile(join(cwd, first.details.path, "..", "meta.json"), "{ not json");
  const second = await call(cwd, { url: `${server.origin}/` });
  assert.equal(second.details.status, "fetched");
  assert.ok(
    second.details.notices.includes("The cache entry was unreadable and has been replaced."),
  );
});

test("4.2 meta.json holds the stored file's hash; a stored file that no longer matches is unreadable", async (t) => {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  server.route("/pic.png", (_req, res) => {
    res.writeHead(200, { "content-type": "image/png" });
    res.end(PNG);
  });
  const first = await call(cwd, { url: `${server.origin}/pic.png` });
  const dir = join(cwd, first.details.path, "..");
  const meta = await readMeta(cwd, first.details.path);
  assert.equal(meta.fileName, "file.png");
  assert.equal(meta.fileSha256, sha256Bytes(await readFile(join(dir, "file.png"))));
  assert.equal(meta.contentSha256, sha256(""));
  assert.equal(meta.extractedSha256, meta.contentSha256);
  await writeFile(join(dir, "file.png"), Buffer.concat([PNG, Buffer.from("more")]));
  const second = await call(cwd, { url: `${server.origin}/pic.png` });
  assert.equal(second.details.status, "fetched");
  assert.ok(
    second.details.notices.includes("The cache entry was unreadable and has been replaced."),
  );
});

test("4.4 a revalidated entry keeps the stored file's hash and stays valid", async (t) => {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  server.route("/pic.png", (req, res) => {
    if (req.headers["if-none-match"] === '"v1"') return void res.writeHead(304).end();
    res.writeHead(200, { "content-type": "image/png", etag: '"v1"' });
    res.end(PNG);
  });
  const first = await call(cwd, { url: `${server.origin}/pic.png` });
  await age(cwd, first.details.path, 25);
  const revalidated = await call(cwd, { url: `${server.origin}/pic.png` });
  assert.equal(revalidated.details.status, "revalidated");
  const meta = await readMeta(cwd, first.details.path);
  assert.equal(meta.fileSha256, sha256Bytes(PNG));
  const again = await call(cwd, { url: `${server.origin}/pic.png` });
  assert.equal(again.details.status, "cached");
  assert.equal(server.requests.length, 2);
});

test("4.2 an entry of an older version without the new hashes is served from the cache", async (t) => {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  server.route("/", text("# Older\n"));
  const first = await call(cwd, { url: `${server.origin}/` });
  const file = join(cwd, first.details.path, "..", "meta.json");
  const meta = JSON.parse(await readFile(file, "utf8"));
  delete meta.contentSha256;
  delete meta.fileSha256;
  await writeFile(file, `${JSON.stringify(meta, null, 2)}\n`);
  const second = await call(cwd, { url: `${server.origin}/` });
  assert.equal(second.details.status, "cached");
  assert.equal(server.requests.length, 1);
  assert.ok(resultText(second).includes("# Older"));
});

test("4.3 a stored file meta.json does not name leaves the entry from cache, removed by the next write", async (t) => {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  server.route("/pic.png", (_req, res) => {
    res.writeHead(200, { "content-type": "image/png" });
    res.end(PNG);
  });
  const first = await call(cwd, { url: `${server.origin}/pic.png` });
  const dir = join(cwd, first.details.path, "..");
  await writeFile(join(dir, "file.old"), await readFile(join(dir, "file.png")));
  const served = await call(cwd, { url: `${server.origin}/pic.png` });
  assert.equal(served.details.status, "cached");
  assert.equal(server.requests.length, 1);
  const refreshed = await call(cwd, { url: `${server.origin}/pic.png`, refresh: true });
  assert.equal(refreshed.details.status, "fetched");
  assert.deepEqual((await readdir(dir)).toSorted(), ["content.md", "file.png", "meta.json"]);
});

test("9.1 the result lists the paths, status, title, URL, date, length, and a preview cut at 4000", async (t) => {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  const body = `# Long\n\n${"x".repeat(5000)}\n`;
  server.route("/long", text(body));
  const result = await call(cwd, { url: `${server.origin}/long` });
  const lines = resultText(result).split("\n");
  const { details } = result;
  const timings = Object.entries(details.timings)
    .map(([name, ms]) => `${name} ${ms} ms`)
    .join(", ");
  assert.deepEqual(lines.slice(0, 10), [
    "WebFetch: fetched",
    `Path: ${details.path}`,
    `Absolute path: ${details.absolutePath}`,
    "Title: Long",
    `URL: ${server.origin}/long`,
    `Fetched at: ${details.fetchedAt}`,
    `Length: ${body.length} characters`,
    "Reformat: none",
    `Timings: ${timings}`,
    "",
  ]);
  assert.equal(details.previewLength, 4000);
  assert.equal(
    lines.at(-1),
    `[${body.length - 4000} more characters; read the rest from ${details.path}]`,
  );
});

test("9.1 the preview does not split a surrogate pair", async (t) => {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  server.route("/emoji", text(`${"a".repeat(3999)}😀tail`, "text/plain"));
  const result = await call(cwd, { url: `${server.origin}/emoji` });
  assert.equal(result.details.previewLength, 3999);
});

test("4.3 a write cut by its signal renames nothing, removes its temporary files, and the entry stays valid", async (t) => {
  const cwd = await tempDir(t);
  const { location, paths } = store(cwd);
  await writeEntryFiles(location, paths, {
    extracted: "first\n",
    content: "first\n",
    meta: fixture(),
  });
  const controller = new AbortController();
  controller.abort();
  const failure = await attempt(
    writeEntryFiles(
      location,
      paths,
      { extracted: "second\n", content: "second\n", meta: fixture({ bytes: 7 }) },
      controller.signal,
    ),
  );
  assert.ok(failure instanceof CacheWriteError);
  assert.equal(failure.cut, true);
  assert.equal(failure.intact, false);
  assert.deepEqual((await readdir(paths.dir)).toSorted(), ["content.md", "meta.json"]);
  const read = await readEntry(paths);
  assert.ok(read !== "absent" && read !== "unreadable");
  assert.equal(read.content, "first\n");
});

test("4.3 a write that fails after renaming a file leaves an entry that no longer exists", async (t) => {
  const cwd = await tempDir(t);
  const { location, paths } = store(cwd);
  await writeEntryFiles(location, paths, {
    extracted: "first\n",
    content: "first\n",
    meta: fixture(),
  });
  // A rename onto a non-empty folder fails, after content.md has been renamed.
  await rm(paths.meta);
  await mkdir(join(paths.meta, "kept"), { recursive: true });
  await writeFile(join(paths.meta, "kept", "x"), "");
  const failure = await attempt(
    writeEntryFiles(location, paths, {
      extracted: "second\n",
      content: "second\n",
      meta: fixture({ bytes: 7 }),
    }),
  );
  assert.ok(failure instanceof CacheWriteError);
  assert.equal(failure.renamed, true);
  assert.equal(failure.intact, false);
  assert.equal(await readFile(paths.content, "utf8"), "second\n", "a newer file than meta.json");
  assert.equal(await readEntry(paths), "unreadable");
  assert.deepEqual((await readdir(paths.dir)).toSorted(), ["content.md", "meta.json"]);
});

test("4.3 no two turns of one entry overlap", async (t) => {
  const cwd = await tempDir(t);
  const { paths } = store(cwd);
  const order: string[] = [];
  let release: () => void = () => {};
  const first = withEntryTurn(paths.dir, async () => {
    order.push("first start");
    await new Promise<void>((settle) => {
      release = settle;
    });
    order.push("first end");
  });
  const second = withEntryTurn(paths.dir, async () => {
    order.push("second");
  });
  await new Promise((settle) => setImmediate(settle));
  assert.deepEqual(order, ["first start"], "the second turn waits");
  release();
  await Promise.all([first, second]);
  assert.deepEqual(order, ["first start", "first end", "second"]);
});

// specs/web-fetch.md#writing: turns are per process, shared by every extension instance.
test("4.3 a second copy of the turns module takes turns on the same entry", async (t) => {
  const cwd = await tempDir(t);
  const { paths } = store(cwd);
  const copy: { readonly createTurns: () => Turns } = await import(
    new URL("../lib/turns.ts?instance=second", import.meta.url).href
  );
  const order: string[] = [];
  let release: () => void = () => {};
  const first = withEntryTurn(paths.dir, async () => {
    order.push("first start");
    await new Promise<void>((settle) => {
      release = settle;
    });
    order.push("first end");
  });
  const second = copy.createTurns().run(paths.dir, async () => {
    order.push("second");
  });
  await new Promise((settle) => setImmediate(settle));
  assert.deepEqual(order, ["first start"], "the other copy's turn waits");
  release();
  await Promise.all([first, second]);
  assert.deepEqual(order, ["first start", "first end", "second"]);
});

test("4.3 a read and a write of one entry wait for the turn the other holds", async (t) => {
  const cwd = await tempDir(t);
  const { location, paths } = store(cwd);
  await writeEntryFiles(location, paths, {
    extracted: "first\n",
    content: "first\n",
    meta: fixture(),
  });
  let release: () => void = () => {};
  const holding = withEntryTurn(
    paths.dir,
    () =>
      new Promise<void>((settle) => {
        release = settle;
      }),
  );
  let readDone = false;
  let writeDone = false;
  const read = readEntry(paths).then((entry) => {
    readDone = true;
    return entry;
  });
  const write = writeEntryFiles(location, paths, {
    extracted: "second\n",
    content: "second\n",
    meta: fixture({ bytes: 7 }),
  }).then((outcome) => {
    writeDone = true;
    return outcome;
  });
  await new Promise((settle) => setImmediate(settle));
  assert.equal(readDone, false);
  assert.equal(writeDone, false);
  release();
  await holding;
  const [entry, outcome] = await Promise.all([read, write]);
  assert.ok(entry !== "absent" && entry !== "unreadable");
  assert.equal(entry.content, "first\n");
  assert.equal(outcome.meta.contentSha256, sha256("second\n"));
  const after = await readEntry(paths);
  assert.ok(after !== "absent" && after !== "unreadable");
  assert.equal(after.content, "second\n");
});

test("4.3 a stored file that cannot be removed is a notice of the write", async (t) => {
  if (process.getuid?.() === 0) {
    t.skip("a removal needs a folder the user cannot write");
    return;
  }
  const cwd = await tempDir(t);
  const { location, paths } = store(cwd);
  const entry = {
    extracted: "",
    content: "",
    meta: fixture({ fileName: "file.png", fileBytes: PNG.length, bytes: PNG.length }),
    file: [join(paths.dir, "file.png"), PNG] as const,
  };
  await writeEntryFiles(location, paths, entry);
  await writeFile(join(paths.dir, "file.old"), PNG);
  await chmod(paths.dir, 0o555);
  const outcome = await writeEntryFiles(location, paths, entry);
  await chmod(paths.dir, 0o755);
  assert.equal(outcome.notices.length, 1);
  assert.match(outcome.notices[0] ?? "", /^Cannot remove .*file\.old: .+\.$/);
  assert.ok((await readFile(join(paths.dir, "file.old"))).equals(PNG), "still there");
  const read = await readEntry(paths);
  assert.ok(read !== "absent" && read !== "unreadable");
  assert.equal(read.meta.fileName, "file.png");
});

// specs/web-fetch.md#writing: a failed write is the tool error, whatever step fails.
test("4.3 a cache directory that cannot be created fails the write as a cache write error", async (t) => {
  if (process.getuid?.() === 0) {
    t.skip("a folder the user cannot write needs a user that is not root");
    return;
  }
  const cwd = await tempDir(t);
  const { location, paths } = store(cwd);
  await chmod(cwd, 0o555);
  try {
    const failure = await attempt(
      writeEntryFiles(location, paths, {
        extracted: "first\n",
        content: "first\n",
        meta: fixture(),
      }),
    );
    assert.ok(failure instanceof CacheWriteError);
    assert.equal(failure.renamed, false);
    assert.equal(failure.cut, false);
    assert.equal(failure.intact, true);
    assert.match(failure.message, /^WebFetch: cannot write the cache entry .+: .+/);
    assert.ok(failure.message.includes(paths.dir));
  } finally {
    await chmod(cwd, 0o755);
  }
});

// specs/web-fetch.md#writing: a stored file that cannot be read fails the write before any rename.
test("4.3 an entry whose stored file cannot be read fails the write as a cache write error", async (t) => {
  if (process.getuid?.() === 0) {
    t.skip("a folder the user cannot read needs a user that is not root");
    return;
  }
  const cwd = await tempDir(t);
  const { location, paths } = store(cwd);
  await writeEntryFiles(location, paths, {
    extracted: "",
    content: "",
    meta: fixture({ fileName: "file.png", fileBytes: PNG.length, bytes: PNG.length }),
    file: [join(paths.dir, "file.png"), PNG],
  });
  await chmod(paths.dir, 0o000);
  try {
    const failure = await attempt(
      writeEntryFiles(location, paths, {
        extracted: "second\n",
        content: "second\n",
        meta: fixture({ fileName: "file.png", fileBytes: PNG.length, bytes: PNG.length }),
      }),
    );
    assert.ok(failure instanceof CacheWriteError);
    assert.equal(failure.renamed, false);
    assert.equal(failure.intact, true);
  } finally {
    await chmod(paths.dir, 0o755);
  }
});

// specs/web-fetch.md#writing: a duplicate extracted.md that cannot be removed is a notice; the entry stays.
test("4.3 a duplicate extracted.md that cannot be removed is a notice, and the new entry stays", async (t) => {
  const cwd = await tempDir(t);
  const { location, paths } = store(cwd);
  await writeEntryFiles(location, paths, {
    extracted: "first\n",
    content: "other\n",
    meta: fixture(),
  });
  // A folder cannot be removed without `recursive`, and the renames before the removal succeed.
  await rm(paths.extracted);
  await mkdir(paths.extracted);
  await writeFile(join(paths.extracted, "kept"), "");
  const outcome = await writeEntryFiles(location, paths, {
    extracted: "second\n",
    content: "second\n",
    meta: fixture({ bytes: 7 }),
  });
  assert.equal(outcome.notices.length, 1);
  assert.match(outcome.notices[0] ?? "", /^Cannot remove .*extracted\.md: .+\.$/);
  assert.equal(outcome.meta.contentSha256, sha256("second\n"));
  assert.equal(await readFile(paths.content, "utf8"), "second\n");
});

// specs/web-fetch.md#writing: a stored file that cannot be inspected is a removal notice, and stays.
test("4.3 a stray stored file that cannot be inspected is a removal notice and stays", async (t) => {
  const cwd = await tempDir(t);
  const { location, paths } = store(cwd);
  await writeEntryFiles(location, paths, {
    extracted: "first\n",
    content: "first\n",
    meta: fixture(),
  });
  // A link to itself: stat fails on it with ELOOP, on any system and user.
  const loop = join(paths.dir, "file.loop");
  await symlink(loop, loop);
  const outcome = await writeEntryFiles(location, paths, {
    extracted: "second\n",
    content: "second\n",
    meta: fixture({ bytes: 7 }),
  });
  assert.equal(outcome.notices.length, 1);
  assert.match(outcome.notices[0] ?? "", /^Cannot remove .*file\.loop: .+\.$/);
  assert.ok((await readdir(paths.dir)).includes("file.loop"), "still there");
});

// specs/web-fetch.md#writing: a turn ends at the latest when the call that holds it settles.
test("4.3 a turn that outlives its call does not block a later read of the entry", async (t) => {
  const cwd = await tempDir(t);
  const { paths } = store(cwd);
  const settled = new AbortController();
  // The held turn never ends by its own work: only its call settling releases it.
  void boundTurns(settled.signal, () =>
    withEntryTurn(paths.dir, () => new Promise<void>(() => {})),
  );
  const read = readEntry(paths).then(() => "read");
  const blocked = new Promise<string>((done) => setTimeout(() => done("blocked"), 100));
  assert.equal(await Promise.race([read, blocked]), "blocked", "the held turn blocks the read");
  settled.abort();
  assert.equal(await read, "read");
});
