/**
 * Workers that cannot start (specs/web-fetch.md#extraction-worker): the work runs in the tool's
 * thread with its notice; an entry that fails for a lasting cause is not tried again for the rest
 * of the process, one that fails for any other cause is.
 */

import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import { extract } from "../lib/extract.ts";
import { extractInWorker } from "../lib/extract-worker.ts";
import { extractPdf } from "../lib/pdf.ts";
import { buildPdf, textRun } from "./helpers/pdf.ts";
import { call, startServer, tempDir } from "./helpers.ts";

const PAGE = "# Title\n\nSome text with <span hidden>hidden</span> words.\n";

const extractNotice = (reason: string): string =>
  `Extraction ran in the tool's thread: workers are unavailable (${reason}); a slow page can delay the session.`;

/**
 * A worker entry that records each start in a file of its folder, then fails before `ready` by
 * running `fail`; `starts` reads how many workers it started.
 */
async function failingEntry(t: TestContext, fail: string) {
  const dir = await tempDir(t);
  const log = join(dir, "starts.log");
  await writeFile(log, "");
  const entry = join(dir, "entry.mjs");
  await writeFile(
    entry,
    `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(log)}, "x");\n${fail}\n`,
  );
  return {
    url: pathToFileURL(entry),
    starts: async () => (await readFile(log, "utf8")).length,
  };
}

/** An entry whose module imports one that does not exist: `ERR_MODULE_NOT_FOUND`, a lasting cause. */
const MISSING_MODULE = 'await import("./no-such-module.mjs");';

/** A loopback server serving `body` as `type` at `/doc`, and a temporary cwd; `serve` changes the body. */
async function serve(t: TestContext, body: string | Buffer, type: string) {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  const route = (next: string | Buffer): void =>
    server.route("/doc", (_req, res) => {
      res.writeHead(200, { "content-type": type });
      res.end(next);
    });
  route(body);
  return { cwd, url: `${server.origin}/doc`, serve: route };
}

// specs/web-fetch.md#extraction-worker, specs/web-fetch.md#test-seam
test("5.10 an extraction entry whose module is not found runs in the tool's thread, not tried again", async (t) => {
  const entry = await failingEntry(t, MISSING_MODULE);
  const { cwd, url } = await serve(t, PAGE, "text/markdown; charset=utf-8");
  const first = await call(cwd, { url }, { workers: { extract: entry.url } });
  assert.equal(first.details.status, "fetched");
  assert.equal(
    await readFile(first.details.absolutePath, "utf8"),
    extract("markdown", PAGE, url).markdown,
  );
  const [notice, ...rest] = first.details.notices;
  assert.match(
    notice ?? "",
    /^Extraction ran in the tool's thread: workers are unavailable \(Cannot find module .*no-such-module\.mjs/,
  );
  assert.deepEqual(rest, []);
  assert.equal(await entry.starts(), 1);

  const second = await call(cwd, { url, refresh: true }, { workers: { extract: entry.url } });
  assert.deepEqual(second.details.notices, first.details.notices);
  assert.equal(await entry.starts(), 1, "a second call starts no worker from the entry");
});

// specs/web-fetch.md#extraction-worker, specs/web-fetch.md#test-seam
test("5.10 an extraction entry that throws an Error before ready runs in the tool's thread, then is tried again", async (t) => {
  const entry = await failingEntry(t, 'throw new Error("entry refused");');
  const { cwd, url } = await serve(t, PAGE, "text/markdown; charset=utf-8");
  const first = await call(cwd, { url }, { workers: { extract: entry.url } });
  assert.equal(
    await readFile(first.details.absolutePath, "utf8"),
    extract("markdown", PAGE, url).markdown,
  );
  assert.deepEqual(first.details.notices, [extractNotice("entry refused")]);
  assert.equal(await entry.starts(), 1);

  const second = await call(cwd, { url, refresh: true }, { workers: { extract: entry.url } });
  assert.deepEqual(second.details.notices, [extractNotice("entry refused")]);
  assert.equal(await entry.starts(), 2, "a second call starts a worker from the entry again");
});

