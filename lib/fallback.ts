/**
 * The extraction fallback (specs/web-fetch.md#extraction-worker): the plain text a body yields when its
 * extraction worker is stopped at its bound. Every step is one forward pass from the start of the body
 * to its end that never goes back, so the time is linear in the length of the body.
 */

import { cleanText } from "./text.ts";

/** The kinds a fallback serves; `plain` is a plain-text body (specs/web-fetch.md#content-types). */
export type FallbackKind = "html" | "markdown" | "plain";

/** specs/web-fetch.md#extraction-worker: the `<what>` of the notice, per kind. */
export const WHAT_HTML = "plain text without structure";
export const WHAT_BODY = "the body with its embedded HTML unsanitized";

/** specs/web-fetch.md#extraction-worker: the notice of a call whose extraction timed out with no entry. */
export function timeoutNotice(seconds: number, kind: FallbackKind): string {
  const what = kind === "html" ? WHAT_HTML : WHAT_BODY;
  return `Extraction timed out after ${seconds.toFixed(1)} s; served ${what}. Text the page hides can be included.`;
}

const LOWER_A = 97;
const LOWER_Z = 122;
const UPPER_A = 65;
const UPPER_Z = 90;
const ZERO = 48;
const NINE = 57;
const SPACE = 32;
const SLASH = 47; // "/"
const EXCLAMATION = 33; // "!"
const QUESTION = 63; // "?"
const NUMBER_SIGN = 35; // "#"
const SEMICOLON = 59; // ";"
const LOWER_X = 120; // "x"
const UPPER_X = 88; // "X"
const GT = 62; // ">"

function isLetter(code: number): boolean {
  return (code >= LOWER_A && code <= LOWER_Z) || (code >= UPPER_A && code <= UPPER_Z);
}

/** White space, `/` or `>`: the only characters that may follow a tag name. */
function isNameBreak(code: number): boolean {
  return code === SPACE || (code >= 9 && code <= 13) || code === SLASH || code === GT;
}

function fold(code: number): number {
  return code >= UPPER_A && code <= UPPER_Z ? code + (LOWER_A - UPPER_A) : code;
}

/** Whether `name` (lowercase) starts at `start` and is followed by a name break. */
function matchesAt(body: string, start: number, name: string): boolean {
  const limit = body.length;
  for (let i = 0; i < name.length; i += 1) {
    const at = start + i;
    if (at >= limit || fold(body.charCodeAt(at)) !== name.charCodeAt(i)) return false;
  }
  const after = start + name.length;
  return after < limit && isNameBreak(body.charCodeAt(after));
}

/** specs/web-fetch.md#extraction-worker, step 1: the names whose element is removed with its text. */
const REMOVED_NAMES: readonly string[] = [
  "script",
  "style",
  "noscript",
  "template",
  "head",
  "title",
  "svg",
  "iframe",
  "object",
  "textarea",
  "select",
];

/** The first letters of those names, so a `<` that cannot start one is skipped at once. */
const FIRST_LETTER = new Uint8Array(128);
for (const name of REMOVED_NAMES) FIRST_LETTER[name.charCodeAt(0)] = 1;

/** The lowercase name at `start`, when it is one of those names, else `undefined`. */
function removedNameAt(body: string, start: number): string | undefined {
  const first = fold(start < body.length ? body.charCodeAt(start) : -1);
  if (first < 0 || first > 127 || FIRST_LETTER[first] !== 1) return undefined;
  for (const name of REMOVED_NAMES) {
    if (matchesAt(body, start, name)) return name;
  }
  return undefined;
}

/**
 * specs/web-fetch.md#extraction-worker, step 1: the index just past the next closing tag of `name`, or
 * the end of the body when there is none, an unclosed element running to the end.
 */
function endOfElement(body: string, from: number, name: string): number {
  const limit = body.length;
  let close = body.indexOf("</", from);
  while (close !== -1) {
    const nameStart = close + 2;
    if (matchesAt(body, nameStart, name)) {
      const gt = body.indexOf(">", nameStart + name.length);
      return gt === -1 ? limit : gt + 1;
    }
    close = body.indexOf("</", close + 2);
  }
  return limit;
}

/** specs/web-fetch.md#extraction-worker, step 1: the body without comments and without those elements. */
function stripRemoved(body: string): string {
  const kept: string[] = [];
  const limit = body.length;
  let from = 0;
  let index = 0;
  while (index < limit) {
    const lt = body.indexOf("<", index);
    if (lt === -1) break;
    let end = -1;
    if (body.startsWith("<!--", lt)) {
      const gt = body.indexOf("-->", lt + 4);
      end = gt === -1 ? limit : gt + 3;
    } else {
      const name = removedNameAt(body, lt + 1);
      if (name !== undefined) end = endOfElement(body, lt + 1 + name.length, name);
    }
    if (end === -1) {
      index = lt + 1;
      continue;
    }
    if (lt > from) kept.push(body.slice(from, lt));
    from = end;
    index = end;
  }
  if (from < limit) kept.push(body.slice(from));
  return kept.join("");
}

/** specs/web-fetch.md#extraction-worker, step 2: the tags replaced by a line feed. */
const LINE_FEED_TAGS = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "br",
  "dd",
  "div",
  "dl",
  "dt",
  "figure",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "tr",
  "ul",
]);

