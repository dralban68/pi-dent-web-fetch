/**
 * Workers start without the host's Node flags (specs/web-fetch.md#extraction-worker): a host
 * launched with `--input-type=module`, which its workers would otherwise inherit, still extracts
 * HTML, fallback text and a PDF in worker threads.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";

import { extract } from "../lib/extract.ts";
import type { WorkerExtraction, WorkerFallback } from "../lib/extract-worker.ts";
import type { PdfExtraction } from "../lib/pdf.ts";

const URL_PAGE = "https://example.test/article";
const PDF_TEXT = "The quick brown fox";
const ARTICLE = `<!doctype html><html><head><title>Worker page</title></head><body>
<article><h1>Heading</h1><p>${"Readable words that fill the article body. ".repeat(8)}</p>
<p>Visible <a href="/a">link</a> and <b>bold</b> text.</p></article>
<script>secret()</script><!-- hidden comment --></body></html>`;

/** A host's report: the flags it saw, and what each extraction returned. */
interface Report {
  readonly execArgv: readonly string[];
  readonly html: WorkerExtraction;
  readonly fallback: WorkerFallback;
  readonly pdf: PdfExtraction & { readonly unavailable?: string };
}

function href(name: string): string {
  return new URL(name, import.meta.url).href;
}

/** The host module, read from stdin: the production functions extract the page and a one-page PDF. */
const SCRIPT = `
import { extractInWorker, fallbackInWorker } from ${JSON.stringify(href("../lib/extract-worker.ts"))};
import { extractPdf } from ${JSON.stringify(href("../lib/pdf.ts"))};
import { buildPdf, textRun } from ${JSON.stringify(href("./helpers/pdf.ts"))};

const doc = buildPdf([textRun({ text: ${JSON.stringify(PDF_TEXT)}, x: 72, y: 720 })]);
const html = await extractInWorker(
  {
    kind: "html",
    body: Buffer.from(${JSON.stringify(ARTICLE)}, "utf8"),
    contentType: "text/html; charset=utf-8",
    finalUrl: ${JSON.stringify(URL_PAGE)},
  },
  { timeoutMs: 20_000 },
);
const fallback = await fallbackInWorker(
  { kind: 'html', body: Buffer.from('<p>Visible</p>'), contentType: 'text/html' },
  { timeoutMs: 20_000 },
);
const pdf = await extractPdf(doc, { timeoutMs: 20_000 });
process.stdout.write(JSON.stringify({ execArgv: process.execArgv, html, fallback, pdf }));
`;

// Detect forwarding other flags even if the launcher filters out --input-type alone.
const preload = `import { isMainThread } from 'node:worker_threads';
if (!isMainThread) throw new Error('Worker inherited the host preload');`;
const flags = [
  "--input-type=module",
  `--import=data:text/javascript,${encodeURIComponent(preload)}`,
];

/** Runs `script` as the host module of a process launched with `--input-type=module`. */
function runHost(script: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, flags, {
      cwd: new URL("..", import.meta.url),
      stdio: ["pipe", "pipe", "pipe"],
      // The host kills its workers; one it leaves running is stopped with the test.
      signal: AbortSignal.timeout(25_000),
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(script);
  });
}

// specs/web-fetch.md#extraction-worker
test("5.10 a host launched with --input-type=module extracts HTML, fallback text and a PDF in worker threads", async () => {
  const { code, stdout, stderr } = await runHost(SCRIPT);
  assert.equal(code, 0, `the host exited with ${code}: ${stderr}`);
  const report = JSON.parse(stdout) as Report;
  assert.deepEqual(report.execArgv, flags);

  assert.ok(report.html.outcome === "done", `the HTML extraction ended ${report.html.outcome}`);
  assert.equal(
    report.html.unavailable,
    undefined,
    `the HTML extraction ran in the tool's thread: ${String(report.html.unavailable)}`,
  );
  assert.deepEqual(report.html.extracted, extract("html", ARTICLE, URL_PAGE));
  assert.equal(report.html.extracted.title, "Worker page");

  assert.deepEqual(report.fallback, { outcome: "done", text: "Visible\n", notices: [] });
  assert.equal(
    report.pdf.unavailable,
    undefined,
    `the PDF extraction ran in the tool's thread: ${String(report.pdf.unavailable)}`,
  );
  assert.deepEqual(report.pdf, {
    pages: [{ page: 1, text: PDF_TEXT }],
    total: 1,
    outcome: "complete",
  });
});
