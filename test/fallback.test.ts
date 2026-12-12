/**
 * specs/web-fetch.md#extraction-worker, specs/web-fetch.md#tests: the fallback of a worker stopped at its
 * bound — the four steps of an HTML body, the cleaned body of a Markdown or plain-text one, and the notice.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { fallbackText, timeoutNotice, WHAT_BODY, WHAT_HTML } from "../lib/fallback.ts";

// specs/web-fetch.md#extraction-worker, step 1: the text of a removed element goes with the element.
test("a fixed HTML body loses a style and a script with their text", () => {
  assert.equal(fallbackText("html", "<style>a<script>b</style>c</script>d"), "cd\n");
});

// specs/web-fetch.md#extraction-worker, step 1: the names are compared ASCII case-insensitively.
test("a removed element's name matches in any ASCII case", () => {
  assert.equal(fallbackText("html", "<STYLE>hidden</style>kept"), "kept\n");
  assert.equal(fallbackText("html", "<Script>hidden</SCRIPT>kept"), "kept\n");
});

// specs/web-fetch.md#extraction-worker, step 1: an opening tag is `<`, the name, then white space, `/` or `>`.
test("a tag name must be whole and end at white space, a slash or a close angle", () => {
  assert.equal(fallbackText("html", "<scriptfoo>a</scriptfoo>b"), "ab\n");
  assert.equal(fallbackText("html", '<script data-x="1">a</script >b'), "b\n");
  assert.equal(fallbackText("html", "<script/>a</script>b"), "b\n");
  assert.equal(fallbackText("html", "<script>a</scriptx>b"), "");
});

// specs/web-fetch.md#extraction-worker, step 1: an unclosed comment or element runs to the end of the body.
test("an unclosed comment or element takes the rest of the body with it", () => {
  assert.equal(fallbackText("html", "kept<!--gone"), "kept\n");
  assert.equal(fallbackText("html", "kept<!--gone-->back"), "keptback\n");
  assert.equal(fallbackText("html", "<select>a</selectx>b"), "");
  assert.equal(fallbackText("html", "<style>only the style"), "");
});

// specs/web-fetch.md#extraction-worker, step 2: block tags become a line feed, cells a space, else nothing.
test("a remaining tag is replaced by a line feed, a space or nothing", () => {
  assert.equal(fallbackText("html", "<p>one</p><br>two<td>cell</td>"), "one\n\ntwo cell\n");
  assert.equal(fallbackText("html", "<span>inline</span><h3>head</h3>"), "inline\nhead\n");
  assert.equal(fallbackText("html", "<!DOCTYPE html><p>doc</p>"), "doc\n");
  assert.equal(fallbackText("html", "a < b and c > d"), "a < b and c > d\n");
});

// specs/web-fetch.md#extraction-worker, step 3: the listed references are decoded once, any other kept.
test("character references are decoded once and an unlisted one is kept as written", () => {
  assert.equal(
    fallbackText("html", "a &amp; b &lt;c&gt; &#65;&#x42; &nbsp;d &notin; e"),
    "a & b <c> AB d &notin; e\n",
  );
  assert.equal(fallbackText("html", "&amp;amp;"), "&amp;\n");
  assert.equal(fallbackText("html", "&#x1F600;"), "\u{1F600}\n");
  assert.equal(fallbackText("html", "&#xD800; and &#x110000;"), "&#xD800; and &#x110000;\n");
});

// specs/web-fetch.md#extraction-worker, step 4: lines are trimmed, empty runs become one, one line feed ends.
test("text cleaning trims lines, collapses empty runs and ends with one line feed", () => {
  assert.equal(
    fallbackText("html", "\n\none\n\n\n\n two\ttabs \n\nthree\n\n"),
    "one\n\ntwo tabs\n\nthree\n",
  );
  assert.equal(fallbackText("html", "<div>   </div>"), "");
});

// specs/web-fetch.md#extraction-worker: a Markdown or plain-text body keeps what a tag strip would eat.
test("a Markdown or plain-text fallback keeps its tags and its code spans", () => {
  const body = "Test `if (a<b)` and a span `<div hidden>`.\n\nMore text.\n";
  assert.equal(fallbackText("markdown", body), body);
  assert.equal(fallbackText("plain", body), body);
});

// specs/web-fetch.md#extraction-worker: the notice of a call whose extraction timed out with no entry.
test("the notice names the seconds, what was served and the hidden text", () => {
  assert.equal(
    timeoutNotice(2, "html"),
    "Extraction timed out after 2.0 s; served plain text without structure. Text the page hides can be included.",
  );
  assert.equal(
    timeoutNotice(1.75, "markdown"),
    `Extraction timed out after 1.8 s; served ${WHAT_BODY}. Text the page hides can be included.`,
  );
  assert.equal(timeoutNotice(3, "plain"), timeoutNotice(3, "markdown"));
  assert.equal(WHAT_HTML, "plain text without structure");
});

// specs/web-fetch.md#extraction-worker, specs/web-fetch.md#tests: a 10 MiB pathological body is stripped
// within 2 s — one forward pass per step, and the pass never goes back.
test("a 10 MiB body of style pairs and an unclosed comment falls back within 2 s", (t) => {
  const pair = "<style></style>";
  const body = `${pair.repeat(700_000)}<!--${"x".repeat(1_000)}`;
  assert.ok(body.length >= 10 * 1024 * 1024, `the body is ${body.length} bytes`);
  const started = performance.now();
  const text = fallbackText("html", body);
  const elapsed = performance.now() - started;
  t.diagnostic(`fallback of ${body.length} bytes took ${elapsed.toFixed(0)} ms`);
  assert.equal(text, "");
  assert.ok(elapsed < 2_000, `the fallback took ${elapsed.toFixed(0)} ms, over the 2 s bound`);
});
