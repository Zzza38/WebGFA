// Some games are one HTML file of up to 25 MB, nearly all of it a script or encoded data. Turning all of that into
// text and back to add a few tags blocks the server for everyone, so only the first and last part of a large page
// is handled as text. The bytes between them are sent as they are.
import { randomUUID } from "node:crypto";
import { namesAds } from "./ad-shield.js";

const LARGE = 1 << 20;
const EDGE = 256 * 1024;
// A tag cut in half at an edge still has to be seen by the check below.
const OVERLAP = 2048;
const externalBase = /<base\b[^>]*\bhref\s*=\s*["']?(?:https?:)?\/\//i;
const localAsset = /<(?:script|link)\b[^>]*?\s(?:src|href)=["'][^"'?#]+\.(?:js|css)["']/i;

/** Files whose middle has a tag the page handler must change. Paths of CDN copies include their hash. */
const checked = new Map<string, boolean>();

export interface LargePage {
  /** The page as text, with a placeholder comment standing in for the middle. */
  html: string;
  /** Different on every read, so leave it out of anything that has to stay the same, like an ETag. */
  placeholder: string;
  /** Puts the untouched middle back into the edited text. */
  join(html: string): Buffer;
}

/** The first position from `at` where a character starts, so no multi-byte character is cut. */
function characterStart(bytes: Buffer, at: number) {
  while (at < bytes.length && (bytes[at] & 0xc0) === 0x80) at++;
  return at;
}

/**
 * Splits a large page, or returns null when it is small or has to be read as a whole. `file` must be a path whose
 * content never changes. A <head> or <body> in the middle is left alone: in these files it is text inside a script.
 */
export function splitLargePage(bytes: Buffer, file: string, stampsAssets: boolean): LargePage | null {
  if (bytes.length <= LARGE) return null;
  const from = characterStart(bytes, EDGE);
  const to = characterStart(bytes, bytes.length - EDGE);
  let whole = checked.get(file);
  if (whole === undefined) {
    const middle = bytes.toString("latin1", from - OVERLAP, to + OVERLAP);
    whole = namesAds(middle) || externalBase.test(middle) || (stampsAssets && localAsset.test(middle));
    checked.set(file, whole);
  }
  if (whole) return null;
  // The quotes and brackets keep any tag pattern from matching across it.
  const placeholder = `<!-- "'middle ${randomUUID()}'" -->`;
  return {
    placeholder,
    html: bytes.toString("utf8", 0, from) + placeholder + bytes.toString("utf8", to),
    join(html) {
      const at = html.indexOf(placeholder);
      return Buffer.concat([Buffer.from(html.slice(0, at)), bytes.subarray(from, to), Buffer.from(html.slice(at + placeholder.length))]);
    },
  };
}
