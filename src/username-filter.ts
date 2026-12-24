// Blocks offensive account names. Used everywhere a name is chosen: sign-up, admin-created accounts, renames
// (src/account-rename.ts) and the forced rename screen.
//
// Names are compared in a normalised form so the usual dodges fail: capitals, spaces and punctuation between
// letters, digits and symbols standing in for letters (n1gg@ -> n, i, g, g, a), repeated letters, accents and
// lookalike letters from other alphabets (Cyrillic "а", Greek "ο", full-width and maths letters).
//
// Each blocked entry is a word with a match mode:
//   word     anywhere in the name, even inside other letters. Severe slurs default to this.
//   =word    only as a whole part of the name ("ass" blocks "big_ass" and "BigAss", not "Bass" or "classic").
//   word*    a part of the name that starts with the word ("bitch*" blocks "bitches").
//   *word*   same as a bare word: anywhere.
// Name parts are split at spaces, punctuation and lower-to-upper case changes ("BigAss" -> "big", "ass").
// Allowed words are cut out of the name before checking, so "Scunthorpe" can be allowed while the word
// inside it stays blocked everywhere else. An allowed word doesn't excuse a blocked one that starts its own part
// of the name: "his_hits" passes, but the same letters split as "hi" and the swear word don't.
//
// The default lists are ROT13 below so the words don't sit in the source as plain text. An admin can change
// the lists from the admin panel; the edited lists are kept in metadata and replace the defaults.
import { metadata } from "./database.js";

const rot13 = (text: string) => text.replace(/[a-z]/g, c => String.fromCharCode((c.charCodeAt(0) - 97 + 13) % 26 + 97));

const DEFAULT_SEVERE = ["avttre", "avttn", "avtyrg", "snttbg", "jrgonpx", "enturnq", "gbjryurnq", "puvatpubat", "xvxr", "xlxr",
  "ornare", "genaal", "1488", "=fcvp", "=pbba", "=tbbx", "=snt", "=qlxr", "=puvax", "=jbc", "=wnc", "=cnxv", "=anmv",
  "=uvgyre", "=xxx", "=urvy"].map(rot13);
const DEFAULT_MILD = ["*shpx*", "*fuvg*", "phag*", "ovgpu*", "fyhg*", "juber*", "cbea*", "qvyqb*", "jnax*", "cvff*",
  "nffubyr*", "qvpxurnq*", "pbpxfhpx*", "=nff", "=qvpx", "=pbpx", "=phz", "=gvgf", "=gvggl", "=chffl", "=cravf", "=intvan",
  "=frk", "=frkl", "=encr", "=encvfg", "=onfgneq", "=gjng", "=obbo", "=obbof", "=ergneq", "=ergneqrq", "=ubr", "=ahqr",
  "=ahqrf", "=ubeal", "=grfgvpyr", "=frzra", "=nany"].map(rot13);
// The second line is clicker, kicker, clicked, kicked and hell, which the c/k and i/l swaps would turn into slurs.
// Bare "click" and "kick" stay off the list, because they would let a misspelled slur through.
// The rest are phrases like "push it" and "boss hit", which run together into a blocked word.
const DEFAULT_ALLOWED = ["fphagubecr", "cravfgbar", "fuvgnxr", "fuvvgnxr", "pbpxohea", "zvqqyrfrk", "zngfhfuvgn",
  "pyvpxre", "xvpxre", "pyvpxrq", "xvpxrq", "uryy",
  "chfuvg", "fznfuvg", "pnfuvg", "penfuvg", "ehfuvg", "genfuvg", "jnfuvg", "jvfuvg",
  "svavfuvg", "chavfuvg", "obffuvg", "uvfuvg"].map(rot13);

const BLOCKED_KEY = "username_filter_blocked";
const ALLOWED_KEY = "username_filter_allowed";

export const NAME_NOT_ALLOWED = "That username isn't allowed. Pick another.";

