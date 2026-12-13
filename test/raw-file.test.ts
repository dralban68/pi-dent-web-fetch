/** Raw file and details tests (specs/web-fetch.md#tests): the raw body, `details`, freshness, `accept`. */

import assert from "node:assert/strict";
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";

import { sha256Bytes } from "../lib/cache.ts";
import { WebFetchSchema } from "../lib/tool.ts";
import { call, resultText, startServer, tempDir, type TestServer } from "./helpers.ts";

/** "café" in ISO-8859-1: the raw file keeps these bytes, never their UTF-8 form. */
const CAFE = Buffer.from([0x63, 0x61, 0x66, 0xe9]);

function latin1(text: string): Buffer {
  return Buffer.concat(
    text
      .split("café")
      .flatMap((part, i) => (i === 0 ? [Buffer.from(part)] : [CAFE, Buffer.from(part)])),
  );
}

const BODIES = [
  {
    type: "application/rss+xml",
    ext: "rss",
    body: '<?xml version="1.0"?><rss><channel><title>café</title></channel></rss>',
  },
  {
    type: "application/atom+xml",
    ext: "atom",
    body: '<?xml version="1.0"?><feed><title>café</title></feed>',
  },
  { type: "application/json", ext: "json", body: '{"name":"café"}' },
  { type: "text/plain", ext: "txt", body: "Le café est bon.\n" },
  {
    type: "text/html",
    ext: "html",
    body: "<html><head><title>café</title></head><body><article><p>Un café, s'il vous plaît, au comptoir du coin.</p></article></body></html>",
  },
] as const;

// specs/web-fetch.md#raw-file, specs/web-fetch.md#stored-files, specs/web-fetch.md#result-text
for (const { type, ext, body } of BODIES) {
  test(`raw-file: a gzip ${type} body in ISO-8859-1 is stored byte for byte as file.${ext}`, async (t) => {
    const server = await startServer(t);
    const bytes = latin1(body);
    server.route("/doc", (_req, res) => {
      res.writeHead(200, {
        "content-type": `${type}; charset=iso-8859-1`,
        "content-encoding": "gzip",
      });
      res.end(gzipSync(bytes));
    });
    const cwd = await tempDir(t);
    const result = await call(cwd, { url: `${server.origin}/doc` });
    const dir = join(result.details.absolutePath, "..");
    assert.equal(result.details.rawPath, join(dir, `file.${ext}`));
    const raw = await readFile(join(dir, `file.${ext}`));
    assert.ok(raw.equals(bytes), "the raw file holds the bytes after content decoding");
    const meta = JSON.parse(await readFile(join(dir, "meta.json"), "utf8"));
    assert.equal(meta.fileName, `file.${ext}`);
    assert.equal(meta.fileBytes, bytes.length);
    assert.equal(meta.fileSha256, sha256Bytes(bytes));
    const text = resultText(result);
    assert.ok(!text.includes(`file.${ext}`), "no line names the raw file");
    assert.ok(!text.includes("\nFile:"));
    assert.equal(result.details.file, null);
  });
}

function feed(res: ServerResponse, etag: string): void {
  res.writeHead(200, {
    "content-type": "application/rss+xml",
    etag,
    "last-modified": "Wed, 01 Jan 2025 00:00:00 GMT",
  });
  res.end("<rss><channel><title>Feed</title></channel></rss>");
}

async function ageEntry(contentPath: string, hours: number): Promise<void> {
  const file = join(contentPath, "..", "meta.json");
  const meta = JSON.parse(await readFile(file, "utf8"));
  meta.fetchedAt = new Date(Date.now() - hours * 3_600_000).toISOString();
  await writeFile(file, JSON.stringify(meta));
}

