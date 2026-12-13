/**
 * Workers that cannot start (specs/web-fetch.md#extraction-worker): the work runs in the tool's
 * thread with its notice, and the entry is not tried again for the rest of the process.
 */

import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import { extract } from "../lib/extract.ts";
import { extractInWorker } from "../lib/extract-worker.ts";
import { buildPdf, textRun } from "./helpers/pdf.ts";
import { call, startServer, tempDir } from "./helpers.ts";

const PAGE = "# Title\n\nSome text with <span hidden>hidden</span> words.\n";

const extractNotice = (reason: string): string =>
  `Extraction ran in the tool's thread: workers are unavailable (${reason}); a slow page can delay the session.`;
const pdfNotice = (reason: string): string =>
  `PDF text extraction ran in the tool's thread: workers are unavailable (${reason}); a long PDF can delay the session.`;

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

/** A loopback server serving `body` as `type` at `/doc`, and a temporary cwd. */
async function serve(t: TestContext, body: string | Buffer, type: string) {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  server.route("/doc", (_req, res) => {
    res.writeHead(200, { "content-type": type });
    res.end(body);
  });
  return { cwd, url: `${server.origin}/doc` };
}

// specs/web-fetch.md#extraction-worker, specs/web-fetch.md#test-seam
test("5.10 an extraction entry that throws before ready runs in the tool's thread, not tried again", async (t) => {
  const entry = await failingEntry(t, 'throw new Error("entry refused");');
  const { cwd, url } = await serve(t, PAGE, "text/markdown; charset=utf-8");
  const first = await call(cwd, { url }, { workers: { extract: entry.url } });
  assert.equal(first.details.status, "fetched");
  assert.equal(
    await readFile(first.details.absolutePath, "utf8"),
    extract("markdown", PAGE, url).markdown,
  );
  assert.deepEqual(first.details.notices, [extractNotice("entry refused")]);
  assert.equal(await entry.starts(), 1);

  const second = await call(cwd, { url, refresh: true }, { workers: { extract: entry.url } });
  assert.deepEqual(second.details.notices, [extractNotice("entry refused")]);
  assert.equal(await entry.starts(), 1, "a second call starts no worker from the entry");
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
test("5.9 a PDF entry that throws before ready extracts in the tool's thread, not tried again", async (t) => {
  const entry = await failingEntry(t, 'throw new Error("pdf entry refused");');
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
  assert.deepEqual(first.details.notices, [pdfNotice("pdf entry refused")]);
  assert.equal(await entry.starts(), 1);

  const second = await call(cwd, { url, refresh: true }, { workers: { pdf: entry.url } });
  assert.deepEqual(second.details.notices, [pdfNotice("pdf entry refused")]);
  assert.equal(await entry.starts(), 1, "a second call starts no worker from the entry");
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