/** An HTML page whose in-thread extraction takes about a second, far past the deadline below. */
const SLOW_PAGE = `<!doctype html><html><body><article>${"<div><p>Some words here <b>bold</b> and <a href='/x'>link</a>.</p></div>".repeat(20_000)}</article></body></html>`;
/** The fetch of the page fits well within it; the in-thread extraction does not. */
const AT_SLOW = { deadline: 400, idle: 10_000 } as const;
/** Not an absolute path, nor one starting with ./ or ../: the Worker constructor throws. */
const UNSTARTABLE = "no-such-folder/slow-entry.mjs";

// specs/web-fetch.md#extraction-worker, specs/web-fetch.md#timeout-and-cap
test("5.10 an in-thread extraction that ends past the deadline fails naming extract when no entry exists", async (t) => {
  const { cwd, url } = await serve(t, SLOW_PAGE, "text/html; charset=utf-8");
  await assert.rejects(call(cwd, { url }, { limits: AT_SLOW, workers: { extract: UNSTARTABLE } }), {
    message: /^WebFetch: timed out in extract after \d+\.\d s: http/,
  });
});

// specs/web-fetch.md#extraction-worker, specs/web-fetch.md#stale-copy
test("5.10 an in-thread extraction that ends past the deadline serves the entry stale on a refresh", async (t) => {
  const page = await serve(t, PAGE, "text/html; charset=utf-8");
  const first = await call(page.cwd, { url: page.url }, { workers: { extract: UNSTARTABLE } });
  const before = await readFile(first.details.absolutePath, "utf8");
  page.serve(SLOW_PAGE);
  const again = await call(
    page.cwd,
    { url: page.url, refresh: true },
    { limits: AT_SLOW, workers: { extract: UNSTARTABLE } },
  );
  assert.equal(again.details.status, "stale");
  assert.match(
    again.details.notices.at(-1) ?? "",
    /^Refetch failed \(WebFetch: timed out in extract after \d+\.\d s: /,
  );
  assert.equal(await readFile(again.details.absolutePath, "utf8"), before);
});

// specs/web-fetch.md#extraction-worker, specs/web-fetch.md#test-seam
test("5.10 an extraction entry whose construction throws runs in the tool's thread", async (t) => {
  // Not an absolute path, nor one starting with ./ or ../: the Worker constructor throws.
  const entry = "no-such-folder/extract-entry.mjs";
  const { cwd, url } = await serve(t, PAGE, "text/markdown; charset=utf-8");
  const first = await call(cwd, { url }, { workers: { extract: entry } });
  assert.equal(
    await readFile(first.details.absolutePath, "utf8"),
    extract("markdown", PAGE, url).markdown,
  );
  const [notice] = first.details.notices;
  assert.match(
    notice ?? "",
    /^Extraction ran in the tool's thread: workers are unavailable \(.+\); /,
  );
  const second = await call(cwd, { url, refresh: true }, { workers: { extract: entry } });
  assert.deepEqual(second.details.notices, first.details.notices);
});

// specs/web-fetch.md#extraction-worker
test("5.10 a worker that exits before ready gives its exit code as the reason", async (t) => {
  const entry = await failingEntry(t, "process.exit(3);");
  const result = await extractInWorker(
    {
      kind: "plain",
      body: Buffer.from("plain words", "utf8"),
      contentType: "text/plain; charset=utf-8",
      finalUrl: "https://example.test/",
    },
    { timeoutMs: 20_000, entry: entry.url },
  );
  assert.deepEqual(result, {
    outcome: "done",
    extracted: extract("plain", "plain words", "https://example.test/"),
    unavailable: "the worker exited with code 3 before it was ready",
  });
});

// specs/web-fetch.md#extraction-worker, specs/web-fetch.md#pdf, specs/web-fetch.md#test-seam
test("5.9 a PDF entry whose module is not found extracts in the tool's thread, not tried again", async (t) => {
  const entry = await failingEntry(t, MISSING_MODULE);
  const doc = buildPdf([textRun({ text: "The quick brown fox", x: 72, y: 720 })]);
  const { cwd, url } = await serve(t, doc, "application/pdf");
  const first = await call(cwd, { url }, { workers: { pdf: entry.url } });
  assert.equal(
    await readFile(first.details.absolutePath, "utf8"),
    "## Page 1\n\nThe quick brown fox\n\n",
  );
  assert.ok(
    (await readFile(join(first.details.absolutePath, "..", "file.pdf"))).equals(doc),
    "the stored file is the body, unchanged by the extraction",
  );
  const [notice, ...rest] = first.details.notices;
  assert.match(
    notice ?? "",
    /^PDF text extraction ran in the tool's thread: workers are unavailable \(Cannot find module .*no-such-module\.mjs/,
  );
  assert.deepEqual(rest, []);
  assert.equal(await entry.starts(), 1);

  const second = await call(cwd, { url, refresh: true }, { workers: { pdf: entry.url } });
  assert.deepEqual(second.details.notices, first.details.notices);
  assert.equal(await entry.starts(), 1, "a second call starts no worker from the entry");
});

// specs/web-fetch.md#extraction-worker, specs/web-fetch.md#pdf
test("5.9 a PDF entry that posts another message before ready is unavailable", async (t) => {
  const entry = await failingEntry(
    t,
    'import { parentPort } from "node:worker_threads";\nparentPort.postMessage({ type: "error", message: "too early" });\nsetInterval(() => {}, 1000);',
  );
  const doc = buildPdf([textRun({ text: "The quick brown fox", x: 72, y: 720 })]);
  const result = await extractPdf(doc, { timeoutMs: 20_000, entry: entry.url });
  assert.deepEqual(result, {
    pages: [{ page: 1, text: "The quick brown fox" }],
    total: 1,
    outcome: "complete",
    unavailable: "the worker sent a message before it was ready",
  });
});

// specs/web-fetch.md#extraction-worker, specs/web-fetch.md#pdf, specs/web-fetch.md#test-seam
test("5.9 a PDF entry whose construction throws extracts in the tool's thread", async (t) => {
  const entry = "no-such-folder/pdf-entry.mjs";
  const doc = buildPdf([
    textRun({ text: "Alpha page.", x: 72, y: 720 }),
    textRun({ text: "Beta page.", x: 72, y: 720 }),
  ]);
  const { cwd, url } = await serve(t, doc, "application/pdf");
  const first = await call(cwd, { url }, { workers: { pdf: entry } });
  assert.equal(
    await readFile(first.details.absolutePath, "utf8"),
    "## Page 1\n\nAlpha page.\n\n## Page 2\n\nBeta page.\n\n",
  );
  const [notice] = first.details.notices;
  assert.match(
    notice ?? "",
    /^PDF text extraction ran in the tool's thread: workers are unavailable \(.+\); /,
  );
  const second = await call(cwd, { url, refresh: true }, { workers: { pdf: entry } });
  assert.deepEqual(second.details.notices, first.details.notices);
});

// specs/web-fetch.md#extraction-worker, specs/web-fetch.md#pdf, specs/web-fetch.md#test-seam
test("5.9 a PDF entry that throws an Error before ready extracts in the tool's thread, then is tried again", async (t) => {
  const entry = await failingEntry(t, 'throw new Error("pdf entry refused");');
  const doc = buildPdf([textRun({ text: "The quick brown fox", x: 72, y: 720 })]);
  const { cwd, url } = await serve(t, doc, "application/pdf");
  const notice =
    "PDF text extraction ran in the tool's thread: workers are unavailable (pdf entry refused); a long PDF can delay the session.";
  const first = await call(cwd, { url }, { workers: { pdf: entry.url } });
  assert.equal(
    await readFile(first.details.absolutePath, "utf8"),
    "## Page 1\n\nThe quick brown fox\n\n",
  );
  assert.deepEqual(first.details.notices, [notice]);
  const second = await call(cwd, { url, refresh: true }, { workers: { pdf: entry.url } });
  assert.deepEqual(second.details.notices, [notice]);
  assert.equal(await entry.starts(), 2, "a second call starts a worker from the entry again");
});
