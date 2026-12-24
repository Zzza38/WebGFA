import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Ads in game pages. Many hosted games are mirror copies that load an ad SDK, sometimes from sketchy
// third-party sites, and that code would run on WebGFA's own origin. Every game page gets the client in
// static/assets/js/ad-shield.js inlined first in <head>, and script tags the HTML names on these hosts
// are swapped for a call that installs the matching SDK stub in the same spot.
//
// kind names the SDK stub the client installs instead (see ad-shield.js); null just blocks.
// Hosts are matched against the URL's hostname, paths against its pathname. Game files hosted on the
// same networks (html5.gamedistribution.com, html5.gamemonetize.co, files.crazygames.com) are not ads
// and stay allowed.
const RULES: { host: string; path?: string; kind: string | null }[] = [
  { host: String.raw`(^|\.)googlesyndication\.com$`, path: String.raw`adsbygoogle|show_ads`, kind: "adsense" },
  { host: String.raw`(^|\.)api\.gamedistribution\.com$`, kind: "gd" },
  { host: String.raw`(^|\.)api\.gamemonetize\.com$`, kind: "gamemonetize" },
  { host: String.raw`^game-cdn\.poki\.com$`, path: String.raw`^/scripts/`, kind: "poki" },
  { host: String.raw`^sdk\.crazygames\.com$`, kind: "crazygames" },
  { host: String.raw`^sites\.google\.com$`, path: String.raw`^/site/fg5656tghe12`, kind: null },
  {
    host: String.raw`(^|\.)(doubleclick\.net|googlesyndication\.com|googleadservices\.com|googletagservices\.com|adservice\.google\.[a-z.]+|imasdk\.googleapis\.com|amazon-adsystem\.com|adnxs\.com|adinplay\.com|applixir\.com|adsterra\.com|popads\.net|propellerads\.com|a-ads\.com|poki\.io|lablockedgames\.com|imadejptr\.com)$`,
    kind: null,
  },
];
const compiled = RULES.map(rule => ({ host: new RegExp(rule.host, "i"), path: rule.path ? new RegExp(rule.path, "i") : null }));

function isAd(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw.startsWith("//") ? "https:" + raw : raw);
  } catch {
    return false;
  }
  return compiled.some(rule => rule.host.test(url.hostname) && (!rule.path || rule.path.test(url.pathname)));
}

const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.resolve(here, "../static/assets/js/ad-shield.js"), "utf8");
if (source.split("__AD_RULES__").length !== 2) throw new Error("ad-shield.js must contain __AD_RULES__ exactly once");
const inline = `<script>${source.replace("__AD_RULES__", JSON.stringify(RULES)).replace(/<\//g, "<\\/")}</script>`;

const scriptTag = /<script\b[^>]*?\bsrc\s*=\s*(["']?)((?:https?:)?\/\/[^"'\s>]+)\1[^>]*>\s*<\/script\s*>/gi;
const iframeSrc = /(<iframe\b[^>]*?\bsrc\s*=\s*)(["']?)((?:https?:)?\/\/[^"'\s>]+)\2/gi;

/** True when the HTML names an ad script or frame that shieldGamePage would swap out. */
export function namesAds(html: string): boolean {
  for (const match of html.matchAll(scriptTag)) if (isAd(match[2])) return true;
  for (const match of html.matchAll(iframeSrc)) if (isAd(match[3])) return true;
  return false;
}

/** Puts the ad shield first in a game page and swaps out the ad scripts and frames its HTML names. */
export function shieldGamePage(html: string): string {
  html = html
    .replace(scriptTag, (tag, _quote, url: string) =>
      isAd(url) ? `<script>window.__webgfaAdShield&&window.__webgfaAdShield.blocked(${JSON.stringify(url).replace(/<\//g, "<\\/")})</script>` : tag)
    .replace(iframeSrc, (match, start: string, quote: string, url: string) => (isAd(url) ? `${start}${quote}about:blank${quote}` : match));
  // Right after <head> (or <html>, or the doctype) so it runs before any of the page's own scripts,
  // without pushing a doctype off the first line and the page into quirks mode.
  const anchor = /<head\b[^>]*>/i.exec(html) ?? /<html\b[^>]*>/i.exec(html) ?? /^\s*<!doctype[^>]*>/i.exec(html);
  const at = anchor ? anchor.index + anchor[0].length : 0;
  return html.slice(0, at) + inline + html.slice(at);
}
