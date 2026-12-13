/** specs/web-fetch.md#entry-layout and specs/web-fetch.md#writing: no two files with the same text. */

import assert from "node:assert/strict";
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import type { WebConfig } from "../lib/config.ts";
import { createReformatInstance } from "../lib/reformat-task.ts";
import { call, html, resultText, startServer, stubRegistry, tempDir, text } from "./helpers.ts";

const REFORMAT: WebConfig = { reformatModel: "stub/fast", diagnostics: [] };
const SOURCE = "Title\n\nsome text that\nwraps badly\n\n- one\n- two\n";
const VALID = "# Title\n\nsome text that wraps badly\n\n- one\n- two";

const files = async (cwd: string, path: string): Promise<string[]> =>
  (await readdir(join(cwd, path, ".."))).filter((name) => !name.startsWith(".")).toSorted();

test("4.2 a reformatted entry holds both files; a refetch that makes them equal removes extracted.md", async (t) => {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  server.route("/doc", text(SOURCE));
  const instance = createReformatInstance();
  const { registry } = stubRegistry(() => ({ text: VALID }));
  const reformatted = await call(
    cwd,
    { url: `${server.origin}/doc`, action: "reformat" },
    { config: REFORMAT, registry, instance },
  );
  await instance.idle();
  const { path } = reformatted.details;
  assert.deepEqual(await files(cwd, path), [
    "content.md",
    "extracted.md",
    "file.md",
    "meta.json",
    "reformat",
  ]);
  const shown = await call(cwd, { url: `${server.origin}/doc` }, { config: REFORMAT, registry });
  assert.equal(await readFile(join(cwd, shown.details.extractedPath), "utf8"), SOURCE);
  assert.ok(resultText(shown).includes(`Extracted: ${shown.details.extractedPath}\n`));
  // The same extraction keeps the reformat; a changed one drops it (specs/web-fetch.md#writing).
  server.route("/doc", text(VALID));
  const plain = await call(cwd, { url: `${server.origin}/doc`, refresh: true });
  assert.deepEqual(await files(cwd, path), ["content.md", "file.md", "meta.json"]);
  assert.equal(plain.details.extractedPath, plain.details.path);
});

