/**
 * The extraction fallback (specs/web-fetch.md#extraction-worker, specs/web-fetch.md#tests): a worker
 * stopped at its bound serves the fallback when the call read no entry, fails the call when it read
 * one, and its notice, `Extraction:` line and `plainText` field follow.
 */

import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { WebFetchError } from "../lib/errors.ts";
import { extract } from "../lib/extract.ts";
import { fallbackInWorker } from "../lib/extract-worker.ts";
import { fallbackText } from "../lib/fallback.ts";
import { extractStage } from "../lib/tool.ts";
import { call, resultText, startServer, tempDir, text, type TestServer } from "./helpers.ts";

/** About 24 KB: 2,000 nested divs, whose extraction takes over 10 s, far past the bound below. */
function deepPage(): string {
  return [
    "<!doctype html><html><head><title>Deep page</title></head><body>",
    "<div>".repeat(2000),
    "deep visible words",
    "</div>".repeat(2000),
    "<script>secret()</script>",
    "<!-- hidden comment -->",
    "</body></html>",
  ].join("");
}

/** An HTML body of just under the 10 MiB cap: `<style></style>` pairs and an unclosed comment. */
function hugePage(): string {
  const pairs = Math.floor((10_485_760 - 4) / "<style></style>".length);
  return `${"<style></style>".repeat(pairs)}<!--`;
}

/** The extraction outlasts this bound, and the fallback fits in `reserve` before the deadline. */
const AT_EXTRACT = { deadline: 1000, reserve: 100, idle: 10_000 } as const;
/** A smaller deadline for the tests whose extraction is stalled rather than deep. */
const AT_STALL = { deadline: 600, reserve: 100, idle: 10_000 } as const;
/** A `reserve` far smaller than the fallback's work: it cannot be done at the deadline. */
const AT_FALLBACK = { deadline: 500, reserve: 10, idle: 10_000 } as const;

const MARGIN_MS = 1000;
const EXTRACTION_LINE = "Extraction: fallback (the full extraction timed out; refresh to retry)";

interface Page {
  readonly server: TestServer;
  readonly cwd: string;
  readonly url: string;
  readonly resolve: (host: string) => Promise<string[]>;
}

/** A loopback page of `body`, at the host name the fake resolver answers. */
async function setup(t: TestContext, body: string, type = "text/html"): Promise<Page> {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  server.route("/page", text(body, type));
  const port = new URL(server.origin).port;
  const url = `http://pages.test:${port}/page`;
  const resolve = async () => ["127.0.0.1"];
  return { server, cwd, url, resolve };
}

/** The entry beside a result's `content.md`, read as `meta.json` holds it. */
async function metaOf(cwd: string, path: string): Promise<Record<string, unknown>> {
  const parsed: unknown = JSON.parse(await readFile(join(cwd, path, "..", "meta.json"), "utf8"));
  assert.ok(typeof parsed === "object" && parsed !== null);
  return parsed as Record<string, unknown>;
}

/** Every file of an entry directory, by name and content. */
async function snapshot(dir: string): Promise<Record<string, string>> {
  const names = (await readdir(dir)).toSorted();
  return Object.fromEntries(
    await Promise.all(
      names.map(async (name) => [name, await readFile(join(dir, name), "utf8")] as const),
    ),
  );
}

type Outcome =
  | { readonly ms: number; readonly error: Error; readonly result?: undefined }
  | {
      readonly ms: number;
      readonly result: Awaited<ReturnType<typeof call>>;
      readonly error?: undefined;
    };

async function settle(work: Promise<Awaited<ReturnType<typeof call>>>): Promise<Outcome> {
  const start = performance.now();
  try {
    const result = await work;
    return { ms: performance.now() - start, result };
  } catch (error) {
    assert.ok(error instanceof Error);
    return { ms: performance.now() - start, error };
  }
}

// specs/web-fetch.md#extraction-worker, specs/web-fetch.md#result-text, specs/web-fetch.md#entry-layout
test("5.10 a page whose extraction outlasts the bound is served as its fallback by the deadline", async (t) => {
  const { cwd, url, resolve } = await setup(t, deepPage());
  const started = performance.now();
  const result = await call(cwd, { url }, { resolve, limits: AT_EXTRACT });
  const elapsed = performance.now() - started;
  assert.ok(elapsed <= AT_EXTRACT.deadline + MARGIN_MS, `settled after ${elapsed} ms`);

  const { details } = result;
  assert.equal(details.status, "fetched");
  assert.equal(details.plainText, true);
  assert.equal(details.title, null);
  const content = await readFile(details.absolutePath, "utf8");
  assert.equal(content, "deep visible words\n");
  assert.match(
    details.notices.at(-1) ?? "",
    /^Extraction timed out after \d+\.\d s; served plain text without structure\. Text the page hides can be included\.$/,
  );
  assert.ok(
    resultText(result).split("\n").includes(EXTRACTION_LINE),
    "the result names the fallback",
  );
  const meta = await metaOf(cwd, details.path);
  assert.equal(meta.plainText, true);
  assert.equal(meta.title, null);
  assert.equal(meta.extractedSha256, meta.contentSha256);
});