// specs/web-fetch.md#details: `fetched`, `cached` and `revalidated`.
test("details: each field for fetched, cached and revalidated", async (t) => {
  const server = await startServer(t);
  server.route("/old", (_req, res) => res.writeHead(301, { location: "/feed" }).end());
  server.route("/feed", (req, res) => {
    if (req.headers["if-none-match"] === '"v1"') {
      res.writeHead(304, { etag: '"v2"' }).end();
      return;
    }
    feed(res, '"v1"');
  });
  const cwd = await tempDir(t);
  const url = `${server.origin}/old#top`;
  const fetched = await call(cwd, { url });
  const d = fetched.details;
  const dir = join(d.absolutePath, "..");
  assert.equal(d.status, "fetched");
  assert.equal(d.url, `${server.origin}/feed`);
  assert.equal(d.finalUrl, `${server.origin}/feed`);
  assert.equal(d.requestedUrl, url);
  assert.equal(d.httpStatus, 200);
  assert.equal(d.contentType, "application/rss+xml");
  assert.equal(d.contentPath, join(dir, "content.md"));
  assert.equal(d.rawPath, join(dir, "file.rss"));
  assert.equal(d.etag, '"v1"');
  assert.equal(d.lastModified, "Wed, 01 Jan 2025 00:00:00 GMT");
  assert.equal(d.attempts, 1);
  assert.equal(d.error, null);

  const cached = await call(cwd, { url });
  assert.equal(cached.details.status, "cached");
  assert.equal(cached.details.httpStatus, null);
  assert.equal(cached.details.attempts, 0);
  assert.equal(cached.details.rawPath, d.rawPath);
  assert.equal(cached.details.error, null);

  await ageEntry(d.absolutePath, 25);
  const revalidated = await call(cwd, { url });
  assert.equal(revalidated.details.status, "revalidated");
  assert.equal(revalidated.details.httpStatus, 304);
  assert.equal(revalidated.details.rawPath, d.rawPath);
  assert.equal(revalidated.details.etag, '"v2"', "the 304's ETag replaces the entry's");
  assert.equal(revalidated.details.lastModified, "Wed, 01 Jan 2025 00:00:00 GMT");
  assert.equal(revalidated.details.attempts, 1);
  assert.equal(revalidated.details.error, null);
  const meta = JSON.parse(await readFile(join(dir, "meta.json"), "utf8"));
  assert.equal(meta.etag, '"v2"');
});

/** An entry fetched from `/doc`, then `/doc` answering with `next` for the refetch. */
async function staleAfter(
  t: test.TestContext,
  next: (server: TestServer) => void,
  limits: { deadline?: number; backoff?: number } = { backoff: 5 },
) {
  const server = await startServer(t);
  server.route("/doc", (_req, res) => feed(res, '"v1"'));
  const cwd = await tempDir(t);
  const url = `${server.origin}/doc`;
  const first = await call(cwd, { url });
  next(server);
  const stale = await call(cwd, { url, refresh: true }, { limits });
  assert.equal(stale.details.status, "stale");
  assert.equal(stale.details.fetchedAt, first.details.fetchedAt);
  assert.equal(stale.details.rawPath, first.details.rawPath);
  const error = stale.details.error;
  assert.ok(error !== null);
  assert.ok(
    stale.details.notices.includes(
      `Refetch failed (${error.message}); serving the copy fetched at ${first.details.fetchedAt}.`,
    ),
  );
  assert.equal(error.httpStatus, stale.details.httpStatus);
  assert.equal(error.attempts, stale.details.attempts);
  return { server, url, stale: stale.details, error };
}

// specs/web-fetch.md#details: on `stale`, `error` states the failure.
test("details: stale after a 503 then a connection reset", async (t) => {
  let count = 0;
  // The second retry's wait (at least 3 × backoff) would end past the deadline: 2 attempts.
  const { stale, error } = await staleAfter(
    t,
    (server) =>
      server.route("/doc", (_req, res) => {
        count += 1;
        if (count === 1) res.writeHead(503).end();
        else res.socket?.destroy();
      }),
    { deadline: 1200, backoff: 400 },
  );
  assert.equal(stale.httpStatus, null);
  assert.equal(error.code, "ECONNRESET");
  assert.equal(stale.attempts, 2);
  assert.equal(error.retryAfter, null);
  assert.match(error.message, / \(after 2 attempts\)$/);
});

test("details: stale after a 404", async (t) => {
  const { stale, error, url } = await staleAfter(t, (server) =>
    server.route("/doc", (_req, res) => res.writeHead(404).end()),
  );
  assert.equal(stale.httpStatus, 404);
  assert.equal(error.httpStatus, 404);
  assert.equal(error.code, null);
  assert.equal(stale.attempts, 1);
  assert.equal(error.message, `WebFetch: HTTP 404 from ${url}`);
});

