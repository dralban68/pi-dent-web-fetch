/** Extraction in a worker thread (specs/web-fetch.md#extraction-worker). */

import assert from "node:assert/strict";
import { test } from "node:test";

import { extract } from "../lib/extract.ts";
import { extractInWorker } from "../lib/extract-worker.ts";

const URL_PAGE = "https://example.test/article";
const LONG = "Lorem ipsum dolor sit amet, consectetur adipiscing elit. ".repeat(8);

const article = `<!doctype html><html><head><title>Worker page</title></head><body>
<article><h1>Heading</h1><p>${LONG}</p><p>${LONG}</p><p>${LONG}</p>
<p>Visible <a href="/a">link</a> and <b>bold</b> text.</p></article>
<script>secret()</script><!-- hidden comment --></body></html>`;

// About 24 KB: 2,000 nested divs. In-thread, this page takes over 20 s and then overflows the stack.
const nested = `<!doctype html><html><body>${"<div>".repeat(2000)}deep${"</div>".repeat(2000)}</body></html>`;

const MARGIN_MS = 1000;

// specs/web-fetch.md#extraction-worker
test("5.10 a normal HTML page extracted in the worker equals the in-thread result", async () => {
  const result = await extractInWorker("html", article, URL_PAGE, { timeoutMs: 20_000 });
  assert.deepEqual(result, { outcome: "done", extracted: extract("html", article, URL_PAGE) });
});

// specs/web-fetch.md#extraction-worker
test("5.10 a Markdown body with embedded HTML extracted in the worker equals the in-thread result", async () => {
  const body = `# Title\n\nSome text with <span hidden>hidden</span> and \`<div hidden>\`.\n\n<div>Block</div>\n`;
  const result = await extractInWorker("markdown", body, URL_PAGE, { timeoutMs: 20_000 });
  assert.deepEqual(result, { outcome: "done", extracted: extract("markdown", body, URL_PAGE) });
});

// specs/web-fetch.md#extraction-worker
test("5.10 a pathological page is stopped at its bound and the call settles within bound plus margin", async () => {
  const bound = 500;
  const started = performance.now();
  const result = await extractInWorker("html", nested, URL_PAGE, { timeoutMs: bound });
  const elapsed = performance.now() - started;
  assert.deepEqual(result, { outcome: "timeout" });
  assert.ok(elapsed < bound + MARGIN_MS, `settled after ${elapsed} ms`);
});

// specs/web-fetch.md#extraction-worker
test("5.10 an abort stops the worker and settles promptly", async () => {
  const controller = new AbortController();
  const abortAt = 200;
  const timer = setTimeout(() => controller.abort(), abortAt);
  const started = performance.now();
  try {
    const result = await extractInWorker("html", nested, URL_PAGE, {
      signal: controller.signal,
      timeoutMs: 30_000,
    });
    const elapsed = performance.now() - started;
    assert.deepEqual(result, { outcome: "aborted" });
    assert.ok(elapsed < abortAt + MARGIN_MS, `settled after ${elapsed} ms`);
  } finally {
    clearTimeout(timer);
  }
});

// specs/web-fetch.md#extraction-worker
test("5.10 an already aborted signal settles as aborted without a worker", async () => {
  const result = await extractInWorker("html", article, URL_PAGE, {
    signal: AbortSignal.abort(),
    timeoutMs: 20_000,
  });
  assert.deepEqual(result, { outcome: "aborted" });
});

// specs/web-fetch.md#extraction-worker
test("5.10 the event loop stays free while an extraction runs", async () => {
  let ticks = 0;
  const interval = setInterval(() => {
    ticks += 1;
  }, 50);
  try {
    const result = await extractInWorker("html", nested, URL_PAGE, { timeoutMs: 600 });
    assert.deepEqual(result, { outcome: "timeout" });
    assert.ok(ticks >= 3, `the timer fired ${ticks} times during the extraction`);
  } finally {
    clearInterval(interval);
  }
});

// specs/web-fetch.md#extraction-worker
test("5.10 an extraction that throws in the worker rejects with its reason", async () => {
  // A non-string body makes the in-thread extraction throw; the worker must report that error.
  const body = 42 as unknown as string;
  const inThread = (() => {
    try {
      extract("markdown", body, URL_PAGE);
      return undefined;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  })();
  assert.notEqual(inThread, undefined, "the in-thread extraction must throw for this input");
  await assert.rejects(extractInWorker("markdown", body, URL_PAGE, { timeoutMs: 20_000 }), {
    message: inThread,
  });
});