// Lookalike letters from other scripts that Unicode normalisation leaves alone.
const LOOKALIKES: Record<string, string> = {
  "а": "a", "в": "b", "е": "e", "ё": "e", "к": "k", "м": "m", "н": "h", "о": "o", "р": "p", "с": "c", "т": "t", "у": "y",
  "х": "x", "і": "i", "ї": "i", "ј": "j", "ԁ": "d", "ѕ": "s", "ԛ": "q", "ԝ": "w", "ɡ": "g", "ց": "g", "ɢ": "g", "ɴ": "n",
  "п": "n", "и": "u", "г": "r", "з": "3", "ч": "4", "ь": "b", "д": "d", "л": "n",
  "α": "a", "β": "b", "ε": "e", "η": "n", "ι": "i", "κ": "k", "ν": "v", "ο": "o", "ρ": "p", "τ": "t", "υ": "u", "χ": "x",
  "γ": "y", "ω": "w", "μ": "u", "ϲ": "c", "ı": "i", "ł": "l", "ø": "o", "đ": "d", "ß": "ss", "æ": "ae", "œ": "oe",
  "ŋ": "n", "ƒ": "f", "ʀ": "r", "ᴀ": "a", "ʙ": "b", "ᴄ": "c", "ᴅ": "d", "ᴇ": "e", "ꜰ": "f", "ʜ": "h", "ɪ": "i",
  "ᴊ": "j", "ᴋ": "k", "ʟ": "l", "ᴍ": "m", "ᴏ": "o", "ᴘ": "p", "ꞯ": "q", "ꜱ": "s", "ᴛ": "t", "ᴜ": "u", "ᴠ": "v",
  "ᴡ": "w", "ʏ": "y", "ᴢ": "z",
};

// What each letter of a blocked word may look like in a name. Digits and symbols are only read as letters here,
// so a name's real digits still count as digits elsewhere.
const LETTER_FORMS: Record<string, string> = {
  a: "a4@^", b: "b86", c: "ck(<", e: "e3", g: "g96q", h: "h#", i: "i1!|l", k: "kc", l: "l1|i", o: "o0", q: "q9g",
  s: "s5$z", t: "t7+", u: "uv", v: "vu", x: "x", y: "y", z: "z2s",
};
const SYMBOLS = "@^$!|+#(<";

/** Lower case, no accents, lookalike letters swapped for Latin ones. Leaves digits and symbols for the matcher. */
function plain(text: string) {
  const decomposed = text.normalize("NFKD").replace(/\p{M}+/gu, "");
  let out = "";
  for (const char of decomposed) {
    const lower = char.toLowerCase();
    out += LOOKALIKES[lower] ?? LOOKALIKES[char] ?? lower;
  }
  return out;
}

/** The name with everything but letters, digits and the symbols that can stand for letters removed. */
function squash(text: string) {
  return [...plain(text)].filter(char => /[a-z0-9]/.test(char) || SYMBOLS.includes(char)).join("");
}