// specs/web-fetch.md#extraction-worker, specs/web-fetch.md#result-text: the fallback is the entry.
test("5.10 a cached call for an entry whose extraction fell back shows the Extraction line", async (t) => {
  const { cwd, url, resolve } = await setup(t, deepPage());
  const first = await call(cwd, { url }, { resolve, limits: AT_STALL, stall: "extract" });
  assert.equal(first.details.plainText, true);
  const content = await readFile(first.details.absolutePath, "utf8");

  const again = await call(cwd, { url }, { resolve });
  assert.equal(again.details.status, "cached");
  assert.equal(again.details.plainText, true);
  assert.ok(resultText(again).split("\n").includes(EXTRACTION_LINE));
  assert.equal(await readFile(again.details.absolutePath, "utf8"), content);
});

// specs/web-fetch.md#extraction-worker: every step of the HTML fallback, through its worker.
test("5.10 the fallback of a fixed HTML body removes a style and a script with their text", async (t) => {
  const body = `<!doctype html><html><body><style>a<script>b</style>c</script>d</body></html>`;
  const { cwd, url, resolve } = await setup(t, body);
  const result = await call(cwd, { url }, { resolve, limits: AT_STALL, stall: "extract" });
  assert.equal(await readFile(result.details.absolutePath, "utf8"), "cd\n");
  assert.equal(result.details.plainText, true);
});

// specs/web-fetch.md#extraction-worker: the fallback of a Markdown body keeps its text and code spans.
test("5.10 a Markdown body's fallback keeps if (a<b) and a code span holding <div hidden>", async (t) => {
  const body = "# Title\n\nKeep `if (a<b)` and `<div hidden>` as they are.\n";
  const { cwd, url, resolve } = await setup(t, body, "text/markdown");
  const result = await call(cwd, { url }, { resolve, limits: AT_STALL, stall: "extract" });
  const content = await readFile(result.details.absolutePath, "utf8");
  assert.equal(content, fallbackText("markdown", body));
  assert.ok(content.includes("if (a<b)"), content);
  assert.ok(content.includes("`<div hidden>`"), content);
  assert.match(
    result.details.notices.at(-1) ?? "",
    /^Extraction timed out after \d+\.\d s; served the body with its embedded HTML unsanitized\. /,
  );
});

// specs/web-fetch.md#extraction-worker: a 10 MiB body's fallback is done within 2 s, in its worker.
test("5.10 the fallback of a 10 MiB body is done within 2 s", async () => {
  const body = hugePage();
  assert.ok(body.length <= 10_485_760, `the body is ${body.length} characters`);
  const started = performance.now();
  const result = await fallbackInWorker(
    { kind: "html", body: Buffer.from(body, "utf8"), contentType: "text/html; charset=utf-8" },
    { timeoutMs: 30_000 },
  );
  const elapsed = performance.now() - started;
  assert.deepEqual(result, { outcome: "done", text: "", notices: [] });
  assert.ok(elapsed < 2000, `the fallback took ${elapsed.toFixed(0)} ms, over the 2 s bound`);
});