test("4.3 an older entry with two equal files loses extracted.md when rewritten", async (t) => {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  server.route("/doc", text(SOURCE));
  const first = await call(cwd, { url: `${server.origin}/doc` });
  const dir = join(cwd, first.details.path, "..");
  await writeFile(join(dir, "extracted.md"), await readFile(join(dir, "content.md"), "utf8"));
  const meta = JSON.parse(await readFile(join(dir, "meta.json"), "utf8"));
  meta.fetchedAt = "2020-01-01T00:00:00.000Z";
  // An entry of an older version: it has no hash of content.md or of a stored file.
  delete meta.contentSha256;
  delete meta.fileSha256;
  await writeFile(join(dir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
  const again = await call(cwd, { url: `${server.origin}/doc` });
  assert.equal(again.details.status, "fetched");
  assert.deepEqual(await files(cwd, first.details.path), ["content.md", "file.md", "meta.json"]);
});

test("4.2 an entry whose extracted.md was deleted is served from the cache", async (t) => {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  server.route("/doc", text(SOURCE));
  const instance = createReformatInstance();
  const { registry } = stubRegistry(() => ({ text: VALID }));
  const first = await call(cwd, { url: `${server.origin}/doc` });
  await rm(join(cwd, first.details.path, "..", "extracted.md"), { force: true });
  const again = await call(cwd, { url: `${server.origin}/doc` });
  assert.equal(again.details.status, "cached");
  assert.equal(server.requests.length, 1);
  // The reformat reads the extraction from content.md.
  await call(
    cwd,
    { url: `${server.origin}/doc`, action: "reformat" },
    { config: REFORMAT, registry, instance },
  );
  await instance.idle();
  const shown = await call(cwd, { url: `${server.origin}/doc` });
  assert.equal(shown.details.reformat?.reformatted, 1);
  assert.equal(await readFile(join(cwd, shown.details.extractedPath), "utf8"), SOURCE);
});

test("4.2 without extracted.md, a content.md that no longer matches extractedSha256 is unreadable", async (t) => {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  server.route("/doc", text(SOURCE));
  const instance = createReformatInstance();
  const { registry } = stubRegistry(() => ({ text: VALID }));
  const reformatted = await call(
    cwd,
    { url: `${server.origin}/doc`, action: "reformat" },
    { config: REFORMAT, registry, instance },
  );
  await instance.idle();
  await rm(join(cwd, reformatted.details.path, "..", "extracted.md"), { force: true });
  const again = await call(cwd, { url: `${server.origin}/doc` });
  assert.equal(again.details.status, "fetched");
  assert.ok(
    again.details.notices.includes("The cache entry was unreadable and has been replaced."),
  );
});

test("4.2 a content.md that no longer matches contentSha256 is unreadable", async (t) => {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  server.route("/doc", text(SOURCE));
  const { registry } = stubRegistry(() => ({ text: VALID }));
  const reformatted = await call(
    cwd,
    { url: `${server.origin}/doc` },
    { config: REFORMAT, registry },
  );
  await writeFile(join(cwd, reformatted.details.path), "rewritten by hand\n");
  const again = await call(cwd, { url: `${server.origin}/doc` });
  assert.equal(again.details.status, "fetched");
  assert.ok(
    again.details.notices.includes("The cache entry was unreadable and has been replaced."),
  );
});

test("4.2 an extracted.md that no longer matches extractedSha256 is unreadable", async (t) => {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  server.route("/doc", text(SOURCE));
  const { registry } = stubRegistry(() => ({ text: VALID }));
  const reformatted = await call(
    cwd,
    { url: `${server.origin}/doc` },
    { config: REFORMAT, registry },
  );
  await writeFile(join(cwd, reformatted.details.extractedPath), "rewritten by hand\n");
  const again = await call(cwd, { url: `${server.origin}/doc` });
  assert.equal(again.details.status, "fetched");
  assert.ok(
    again.details.notices.includes("The cache entry was unreadable and has been replaced."),
  );
});

test("5.4 a page whose extraction is only its title gets the title-only notice", async (t) => {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  server.route(
    "/app",
    html('<div id="root"></div><script>render({"text":"hidden"})</script>', "<title>App</title>"),
  );
  const result = await call(cwd, { url: `${server.origin}/app` });
  assert.equal(await readFile(join(cwd, result.details.path), "utf8"), "# App\n");
  assert.ok(
    result.details.notices.includes(
      "The page produced no text beyond its title; it may be rendered by a script.",
    ),
  );
});

// specs/web-fetch.md#reformat-model: `web.reformatModel` starts no reformat; the call's parameter does.
test("7.1 a configured reformat model starts no reformat; only the parameter starts one", async (t) => {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  server.route("/doc", text(SOURCE));
  const instance = createReformatInstance();
  const { registry, prompts } = stubRegistry(() => ({ text: VALID }));
  const modelOnly: WebConfig = { reformatModel: "stub/fast", diagnostics: [] };
  const plain = await call(cwd, { url: `${server.origin}/doc` }, { config: modelOnly, registry });
  assert.equal(plain.details.reformat, null);
  assert.deepEqual(await files(cwd, plain.details.path), ["content.md", "file.md", "meta.json"]);
  const asked = await tempDir(t);
  const on = await call(
    asked,
    { url: `${server.origin}/doc`, action: "reformat" },
    { config: modelOnly, registry, instance },
  );
  await instance.idle();
  assert.deepEqual(await files(asked, on.details.path), [
    "content.md",
    "extracted.md",
    "file.md",
    "meta.json",
    "reformat",
  ]);
  assert.equal(prompts.length, 1, "one completion, for the call that requested the reformat");
});

test("7.1 a reformat whose every chunk is kept leaves no extracted.md", async (t) => {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  server.route("/doc", text(SOURCE));
  const instance = createReformatInstance();
  const { registry } = stubRegistry(() => ({ text: "completely different words" }));
  const result = await call(
    cwd,
    { url: `${server.origin}/doc`, action: "reformat" },
    { config: REFORMAT, registry, instance },
  );
  await instance.idle();
  const shown = await call(cwd, { url: `${server.origin}/doc` });
  assert.equal(shown.details.reformat?.reformatted, 0);
  assert.deepEqual(await files(cwd, result.details.path), [
    "content.md",
    "file.md",
    "meta.json",
    "reformat",
  ]);
  assert.ok(!resultText(shown).includes("\nExtracted: "));
});