/** Parts of the name: split at separators and at lower-to-upper case changes, before anything is lower-cased. */
function parts(name: string) {
  const spaced = name.normalize("NFKC").replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2");
  return spaced.split(/[\s_\-.,:;'"/\\~`=?&%*]+/).map(squash).filter(Boolean);
}

interface Rule { word: string; mode: "anywhere" | "whole" | "prefix"; pattern: RegExp }

function escapeClass(chars: string) {
  return chars.replace(/[\\\]^-]/g, "\\$&");
}

function wordPattern(word: string) {
  // Each letter may repeat ("fuuuck") and may be written as a digit or symbol.
  return [...word].map(char => `[${escapeClass(LETTER_FORMS[char] ?? char)}]+`).join("");
}

export function parseRule(entry: string): Rule | null {
  const trimmed = entry.trim().toLowerCase();
  let mode: Rule["mode"] = "anywhere";
  let word = trimmed;
  if (word.startsWith("=")) { mode = "whole"; word = word.slice(1); }
  else if (word.startsWith("*") && word.endsWith("*")) word = word.slice(1, -1);
  else if (word.endsWith("*")) { mode = "prefix"; word = word.slice(0, -1); }
  word = squash(word);
  if (word.length < 2 || word.length > 40 || !/^[a-z0-9]+$/.test(word)) return null;
  const body = wordPattern(word);
  const pattern = new RegExp(mode === "whole" ? `^${body}$` : mode === "prefix" ? `^${body}` : body);
  return { word, mode, pattern };
}

function readList(key: string, fallback: string[]): string[] {
  try {
    const value = JSON.parse(metadata.get(key) ?? "null");
    if (Array.isArray(value)) return value.filter(entry => typeof entry === "string");
  } catch { /* fall back to the defaults */ }
  return fallback;
}

let cache: { version: string; rules: Rule[]; allowed: string[] } | null = null;

function lists() {
  const blocked = readList(BLOCKED_KEY, [...DEFAULT_SEVERE, ...DEFAULT_MILD]);
  const allowed = readList(ALLOWED_KEY, DEFAULT_ALLOWED);
  const version = JSON.stringify([blocked, allowed]);
  if (cache?.version !== version) {
    cache = {
      version,
      rules: blocked.map(parseRule).filter((rule): rule is Rule => rule !== null),
      allowed: allowed.map(word => squash(word)).filter(word => word.length >= 2).sort((a, b) => b.length - a.length),
    };
  }
  return cache;
}

function withoutAllowed(text: string, allowed: string[]) {
  let out = text;
  for (const word of allowed) out = out.split(word).join(" ");
  return out;
}

/** The rest of the name from the start of each part, leaving out parts where an allowed word starts. */
function partStarts(split: string[], allowed: string[]) {
  return split.map((_, index) => split.slice(index).join("")).filter(rest => !allowed.some(word => rest.startsWith(word)));
}

// The patterns slow down with the cube of the length, so a name of thousands of letters would hold up the server.
const MAX_CHECKED = 50;

/** The blocked word a name matches, or null. Only for admin tools: users only ever see NAME_NOT_ALLOWED. */
export function blockedWord(fullName: string): string | null {
  const name = fullName.slice(0, MAX_CHECKED);
  const { rules, allowed } = lists();
  const whole = withoutAllowed(squash(name), allowed).split(" ").filter(Boolean);
  const split = parts(name);
  const starts = partStarts(split, allowed);
  const pieces = split.flatMap(part => withoutAllowed(part, allowed).split(" ")).filter(Boolean);
  // The squashed whole name also counts as one part, so "f_u_c_k" and "a.s.s" are caught as whole words.
  const candidates = [...pieces, ...whole];
  for (const rule of rules) {
    const matches = rule.mode === "anywhere"
      ? whole.some(text => rule.pattern.test(text)) || starts.some(rest => rest.search(rule.pattern) === 0)
      : candidates.some(part => rule.pattern.test(part));
    if (matches) return rule.word;
  }
  return null;
}

export function usernameAllowed(name: string) {
  return name.length <= MAX_CHECKED && blockedWord(name) === null;
}

export interface FilterLists { blocked: string[]; allowed: string[]; edited: boolean }

export function filterLists(): FilterLists {
  return {
    blocked: readList(BLOCKED_KEY, [...DEFAULT_SEVERE, ...DEFAULT_MILD]),
    allowed: readList(ALLOWED_KEY, DEFAULT_ALLOWED),
    edited: metadata.get(BLOCKED_KEY) !== undefined || metadata.get(ALLOWED_KEY) !== undefined,
  };
}

/** Replaces the lists. Returns the entries that couldn't be read, which are left out. */
export function setFilterLists(blocked: unknown, allowed: unknown): { rejected: string[] } | { error: string } {
  if (!Array.isArray(blocked) || !Array.isArray(allowed) || blocked.length > 2000 || allowed.length > 2000) {
    return { error: "Send two lists of words." };
  }
  const rejected: string[] = [];
  const keepBlocked = [...new Set(blocked.filter((entry): entry is string => typeof entry === "string").map(entry => entry.trim().toLowerCase()).filter(Boolean))]
    .filter(entry => parseRule(entry) !== null || (rejected.push(entry), false));
  const keepAllowed = [...new Set(allowed.filter((entry): entry is string => typeof entry === "string").map(entry => entry.trim().toLowerCase()).filter(Boolean))]
    .filter(entry => squash(entry).length >= 2 || (rejected.push(entry), false));
  metadata.set(BLOCKED_KEY, JSON.stringify(keepBlocked));
  metadata.set(ALLOWED_KEY, JSON.stringify(keepAllowed));
  return { rejected };
}
