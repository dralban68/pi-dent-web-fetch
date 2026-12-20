/** specs/web-fetch.md#reformat-model, specs/web-fetch.md#configuration: configuration, model strings, and the wiring. */

import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";

import piDentWebFetch from "../index.ts";
import { layerPaths, loadWebConfig } from "../lib/config.ts";
import { resolveModelString } from "../lib/model.ts";

const { global: GLOBAL, project: PROJECT } = layerPaths("/work", "/home/u");

function load(files: Record<string, string>, env: Record<string, string> = {}) {
  return loadWebConfig({ cwd: "/work", homeDir: "/home/u", env, readFile: (path) => files[path] });
}

test("8 reads web.reformatModel; the project layer wins", () => {
  const config = load(
    {
      [GLOBAL]: '{ "web": { "reformatModel": "a/b" }, "modelClasses": { "fast": "a/b" } }',
      [PROJECT]: '// comment\n{ "web": { "reformatModel": " ${env.MODEL} ", }, }',
    },
    { MODEL: "c/d:low" },
  );
  assert.deepEqual(config, {
    reformatModel: "c/d:low",
    modelClasses: { fast: "a/b" },
    diagnostics: [],
  });
});

// specs/web-fetch.md#configuration: web.reformat is no longer read, with any value, and is not an unknown key.
test("8 web.reformat of any value is reported once, ignored, and no unknown key", () => {
  const config = load({
    [GLOBAL]: '{ "web": { "reformat": true, "reformatModel": "a/b" } }',
  });
  assert.deepEqual(config, {
    reformatModel: "a/b",
    diagnostics: [
      `${GLOBAL}: web.reformat is no longer read; the reformat runs only when a call passes action: "reformat"`,
    ],
  });
});

test("8 reports each invalid value once, naming its layer, and ignores it", () => {
  const config = load({
    [GLOBAL]: '{ "web": { "reformat": "yes", "reformatModel": "  ", "extra": 1, "another": 2 } }',
  });
  assert.equal(config.reformatModel, undefined);
  assert.deepEqual(config.diagnostics, [
    `${GLOBAL}: web.reformat is no longer read; the reformat runs only when a call passes action: "reformat"`,
    `${GLOBAL}: web.reformatModel must be a non-empty string`,
    `${GLOBAL}: web has unknown keys another, extra`,
  ]);
  assert.deepEqual(load({ [PROJECT]: '{ "web": [] }' }).diagnostics, [
    `${PROJECT}: web must be an object`,
  ]);
});

test("8 a layer that does not parse is dropped without a diagnostic", () => {
  const config = load({ [GLOBAL]: '{ "web": { "reformatModel": "a/b" } }', [PROJECT]: "{ nope" });
  assert.deepEqual(config, { reformatModel: "a/b", diagnostics: [] });
});

const INVENTORY = [
  { provider: "p", id: "plain", reasoning: false },
  { provider: "p", id: "think", reasoning: true },
  { provider: "gw", id: "org/model:free", reasoning: false },
];

test("8 the global layer is in PI_DENT_DIR when set, else (unset, empty or blank) in <homeDir>/.pi/pi-dent", () => {
  const text = '{ "web": { "reformatModel": "a/b" } }';
  const read = (env: Record<string, string>) =>
    loadWebConfig({
      cwd: "/work",
      homeDir: "/home/u",
      env,
      readFile: (path) => ({ "/alpha/pi-dent/pi-dent.conf": text, [GLOBAL]: text })[path],
    }).reformatModel;
  assert.equal(GLOBAL, join("/home/u", ".pi", "pi-dent", "pi-dent.conf"));
  assert.equal(
    layerPaths("/work", "/home/u", { PI_DENT_DIR: "/alpha/pi-dent" }).global,
    join("/alpha/pi-dent", "pi-dent.conf"),
  );
  assert.equal(read({ PI_DENT_DIR: "/alpha/pi-dent" }), "a/b");
  assert.equal(read({ PI_DENT_DIR: "/elsewhere" }), undefined);
  assert.equal(read({ PI_DENT_DIR: "" }), "a/b");
  assert.equal(read({ PI_DENT_DIR: " \t\n" }), "a/b");
  assert.equal(
    layerPaths("/work", "/home/u", { PI_DENT_DIR: "rel dir " }).global,
    join(process.cwd(), "rel dir ", "pi-dent.conf"),
  );
  assert.equal(read({}), "a/b");
});