test("details: stale after a 200 past the size cap", async (t) => {
  const { stale, error } = await staleAfter(t, (server) =>
    server.route("/doc", (_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("a".repeat(10 * 1024 * 1024 + 1));
    }),
  );
  assert.equal(stale.httpStatus, null);
  assert.equal(error.httpStatus, null);
  assert.match(error.message, /exceeds 10485760 bytes/);
});

// specs/web-fetch.md#details: a 200 that fails the call later is no failing status.
test("details: stale after a 200 with no media type has httpStatus null", async (t) => {
  const { stale, error, url } = await staleAfter(t, (server) =>
    server.route("/doc", (_req, res) => res.writeHead(200).end("bytes")),
  );
  assert.equal(stale.httpStatus, null);
  assert.equal(stale.attempts, 1);
  assert.equal(error.message, `WebFetch: no media type from ${url}`);
});

test("details: stale after a 429 with Retry-After 3600", async (t) => {
  const { stale, error, url } = await staleAfter(t, (server) =>
    server.route("/doc", (_req, res) => res.writeHead(429, { "retry-after": "3600" }).end()),
  );
  assert.equal(stale.httpStatus, 429);
  assert.equal(error.retryAfter, 3600);
  assert.equal(error.message, `WebFetch: HTTP 429 from ${url} (Retry-After 3600 s)`);
});

test("details: stale after an unknown host makes 1 attempt", async (t) => {
  const server = await startServer(t);
  server.route("/doc", (_req, res) => feed(res, '"v1"'));
  const cwd = await tempDir(t);
  const url = `http://feeds.example:${new URL(server.origin).port}/doc`;
  await call(cwd, { url }, { resolve: async () => ["127.0.0.1"] });
  const unknown = async (host: string) => {
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
  };
  const stale = await call(cwd, { url, refresh: true }, { resolve: unknown });
  assert.equal(stale.details.status, "stale");
  assert.equal(stale.details.attempts, 1);
  assert.equal(stale.details.error?.code, "ENOTFOUND");
  assert.equal(stale.details.error?.attempts, 1);
});

// specs/web-fetch.md#freshness: an entry of an older version, with no raw file, is fetched anew.
test("freshness: an entry with fileName null is fetched without validators though fresh", async (t) => {
  const server = await startServer(t);
  server.route("/doc", (_req, res) => feed(res, '"v1"'));
  const cwd = await tempDir(t);
  const url = `${server.origin}/doc`;
  const first = await call(cwd, { url });
  const dir = join(first.details.absolutePath, "..");
  const meta = JSON.parse(await readFile(join(dir, "meta.json"), "utf8"));
  await rm(join(dir, "file.rss"));
  for (const key of ["fileName", "fileBytes", "fileSha256", "accept"]) delete meta[key];
  await writeFile(join(dir, "meta.json"), JSON.stringify(meta));
  const second = await call(cwd, { url });
  assert.equal(second.details.status, "fetched");
  assert.equal(server.requests.length, 2);
  assert.equal(server.requests[1]?.headers["if-none-match"], undefined);
  assert.ok((await readdir(dir)).includes("file.rss"));
});

// specs/web-fetch.md#freshness: `maxAgeHours` 0 revalidates on every call.
test("freshness: maxAgeHours 0 revalidates every call, with a validator", async (t) => {
  const server = await startServer(t);
  server.route("/doc", (req, res) => {
    if (req.headers["if-none-match"] === '"v1"') return void res.writeHead(304).end();
    feed(res, '"v1"');
  });
  const cwd = await tempDir(t);
  const url = `${server.origin}/doc`;
  await call(cwd, { url });
  for (const n of [1, 2]) {
    const again = await call(cwd, { url, maxAgeHours: 0 });
    assert.equal(again.details.status, "revalidated");
    assert.equal(server.requests[n]?.headers["if-none-match"], '"v1"');
  }
});

test("freshness: maxAgeHours 0 refetches every call, without a validator", async (t) => {
  const server = await startServer(t);
  server.route("/doc", (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"n":1}');
  });
  const cwd = await tempDir(t);
  const url = `${server.origin}/doc`;
  await call(cwd, { url });
  for (const n of [1, 2]) {
    const again = await call(cwd, { url, maxAgeHours: 0 });
    assert.equal(again.details.status, "fetched");
    assert.equal(server.requests.length, n + 1);
    assert.equal(server.requests[n]?.headers["if-none-match"], undefined);
    assert.equal(server.requests[n]?.headers["if-modified-since"], undefined);
  }
});

