# pi-dent-web-fetch

A pi extension whose `WebFetch` tool lets an agent fetch a web page, PDF or file into a cache on
disk and read it from there. pi-dent bundles it; it also runs standalone in pi.

## Why

An agent that pastes whole pages into its context pays for every token, and reads any text a page
hides from humans: hidden elements, invisible PDF text, zero-width characters, all ways to smuggle
in instructions. So `WebFetch` writes the page to disk as Markdown and returns only its path, a
status and a 4000-character preview; the agent reads more from the file when it needs to. A
deterministic sanitizer removes what a reader would not see before anything reaches the model.

Binaries never enter the context: they are stored as files the agent can hand to other tools. The
network guard refuses loopback, private and link-local addresses, redirects included, so a page
cannot steer the agent into the local network.

## How it works

- **Input:** `url` (http or https), and optionally `refresh`, `maxAgeHours` (default 24),
  `action` (`fetch`, the default, or `reformat`), `cache`, `timeout` (seconds; default 300,
  or 900 for `reformat`) and `accept` (the `Accept` header to send).
- **HTML** goes through the sanitizer, then Readability and conversion to Markdown. Markdown and
  plain text keep their text; their embedded HTML is sanitized.
- **JSON, CSV and XML** are kept as cleaned text, their structure intact. They and plain text are
  never reformatted.
- **Raw body:** every fetch also stores the body byte for byte (gzip removed, no charset
  conversion) as `file.<ext>`: `file.rss`, `file.json`, `file.html` and so on. Only
  `details.rawPath` names it, never the text the model reads, since raw HTML is unsanitized; a
  script parses a feed as served, even from cache.
- **Anything else** is saved unchanged as `file.<ext>` in the cache entry; the result gives its
  path, type and size, never its bytes. A **PDF** is saved too, and its text extracted, one
  `## Page n` section per page, without invisible, sub-1 pt or off-page text.
- **Cache:** one folder per URL, `<host>/<slug>-<hash>/`, holding `content.md`, `meta.json`
  and the raw body, plus `extracted.md`, the text before the reformat, when a reformat changed it, and the reformat's chunk files. A fresh entry is served with no network access; an older one is
  revalidated with its `ETag` or `Last-Modified` (`maxAgeHours: 0` revalidates on every call);
  if a refetch fails, the old copy is served as `stale`. A non-2xx answer is never cached.
- **Retries:** a reset or refused connection, a DNS hiccup, a request without answer, and HTTP
  429, 502, 503 or 504 are retried twice, about 0.5 s then 1.5 s apart, honouring `Retry-After`
  within the call's timeout. Errors name the cause (`ECONNRESET: …`), the attempts made and a
  `Retry-After` the call could not wait for.
- **For scripts:** `details` carries `status`, `url` (final), `requestedUrl`, `httpStatus`,
  `contentType`, `contentPath`, `rawPath`, `etag`, `lastModified`, `attempts` and, on `stale`,
  `error` (`message`, `code`, `httpStatus`, `attempts`, `retryAfter`), so nothing needs parsing
  from the text. Treat `stale` as a failed poll.
- **Breaking in 0.5.0:** `details.url` is now the final URL; the URL as given moved to
  `details.requestedUrl`. `details.finalUrl` is unchanged.
- **Mixed versions sharing one cache:** 0.4.x reads the raw file of a 0.5.0 HTML, Markdown, text or
  data entry as a stored file, shows its `File:` lines, and drops it when it refetches; 0.5.0
  then fetches that entry again without validators. Nothing breaks, but upgrade every pi that
  shares a cache directory.
- **Reformat (optional, off by default):** a second model fixes the Markdown's structure; a chunk
  is accepted only when a check proves its text, code and links unchanged. It runs only when a
  call passes `"action": "reformat"`; `web.reformatModel` just names the model. The call fetches
  the page as usual, returns it at once with a task ID, and the reformat goes on as a background
  task of pi-dent, in a worker thread pi-dent owns, 4 chunks at a time, each finished chunk saved.
  Follow, wait for or kill it with pi-dent's `Task` tool. `timeout` is the task's time budget; a
  task that runs out of it, or is killed, resumes on the next `"action": "reformat"`. Without
  pi-dent, or when pi-dent's job workers are not available, the reformat runs in the same process
  with no task; `meta.json` and the `Reformat:` line of later calls show its state. Reads and
  writes of a cache entry take a lock file, `.lock`, shared by threads and processes; it is a
  lease, so the lock of a holder that died expires after 10 s.
- **Limits:** `timeout` seconds per fetch call for fetch and extraction (default 300, no upper limit),
  10 s without progress in a network step; a call that passes one fails with an error naming the stage, or
  serves the old copy as `stale`. A new page whose extraction takes too long is served as plain text
  without structure, and the result says so. 10 MiB for text bodies, 50 MiB for stored files; 100
  PDF pages; 60 s per reformat chunk.
- **Visibility:** progress updates per stage; the result gives the stage timings and names every
  fallback and limit it hit.

The exact rules, every limit and the result format are in [web-fetch.md](specs/web-fetch.md).

## Using it

pi-dent bundles it. Standalone:

```sh
pi install npm:pi-dent-web-fetch
```

Settings go under `web` in pi-dent's `pi-dent.conf` ([web-fetch.md, configuration](specs/web-fetch.md#configuration)); the
cache location also comes from the `cache` parameter or `PI_DENT_WEB_CACHE_DIR`
([web-fetch.md, cache location](specs/web-fetch.md#cache-location)):

```jsonc
{ "web": { "cache": "project", "reformatModel": "fast" } }
```

`project`, the default, caches in `<working folder>/.pi/web-cache/`; `session` uses the session's
temporary folder; any other value is a folder path.

Requires Node 26 or later.

## Documentation

- [web-fetch.md](specs/web-fetch.md): the `WebFetch` tool, every rule and limit.
- `AGENTS.md`: how to work on the repository.

## License

MIT, see `LICENSE`.