/** specs/web-fetch.md#extraction-worker, step 2: the tags replaced by a space. */
const SPACE_TAGS = new Set(["td", "th"]);

/** The longest name a tag is read as; longer names are none of the tags above. */
const NAME_LIMIT = 10;

function readName(text: string, start: number, limit: number): string {
  let end = start;
  while (end < limit && end - start < NAME_LIMIT) {
    const code = text.charCodeAt(end);
    const digit = code >= ZERO && code <= NINE;
    if (!isLetter(code) && !digit) break;
    end += 1;
  }
  return text.slice(start, end).toLowerCase();
}

function isTagOpener(code: number): boolean {
  return isLetter(code) || code === SLASH || code === EXCLAMATION || code === QUESTION;
}

/** specs/web-fetch.md#extraction-worker, step 2: the body without its tags, each replaced by its mark. */
function stripTags(text: string): string {
  const kept: string[] = [];
  const limit = text.length;
  let from = 0;
  let index = 0;
  while (index < limit) {
    const lt = text.indexOf("<", index);
    if (lt === -1) break;
    const start = lt + 1 < limit ? text.charCodeAt(lt + 1) : -1;
    if (!isTagOpener(start)) {
      index = lt + 1;
      continue;
    }
    const gt = text.indexOf(">", lt + 1);
    const end = gt === -1 ? limit : gt + 1;
    const name = readName(text, start === SLASH ? lt + 2 : lt + 1, end);
    if (lt > from) kept.push(text.slice(from, lt));
    kept.push(LINE_FEED_TAGS.has(name) ? "\n" : SPACE_TAGS.has(name) ? " " : "");
    from = end;
    index = end;
  }
  if (from < limit) kept.push(text.slice(from));
  return kept.join("");
}

/** specs/web-fetch.md#extraction-worker, step 3: the named character references, decoded once. */
const NAMED: readonly (readonly [string, string])[] = [
  ["&amp;", "&"],
  ["&lt;", "<"],
  ["&gt;", ">"],
  ["&quot;", '"'],
  ["&apos;", "'"],
  ["&nbsp;", "\u00a0"],
];

function hexDigit(code: number): number | undefined {
  if (code >= ZERO && code <= NINE) return code - ZERO;
  if (code >= 97 && code <= 102) return code - 97 + 10;
  if (code >= UPPER_A && code <= UPPER_Z) return code - UPPER_A + 10;
  return undefined;
}

/**
 * specs/web-fetch.md#extraction-worker, step 3: the reference at `amp`, or `undefined` when it is not one
 * of the named ones or a numeric one of a Unicode scalar value, which is kept as written.
 */
function referenceAt(
  text: string,
  amp: number,
): { readonly value: string; readonly end: number } | undefined {
  const limit = text.length;
  if (text.charCodeAt(amp + 1) === NUMBER_SIGN) {
    let index = amp + 2;
    const marker = text.charCodeAt(index);
    const hex = marker === LOWER_X || marker === UPPER_X;
    if (hex) index += 1;
    const radix = hex ? 16 : 10;
    const start = index;
    let value = 0;
    while (index < limit && index - start < 9) {
      const digit = hexDigit(text.charCodeAt(index));
      if (digit === undefined || digit >= radix) break;
      value = value * radix + digit;
      index += 1;
    }
    if (index === start || text.charCodeAt(index) !== SEMICOLON) return undefined;
    if (value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) return undefined;
    return { value: String.fromCodePoint(value), end: index + 1 };
  }
  for (const [entity, value] of NAMED) {
    if (text.startsWith(entity, amp)) return { value, end: amp + entity.length };
  }
  return undefined;
}

/** specs/web-fetch.md#extraction-worker, step 3: the body with its character references decoded once. */
function decodeReferences(text: string): string {
  const kept: string[] = [];
  const limit = text.length;
  let from = 0;
  let index = 0;
  while (index < limit) {
    const amp = text.indexOf("&", index);
    if (amp === -1) break;
    const reference = referenceAt(text, amp);
    if (reference === undefined) {
      index = amp + 1;
      continue;
    }
    if (amp > from) kept.push(text.slice(from, amp));
    kept.push(reference.value);
    from = reference.end;
    index = reference.end;
  }
  if (from < limit) kept.push(text.slice(from));
  return kept.join("");
}

/**
 * specs/web-fetch.md#extraction-worker, step 4: text cleaning as to plain text, then each run of spaces
 * and tabs one space, each line trimmed, each run of empty lines one, trimmed and ended by one line feed.
 */
function asPlainLines(cleaned: string): string {
  const lines = cleaned.replace(/[ \t]+/g, " ").split("\n");
  const kept: string[] = [];
  let blank = true;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "") {
      if (!blank) {
        kept.push("");
        blank = true;
      }
      continue;
    }
    kept.push(trimmed);
    blank = false;
  }
  while (kept.at(-1) === "") kept.pop();
  return kept.length === 0 ? "" : `${kept.join("\n")}\n`;
}

/**
 * The text a body yields as its extraction (specs/web-fetch.md#extraction-worker): for a Markdown or
 * plain-text body, the decoded body with text cleaning applied and nothing else; for HTML, the four steps
 * above in order.
 */
export function fallbackText(kind: FallbackKind, body: string): string {
  if (kind !== "html") return cleanText(body);
  return asPlainLines(cleanText(decodeReferences(stripTags(stripRemoved(body)))));
}