// specs/web-fetch.md#extraction-worker, specs/web-fetch.md#stale-copy: the fallback never replaces an entry.
test("5.10 a refetch whose extraction outlasts the bound is served stale, its files unchanged", async (t) => {
  const { server, cwd, url, resolve } = await setup(t, "# Page\n\nSome text.\n", "text/markdown");
  const first = await call(cwd, { url }, { resolve });
  const dir = join(cwd, first.details.path, "..");
  const before = await snapshot(dir);

  server.route("/page", text(deepPage(), "text/html"));
  const outcome = await settle(call(cwd, { url, refresh: true }, { resolve, limits: AT_EXTRACT }));
  // specs/web-fetch.md#extraction-worker: a stopped worker with an entry is the timeout naming
  // `extract`, which serves the stale copy (specs/web-fetch.md#stale-copy).
  assert.ok(outcome.result !== undefined, outcome.error?.message ?? "no result");
  assert.ok(outcome.ms <= AT_EXTRACT.deadline + MARGIN_MS, `settled after ${outcome.ms} ms`);
  const { details } = outcome.result;
  assert.equal(details.status, "stale");
  assert.equal(details.fetchedAt, first.details.fetchedAt);
  assert.match(
    details.notices.at(-1) ?? "",
    /^Refetch failed \(WebFetch: timed out in extract after \d+\.\d s: /,
  );
  assert.deepEqual(await snapshot(dir), before);
});

// specs/web-fetch.md#extraction-worker: a fallback not done at the deadline is stopped, and the call fails.
test("5.10 a fallback not done at the deadline fails with the timeout error naming extract", async (t) => {
  const { cwd, url, resolve } = await setup(t, hugePage());
  const outcome = await settle(call(cwd, { url }, { resolve, limits: AT_FALLBACK }));
  assert.ok(outcome.error !== undefined, "the call must fail");
  assert.match(outcome.error.message, /^WebFetch: timed out in extract after \d+\.\d s: http/);
  assert.ok(outcome.ms <= AT_FALLBACK.deadline + MARGIN_MS, `settled after ${outcome.ms} ms`);
});

// specs/web-fetch.md#extraction-worker, specs/web-fetch.md#timeout-and-cap: the abort ends the extraction at once.
test("5.10 the abort signal ends an extraction within 1000 ms, with no stale copy", async (t) => {
  const { cwd, url, resolve } = await setup(t, deepPage());
  const controller = new AbortController();
  let abortedAt = 0;
  const onUpdate = (update: { details: { stage: string } }) => {
    if (update.details.stage !== "extract") return;
    abortedAt = performance.now();
    controller.abort();
  };
  const started = performance.now();
  const outcome = await settle(
    call(
      cwd,
      { url },
      { resolve, limits: { deadline: 10_000 }, signal: controller.signal, onUpdate },
    ),
  );
  assert.ok(outcome.error !== undefined, "the call must fail");
  assert.equal(outcome.error.message, "WebFetch: cancelled");
  assert.ok(abortedAt > 0, "the extract stage started");
  const sinceAbort = started + outcome.ms - abortedAt;
  assert.ok(sinceAbort <= MARGIN_MS, `settled ${sinceAbort} ms after the abort`);
});

// specs/web-fetch.md#extraction-worker: the thread of `execute` stays free while an extraction runs.
test("5.10 a timer fires on time while an extraction runs", async (t) => {
  const { cwd, url, resolve } = await setup(t, deepPage());
  let ticks = 0;
  const interval = setInterval(() => {
    ticks += 1;
  }, 50);
  try {
    const result = await call(cwd, { url }, { resolve, limits: AT_STALL, stall: "extract" });
    assert.equal(result.details.plainText, true);
  } finally {
    clearInterval(interval);
  }
  assert.ok(ticks >= 3, `the timer fired ${ticks} times during the extraction`);
});

// specs/web-fetch.md#extraction-worker: a worker extracts a Markdown body with HTML as before.
test("5.10 a Markdown body with embedded HTML extracted in the worker keeps its former text", async (t) => {
  const body = `# Title\n\nText with <span hidden>hidden</span> and \`<div hidden>\`.\n\n<div>Block</div>\n`;
  const { cwd, url, resolve } = await setup(t, body, "text/markdown");
  const result = await call(cwd, { url }, { resolve });
  const content = await readFile(result.details.absolutePath, "utf8");
  assert.equal(content, extract("markdown", body, url).markdown);
  assert.equal(result.details.plainText, false);
  assert.ok(!resultText(result).includes("Extraction:"), "no fallback line for an extraction");
});

// specs/web-fetch.md#extraction-worker: a worker that fails fails the call with its tool error.
test("5.10 a failing extraction worker fails the call naming the URL and the reason", async () => {
  const url = "https://example.test/broken";
  const error: unknown = await extractStage(
    {
      kind: "html",
      // A body that is not bytes makes the worker's decoding throw; the host reports that reason.
      body: 42 as unknown as Buffer,
      contentType: "text/html",
      finalUrl: url,
      hasEntry: false,
      stall: false,
    },
    new AbortController().signal,
    20_000,
  ).then(
    () => {
      throw new Error("the stage must reject");
    },
    (reason: unknown) => reason,
  );
  assert.ok(error instanceof WebFetchError, "the failure is the tool's error");
  assert.match(error.message, new RegExp(`^WebFetch: extracting ${url} failed: .+`));
  assert.equal(error.kind, "fetch");
});
