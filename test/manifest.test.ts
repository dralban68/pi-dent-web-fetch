/** specs/web-fetch.md#package: every runtime import survives an install with `dependencies` only. */

import assert from "node:assert/strict";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker, type WorkerOptions } from "node:worker_threads";

import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import { extract } from "../lib/extract.ts";
import { pageText, type RawItem, type RawRun } from "../lib/pdf.ts";
import { buildPdf, textRun } from "./helpers/pdf.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  dependencies: Record<string, string>;
  peerDependencies: Record<string, string>;
};

const runtimeFiles = (): string[] => [
  join(root, "index.ts"),
  ...readdirSync(join(root, "lib"), { recursive: true })
    .map(String)
    .filter((path) => /\.(ts|mjs)$/.test(path))
    .map((path) => join(root, "lib", path)),
];

test("2.2 every bare specifier of index.ts and lib/ names a dependency or peer package", () => {
  // A bare specifier missing from the manifest resolves in a development checkout through the
  // devDependencies (specs/web-fetch.md#package); the staged load below cannot see one the
  // host's own closure also reaches, so the scan checks the manifest directly.
  const specifiers = [
    /\bfrom\s*["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\bimport\.meta\.resolve\s*\(\s*["']([^"']+)["']\s*\)/g,
  ].flatMap((pattern) =>
    runtimeFiles().flatMap((path) =>
      [...readFileSync(path, "utf8").matchAll(pattern)]
        .map((m) => m[1])
        .filter((specifier): specifier is string => specifier !== undefined),
    ),
  );
  const bare = specifiers.filter((specifier) => !/^(node:|\.|\/|#)/.test(specifier));
  assert.ok(bare.length > 0, "the scan found no bare specifier; its patterns match nothing");
  const unlisted = bare.filter((specifier) => {
    const [first = "", second = ""] = specifier.split("/");
    const name = first.startsWith("@") ? `${first}/${second}` : first;
    return !(name in manifest.dependencies) && !(name in manifest.peerDependencies);
  });
  assert.deepEqual(
    [...new Set(unlisted)],
    [],
    "bare specifiers outside dependencies and peerDependencies",
  );
});

/**
 * Stages `package.json`, `index.ts` and `lib/` in a temporary folder whose `node_modules` holds
 * symlinks to the packages of `dependencies` only, as a clean install would.
 */
function stageInstall(t: TestContext): string {
  // The host installs the package with its devDependencies omitted and supplies the peer
  // packages itself (specs/web-fetch.md#package), so a development checkout, where the
  // devDependencies are present, hides every import that only resolves with them.
  const stage = mkdtempSync(join(tmpdir(), "pi-dent-web-fetch-load-"));
  t.after(() => rmSync(stage, { recursive: true, force: true }));
  cpSync(join(root, "package.json"), join(stage, "package.json"));
  cpSync(join(root, "index.ts"), join(stage, "index.ts"));
  cpSync(join(root, "lib"), join(stage, "lib"), { recursive: true });
  const stageModules = join(stage, "node_modules");
  mkdirSync(stageModules);
  for (const name of Object.keys(manifest.dependencies)) {
    const target = join(stageModules, name);
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(join(root, "node_modules", name), target, "dir");
  }
  return stage;
}

test("2.2 the entry module loads with only the packages of `dependencies` installed", async (t) => {
  const stage = stageInstall(t);
  const result = await discoverAndLoadExtensions([join(stage, "index.ts")], stage);
  assert.deepEqual(result.errors, []);
  // The host's own user extensions load too; only the staged entry is counted.
  assert.equal(result.extensions.filter((e) => e.path.startsWith(stage)).length, 1);
});

/** A copy of the staged package installed under its own `node_modules`, beside its dependencies. */
function installedCopy(t: TestContext): string {
  const stage = stageInstall(t);
  const installed = join(stage, "node_modules", "pi-dent-web-fetch");
  cpSync(join(stage, "lib"), join(installed, "lib"), { recursive: true });
  cpSync(join(stage, "package.json"), join(installed, "package.json"));
  return installed;
}

/**
 * Starts a worker from `entry` with `options`, as the tool does; `read` gives its messages in
 * order, and rejects once the worker failed with none left.
 */
function startEntry(t: TestContext, entry: string, options: WorkerOptions = {}) {
  const worker = new Worker(pathToFileURL(entry), options);
  t.after(() => void worker.terminate());
  const messages: unknown[] = [];
  let failure: unknown;
  let wake = (): void => {};
  worker.on("message", (message: unknown) => {
    messages.push(message);
    wake();
  });
  worker.once("error", (error) => {
    failure = error;
    wake();
  });
  worker.once("exit", (code) => {
    failure ??= new Error(`the worker exited with code ${code}`);
    wake();
  });
  let index = 0;
  const read = async (): Promise<unknown> => {
    for (;;) {
      if (index < messages.length) return messages[index++];
      if (failure !== undefined) throw failure;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  };
  return { worker, read };
}

// specs/web-fetch.md#extraction-worker, specs/web-fetch.md#package
test("5.10 the extraction worker entry starts and extracts when installed under node_modules", async (t) => {
  // The worker loads its entry from the installed package, where Node refuses to strip types
  // under node_modules.
  const installed = installedCopy(t);
  // The extraction worker's options: it loads the HTML pipeline before `ready`.
  const { worker, read } = startEntry(t, join(installed, "lib", "extract-worker.mjs"), {
    workerData: { preload: "extract" },
  });
  const page = `<!doctype html><html><head><title>Hi</title></head><body><article><h1>Hi</h1><p>${"Some body text. ".repeat(20)}</p></article></body></html>`;
  // HTML, so the extraction's lazily imported modules (linkedom, Readability) load from the install.
  worker.postMessage({
    type: "extract",
    kind: "html",
    body: Buffer.from(page, "utf8"),
    contentType: "text/html; charset=utf-8",
    finalUrl: "https://example.test/",
  });
  assert.deepEqual(await read(), { type: "ready" });
  assert.deepEqual(await read(), {
    type: "done",
    extracted: extract("html", page, "https://example.test/"),
  });
});

// specs/web-fetch.md#extraction-worker, specs/web-fetch.md#pdf, specs/web-fetch.md#package
test("5.9 the PDF worker entry starts and extracts a PDF when installed under node_modules", async (t) => {
  const installed = installedCopy(t);
  const { worker, read } = startEntry(t, join(installed, "lib", "pdf-worker.mjs"));
  worker.postMessage({
    bytes: buildPdf([textRun({ text: "The quick brown fox", x: 72, y: 720 })]),
    pageLimit: 100,
  });
  assert.deepEqual(await read(), { type: "ready" });
  const page = (await read()) as Record<string, unknown>;
  assert.equal(page.type, "page");
  assert.equal(
    pageText(
      page.items as RawItem[],
      page.runs as RawRun[],
      page.view as [number, number, number, number],
    ),
    "The quick brown fox",
  );
  assert.deepEqual(await read(), { type: "done", total: 1 });
});

// specs/web-fetch.md#package, specs/web-fetch.md#reformat-task: the job module loads through jiti with
// no alias, beside the packages of `dependencies` only, and runs on its input and controller alone.
test("2.2 the job module loads in a worker through jiti with no alias when installed under node_modules", async (t) => {
  const installed = installedCopy(t);
  const entry = join(installed, "..", "..", "gone");
  const { read } = startEntry(t, join(root, "test", "helpers", "job-entry.mjs"), {
    workerData: {
      module: join(installed, "lib", "reformat-job.ts"),
      input: {
        jobId: "job-1",
        entry,
        canonicalUrl: "https://example.test/",
        model: "stub/fast",
        provider: "stub",
        id: "fast",
        maxTokens: 40,
        reasoning: null,
        budget: 60_000,
        sourceSha256: "0".repeat(64),
        pid: 4242,
        limits: { chunk: 1000, heartbeat: 30_000, stop: 700, lockRefresh: 1000, lockLease: 10_000 },
      },
    },
  });
  assert.deepEqual(await read(), {
    run: "function",
    outcome: {
      status: "cancelled",
      result: "Reformat of https://example.test/ stopped: the entry was replaced by a newer fetch.",
    },
  });
});

/** Replaces the package `name` of an installed copy's `node_modules` by one that throws when loaded. */
function breakPackage(installed: string, name: string): void {
  const target = join(installed, "..", name);
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  writeFileSync(
    join(target, "package.json"),
    JSON.stringify({ name, type: "module", exports: "./index.js", main: "./index.js" }),
  );
  writeFileSync(join(target, "index.js"), `throw new Error("${name} does not load here");\n`);
}

/** The first event of a worker: a message, an error, or its exit. */
function firstEvent(worker: Worker): Promise<{ readonly event: string; readonly value: unknown }> {
  return new Promise((resolve) => {
    worker.once("message", (value: unknown) => resolve({ event: "message", value }));
    worker.once("error", (value: unknown) => resolve({ event: "error", value }));
    worker.once("exit", (value: unknown) => resolve({ event: "exit", value }));
  });
}

// specs/web-fetch.md#extraction-worker, specs/web-fetch.md#package
test("5.9 a PDF worker whose PDF.js does not load emits an error before any message, under --unhandled-rejections=warn", async (t) => {
  const installed = installedCopy(t);
  breakPackage(installed, "unpdf");
  const worker = new Worker(pathToFileURL(join(installed, "lib", "pdf-worker.mjs")), {
    execArgv: ["--unhandled-rejections=warn"],
  });
  t.after(() => void worker.terminate());
  const first = firstEvent(worker);
  // A request already queued: an entry taking requests before PDF.js loaded would answer it.
  worker.postMessage({ bytes: buildPdf([""]), pageLimit: 100 });
  const { event, value } = await first;
  assert.equal(event, "error", `the first event is ${event}: ${JSON.stringify(value)}`);
  assert.match(String(value), /unpdf does not load here/);
});

// specs/web-fetch.md#extraction-worker, specs/web-fetch.md#package
test("5.10 an extraction worker whose HTML pipeline does not load emits an error before any message", async (t) => {
  const installed = installedCopy(t);
  breakPackage(installed, "linkedom");
  const entry = pathToFileURL(join(installed, "lib", "extract-worker.mjs"));
  const extraction = new Worker(entry, { workerData: { preload: "extract" } });
  t.after(() => void extraction.terminate());
  const { event, value } = await firstEvent(extraction);
  assert.equal(event, "error", `the first event is ${event}: ${JSON.stringify(value)}`);
  assert.match(String(value), /linkedom does not load here/);
  // A fallback worker needs no HTML pipeline and still starts.
  const fallback = new Worker(entry);
  t.after(() => void fallback.terminate());
  assert.deepEqual(await firstEvent(fallback), { event: "message", value: { type: "ready" } });
});