test("7.1 resolves concrete selectors, thinking suffixes and colons in ids", () => {
  assert.deepEqual(resolveModelString("p/plain", INVENTORY, undefined), {
    model: INVENTORY[0],
    thinking: undefined,
  });
  assert.equal(resolveModelString("p/think:high", INVENTORY, undefined).thinking, "high");
  assert.equal(resolveModelString("gw/org/model:free", INVENTORY, undefined).model, INVENTORY[2]);
  assert.throws(
    () => resolveModelString("p/plain:high", INVENTORY, undefined),
    /does not support thinking level "high"/,
  );
  assert.throws(
    () => resolveModelString("p:x/y", INVENTORY, undefined),
    /slash after the first colon/,
  );
});

test("7.1 resolves a class, lets its suffix override the mapping, and falls back on no match", () => {
  const classes = { fast: { provider: "p", id: "think", thinking: "low" }, fallback: "p/plain" };
  assert.deepEqual(resolveModelString("fast", INVENTORY, classes), {
    model: INVENTORY[1],
    thinking: "low",
  });
  assert.equal(resolveModelString("fast:medium", INVENTORY, classes).thinking, "medium");
  assert.equal(resolveModelString("unknown", INVENTORY, classes).model, INVENTORY[0]);
  assert.equal(resolveModelString("p/missing", INVENTORY, classes).model, INVENTORY[0]);
  assert.throws(
    () => resolveModelString("unknown", INVENTORY, { fast: "p/plain" }),
    /modelClasses\.unknown is not configured/,
  );
  assert.throws(
    () => resolveModelString("fast", INVENTORY, { fast: "other" }),
    /class references must not appear/,
  );
});

test("2.1 the extension registers WebFetch, and reports configuration diagnostics once as warnings", async () => {
  const tools: ToolDefinition[] = [];
  const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
  const pi = {
    events: { emit: () => {}, on: () => () => {} },
    registerTool: (tool: ToolDefinition) => tools.push(tool),
    on: (event: string, handler: (event: unknown, ctx: unknown) => void) =>
      handlers.set(event, handler),
  } as unknown as ExtensionAPI;
  const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(join(tmpdir(), "pi-dent-web-fetch-index-"));
  await mkdir(join(dir, ".pi", "pi-dent"), { recursive: true });
  await writeFile(join(dir, ".pi", "pi-dent", "pi-dent.conf"), '{ "web": { "reformat": true } }');
  const saved = process.cwd();
  process.chdir(dir);
  try {
    piDentWebFetch(pi);
    assert.deepEqual(
      tools.map((tool) => [tool.name, tool.label]),
      [["WebFetch", "Web Fetch"]],
    );
    const notified: string[] = [];
    const ctx = {
      hasUI: true,
      ui: { notify: (message: string, level: string) => notified.push(`${level}: ${message}`) },
    } as unknown as ExtensionContext;
    handlers.get("session_start")?.({ type: "session_start" }, ctx);
    handlers.get("session_start")?.({ type: "session_start" }, ctx);
    assert.deepEqual(notified, [
      `warning: pi-dent-web-fetch: ${join(process.cwd(), ".pi", "pi-dent", "pi-dent.conf")}: web.reformat is no longer read; the reformat runs only when a call passes action: "reformat"`,
    ]);
  } finally {
    process.chdir(saved);
    await rm(dir, { recursive: true, force: true });
  }
});