// specs/web-fetch.md#request-headers: `accept` on every hop and retry.
test("accept: sent as the Accept header on every hop and retry, and recorded", async (t) => {
  const server = await startServer(t);
  server.route("/start", (_req, res) => res.writeHead(302, { location: "/feed" }).end());
  let count = 0;
  server.route("/feed", (_req, res) => {
    count += 1;
    if (count === 1) return void res.writeHead(503).end();
    feed(res, '"v1"');
  });
  const accept = "application/rss+xml, application/atom+xml;q=0.9";
  const result = await call(
    await tempDir(t),
    { url: `${server.origin}/start`, accept },
    { limits: { backoff: 5 } },
  );
  assert.equal(result.details.status, "fetched");
  assert.equal(server.requests.length, 4);
  assert.ok(server.requests.every((req) => req.headers.accept === accept));
  const meta = JSON.parse(
    await readFile(join(result.details.absolutePath, "..", "meta.json"), "utf8"),
  );
  assert.equal(meta.accept, accept);
});

// specs/web-fetch.md#freshness: an entry of another `Accept` value is fetched as with `refresh`.
test("accept: a value differing from the entry's is fetched without validators though fresh", async (t) => {
  const server = await startServer(t);
  server.route("/doc", (_req, res) => feed(res, '"v1"'));
  const cwd = await tempDir(t);
  const url = `${server.origin}/doc`;
  await call(cwd, { url });
  const same = await call(cwd, { url });
  assert.equal(same.details.status, "cached");
  const other = await call(cwd, { url, accept: "application/rss+xml" });
  assert.equal(other.details.status, "fetched");
  assert.equal(server.requests.length, 2);
  assert.equal(server.requests[1]?.headers["if-none-match"], undefined);
});

// specs/web-fetch.md#registration: the refused `accept` values.
test("accept: an empty, 257-character, CR or LF value is refused", async (t) => {
  const cwd = await tempDir(t);
  for (const accept of ["", "a".repeat(257), "text/html\r", "text/html\nX-Evil: 1"]) {
    await assert.rejects(call(cwd, { url: "https://example.com/", accept }), {
      message: "WebFetch: accept must be 1 to 256 printable ASCII characters",
    });
  }
  const schema = WebFetchSchema.properties.accept as unknown as Record<string, unknown>;
  assert.equal(schema.minLength, 1);
  assert.equal(schema.maxLength, 256);
});

// specs/web-fetch.md#responses: a failing status writes nothing.
test("responses: a 404 and a 500 fail with no entry written", async (t) => {
  const server = await startServer(t);
  server.route("/s500", (_req, res) => {
    res.writeHead(500, { "content-type": "text/html" });
    res.end("<p>Server error page</p>");
  });
  const cwd = await tempDir(t);
  await assert.rejects(call(cwd, { url: `${server.origin}/s404` }), /HTTP 404/);
  await assert.rejects(call(cwd, { url: `${server.origin}/s500` }), /HTTP 500/);
  await assert.rejects(readdir(join(cwd, ".pi", "web-cache")), { code: "ENOENT" });
});

// specs/web-fetch.md#reformat-model: data text and text/plain are not reformatted.
test("reformat: data text and text/plain are skipped with their notice", async (t) => {
  const server = await startServer(t);
  server.route("/data", (_req, res) => {
    res.writeHead(200, { "content-type": "application/feed+json" });
    res.end('{"items":[]}');
  });
  server.route("/plain", (_req, res) => {
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end("Plain words.\n");
  });
  const cwd = await tempDir(t);
  const data = await call(cwd, { url: `${server.origin}/data`, action: "reformat" });
  assert.ok(
    data.details.notices.includes(
      "Reformat skipped: application/feed+json bodies are not reformatted.",
    ),
    data.details.notices.join(" / "),
  );
  const plain = await call(cwd, { url: `${server.origin}/plain`, action: "reformat" });
  assert.ok(
    plain.details.notices.includes("Reformat skipped: text/plain bodies are not reformatted."),
    plain.details.notices.join(" / "),
  );
});
