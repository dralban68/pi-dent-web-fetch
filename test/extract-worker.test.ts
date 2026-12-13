/** Extraction in a worker thread (specs/web-fetch.md#extraction-worker). */

import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";

import { extract } from "../lib/extract.ts";
import {
  extractInWorker,
  fallbackInWorker,
  startWorker,
  type ExtractRequest,
  type FallbackRequest,
} from "../lib/extract-worker.ts";
import { fallbackText } from "../lib/fallback.ts";

const URL_PAGE = "https://example.test/article";
const LONG = "Lorem ipsum dolor sit amet, consectetur adipiscing elit. ".repeat(8);

const article = `<!doctype html><html><head><title>Worker page</title></head><body>
<article><h1>Heading</h1><p>${LONG}</p><p>${LONG}</p><p>${LONG}</p>
<p>Visible <a href="/a">link</a> and <b>bold</b> text.</p></article>
<script>secret()</script><!-- hidden comment --></body></html>`;

// About 24 KB: 2,000 nested divs. In-thread, this page takes over 20 s and then overflows the stack.
const nested = `<!doctype html><html><body>${"<div>".repeat(2000)}deep${"</div>".repeat(2000)}</body></html>`;

const MARGIN_MS = 1000;

const CONTENT_TYPE = {
  html: "text/html; charset=utf-8",
  markdown: "text/markdown; charset=utf-8",
  plain: "text/plain; charset=utf-8",
} as const;

function requestOf(kind: "html" | "markdown" | "plain", body: string): ExtractRequest {
  return {
    kind,
    body: Buffer.from(body, "utf8"),
    contentType: CONTENT_TYPE[kind],
    finalUrl: URL_PAGE,
  };
}

function fallbackOf(kind: "html" | "markdown" | "plain", body: string): FallbackRequest {
  return { kind, body: Buffer.from(body, "utf8"), contentType: CONTENT_TYPE[kind] };
}

// specs/web-fetch.md#extraction-worker
test("5.10 a normal HTML page extracted in the worker equals the in-thread result", async () => {
  const result = await extractInWorker(requestOf("html", article), { timeoutMs: 20_000 });
  assert.deepEqual(result, { outcome: "done", extracted: extract("html", article, URL_PAGE) });
});

// specs/web-fetch.md#extraction-worker
test("5.10 a Markdown body with embedded HTML extracted in the worker equals the in-thread result", async () => {
  const body = `# Title\n\nSome text with <span hidden>hidden</span> and \`<div hidden>\`.\n\n<div>Block</div>\n`;
  const result = await extractInWorker(requestOf("markdown", body), { timeoutMs: 20_000 });
  assert.deepEqual(result, { outcome: "done", extracted: extract("markdown", body, URL_PAGE) });
});

// specs/web-fetch.md#timeout-and-cap: a bound above the longest timer delay waits its full time.
test("5.10 a bound above the longest timer delay does not fire early and warns of nothing", async () => {
  const warnings: string[] = [];
  const onWarning = (warning: Error): void => {
    warnings.push(warning.name);
  };
  process.on("warning", onWarning);
  try {
    const result = await extractInWorker(requestOf("html", article), { timeoutMs: 3_000_000_000 });
    assert.deepEqual(result, { outcome: "done", extracted: extract("html", article, URL_PAGE) });
    await new Promise((settle) => setImmediate(settle));
  } finally {
    process.off("warning", onWarning);
  }
  assert.deepEqual(warnings, []);
});

// specs/web-fetch.md#extraction-worker
test("5.10 a pathological page is stopped at its bound and the call settles within bound plus margin", async () => {
  const bound = 500;
  const started = performance.now();
  const result = await extractInWorker(requestOf("html", nested), { timeoutMs: bound });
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
    const result = await extractInWorker(requestOf("html", nested), {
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
  const result = await extractInWorker(requestOf("html", article), {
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
    const result = await extractInWorker(requestOf("html", nested), { timeoutMs: 600 });
    assert.deepEqual(result, { outcome: "timeout" });
    assert.ok(ticks >= 3, `the timer fired ${ticks} times during the extraction`);
  } finally {
    clearInterval(interval);
  }
});

// specs/web-fetch.md#extraction-worker
test("5.10 a worker whose extraction throws rejects with its reason", async () => {
  // A body that is not bytes makes the worker's decoding throw; the host reports that reason.
  const broken: ExtractRequest = {
    kind: "html",
    body: 42 as unknown as Uint8Array,
    contentType: CONTENT_TYPE.html,
    finalUrl: URL_PAGE,
  };
  const error: unknown = await extractInWorker(broken, { timeoutMs: 20_000 }).then(
    () => {
      throw new Error("the worker must reject");
    },
    (reason: unknown) => reason,
  );
  assert.ok(error instanceof Error, "the worker's rejection is an Error");
  assert.match(error.message, /buffer/i, "the rejection carries the worker's own reason");
});

// specs/web-fetch.md#extraction-worker
test("5.10 the fallback of a stopped worker runs in its own worker and equals the in-thread one", async () => {
  const body = "<style>a<script>b</style>c</script>d";
  const result = await fallbackInWorker(fallbackOf("html", body), {
    timeoutMs: Number.POSITIVE_INFINITY,
  });
  assert.deepEqual(result, {
    outcome: "done",
    text: fallbackText("html", body),
    notices: [],
  });
  assert.equal(result.outcome === "done" ? result.text : "", "cd\n");
});

// specs/web-fetch.md#extraction-worker, specs/web-fetch.md#character-decoding
test("5.10 the worker reports an unknown charset and decodes the body as UTF-8", async () => {
  const request: ExtractRequest = {
    kind: "plain",
    body: Buffer.from("café", "utf8"),
    contentType: "text/plain; charset=not-a-charset",
    finalUrl: URL_PAGE,
  };
  const result = await extractInWorker(request, { timeoutMs: 20_000 });
  assert.deepEqual(result, {
    outcome: "done",
    extracted: {
      markdown: "café",
      title: null,
      notices: ["Unknown charset not-a-charset; decoded as UTF-8."],
    },
  });
});

// specs/web-fetch.md#extraction-worker
test("5.10 an already aborted signal settles the fallback as aborted without a worker", async () => {
  const result = await fallbackInWorker(fallbackOf("html", nested), {
    signal: AbortSignal.abort(),
    timeoutMs: Number.POSITIVE_INFINITY,
  });
  assert.deepEqual(result, { outcome: "aborted" });
});

// specs/web-fetch.md#extraction-worker: a worker the tool stops before it is ready is not unavailable.
test("5.10 a worker the tool stops before ready reports nothing and its entry starts again", async () => {
  const entry = new URL("../lib/extract-worker.mjs", import.meta.url);
  const reported: string[] = [];
  const handlers = {
    message: () => reported.push("message"),
    failed: (reason: string) => reported.push(`failed: ${reason}`),
    unavailable: (reason: string) => reported.push(`unavailable: ${reason}`),
  };
  const first = startWorker(entry, "extraction worker", handlers);
  assert.ok("worker" in first, "the first worker starts");
  first.stop();
  await once(first.worker, "exit");
  assert.deepEqual(reported, []);
  const second = startWorker(entry, "extraction worker", handlers);
  assert.ok("worker" in second, "a worker starts from the entry again");
  second.stop();
  await once(second.worker, "exit");
  assert.deepEqual(reported, []);
});
