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
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import { extract } from "../lib/extract.ts";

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

// specs/web-fetch.md#extraction-worker
test("5.10 the extraction worker entry starts and extracts when installed under node_modules", async (t) => {
  // specs/web-fetch.md#extraction-worker, specs/web-fetch.md#package: the worker loads its entry
  // from the installed package, where Node refuses to strip types under node_modules.
  const stage = stageInstall(t);
  const installed = join(stage, "node_modules", "pi-dent-web-fetch");
  cpSync(join(stage, "lib"), join(installed, "lib"), { recursive: true });
  cpSync(join(stage, "package.json"), join(installed, "package.json"));
  // The entry extract-worker.ts starts, with the options it passes: none.
  const worker = new Worker(pathToFileURL(join(installed, "lib", "extract-worker.mjs")));
  const page = `<!doctype html><html><head><title>Hi</title></head><body><article><h1>Hi</h1><p>${"Some body text. ".repeat(20)}</p></article></body></html>`;
  t.after(() => void worker.terminate());
  const reply = new Promise<unknown>((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => reject(new Error(`the worker exited with code ${code}`)));
  });
  // HTML, so the extraction's lazily imported modules (linkedom, Readability) load from the install.
  worker.postMessage({
    type: "extract",
    kind: "html",
    body: Buffer.from(page, "utf8"),
    contentType: "text/html; charset=utf-8",
    finalUrl: "https://example.test/",
  });
  assert.deepEqual(await reply, {
    type: "done",
    extracted: extract("html", page, "https://example.test/"),
  });
});
