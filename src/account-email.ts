import nodemailer from "nodemailer";
import { Resolver } from "node:dns/promises";
import path from "node:path";
import { domainToASCII, fileURLToPath } from "node:url";

interface MailDns {
  resolveMx(domain: string): Promise<{ exchange: string; priority: number }[]>;
  resolve4(domain: string): Promise<string[]>;
  resolve6(domain: string): Promise<string[]>;
}

const resolver = new Resolver({ timeout: 3000, tries: 2 });
const deliverableCache = new Map<string, { ok: boolean; expires: number }>();
const missing = (error: unknown) => ["ENOTFOUND", "ENODATA"].includes((error as NodeJS.ErrnoException)?.code ?? "");

// Checks the address before any mail goes out: the shape has to be a real mailbox, and the domain has to
// publish MX records (or an A/AAAA record, which mail servers fall back to). A "null MX" means the domain
// says it takes no mail. DNS outages and timeouts let the address through, so a slow resolver never blocks signups.
export async function emailDeliverable(address: string, dns: MailDns = resolver) {
  if (address.length > 254 || !/^[^\s@,;<>:"()\\[\]]+@[^\s@,;<>:"()\\[\]]+$/.test(address)) return false;
  const at = address.lastIndexOf("@");
  const local = address.slice(0, at);
  if (local.length > 64 || local.startsWith(".") || local.endsWith(".") || local.includes("..")) return false;
  const domain = domainToASCII(address.slice(at + 1).toLowerCase().replace(/\.$/, ""));
  const labels = domain.split(".");
  if (!domain || domain.length > 253 || labels.length < 2) return false;
  if (!labels.every(label => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return false;
  if (!/^([a-z]{2,63}|xn--[a-z0-9-]{1,59})$/.test(labels.at(-1)!)) return false;

  const cache = dns === resolver ? deliverableCache : new Map<string, { ok: boolean; expires: number }>();
  const cached = cache.get(domain);
  if (cached && cached.expires > Date.now()) return cached.ok;
  let ok = true;
  try {
    const records = await dns.resolveMx(domain);
    ok = records.some(record => record.exchange && record.exchange !== ".");
  } catch (error) {
    if (!missing(error)) return true;
    const found = await Promise.allSettled([dns.resolve4(domain), dns.resolve6(domain)]);
    ok = found.some(result => result.status === "fulfilled" && result.value.length > 0);
    if (!ok && found.some(result => result.status === "rejected" && !missing(result.reason))) return true;
  }
  if (cache.size > 5000) cache.clear();
  cache.set(domain, { ok, expires: Date.now() + 10 * 60 * 1000 });
  return ok;
}

export class UndeliverableEmailError extends Error {}

// The logo rides along as an inline attachment instead of a link to the site, so it shows without the mail app
// fetching anything from a domain school filters may block, and without "load images" prompts.
const LOGO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../static/assets/media/images/webgfa-logo.png");
const LOGO_CID = "logo@webgfa";

interface MailSettings {
  enabled: boolean;
  emailEnabled: boolean;
  email: string;
  url: string;
}

export function emailAvailable(settings: MailSettings) {
  return Boolean(settings.enabled && settings.emailEnabled && process.env.SMTP_URL && settings.email && settings.url);
}

let transport: ReturnType<typeof nodemailer.createTransport>;
function getTransport() {
  const endpoint = new URL(process.env.SMTP_URL!);
  if (!["smtp:", "smtps:"].includes(endpoint.protocol)) throw new Error("Invalid SMTP protocol");
  return transport ??= nodemailer.createTransport({
    host: endpoint.hostname,
    port: Number(endpoint.port || (endpoint.protocol === "smtps:" ? 465 : 587)),
    secure: endpoint.protocol === "smtps:",
    requireTLS: endpoint.protocol === "smtp:" && !["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname),
    auth: endpoint.username ? { user: decodeURIComponent(endpoint.username), pass: decodeURIComponent(endpoint.password) } : undefined,
  });
}

// Spam filters distrust mail that is only a code or a bare link from an address with no name, so every message
// has a sender name, says who it's for and why it was sent, and comes as both plain text and simple HTML (just the
// logo, no tracking, and link text that is the link itself).
interface Message {
  subject: string;
  preheader: string;
  intro: string;
  code?: string;
  link?: string;
  outro: string;
  // Leaves the site's address out of the signature and footer, so mail apps have nothing to turn into a link.
  noSiteAddress?: boolean;
}

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

function render(settings: MailSettings, message: Message) {
  const site = new URL(settings.url);
  const footer = "You got this email because this address was entered on " + (message.noSiteAddress ? "WebGFA" : site.host) + ". WebGFA never asks for your password by email.";
  const text = [
    message.intro,
    message.code ? "Your code: " + message.code : "",
    message.link ?? "",
    message.outro,
    "-- \nWebGFA" + (message.noSiteAddress ? "" : " (" + site.origin + ")") + "\n" + footer,
  ].filter(Boolean).join("\n\n");

  const paragraph = (body: string) => `<p style="margin:0 0 16px">${body}</p>`;
  const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(message.subject)}</title></head>
<body style="margin:0;padding:24px;background:#f4f5f7;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;color:#1d2129">
<div style="display:none;max-height:0;overflow:hidden">${escapeHtml(message.preheader)}</div>
<div style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:8px;padding:28px">
<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 20px"><tr>
<td style="padding-right:12px;vertical-align:middle"><img src="cid:${LOGO_CID}" width="40" height="40" alt="WebGFA logo" style="display:block;border:0"></td>
<td style="font-size:20px;font-weight:bold;vertical-align:middle">WebGFA</td>
</tr></table>
${paragraph(escapeHtml(message.intro))}
${message.code ? `<p style="margin:0 0 16px;font-size:30px;font-weight:bold;letter-spacing:6px">${escapeHtml(message.code)}</p>` : ""}
${message.link ? paragraph(`<a href="${escapeHtml(message.link)}" style="color:#1a56db;word-break:break-all">${escapeHtml(message.link)}</a>`) : ""}
${paragraph(escapeHtml(message.outro))}
<p style="margin:24px 0 0;font-size:13px;color:#5f6673">${escapeHtml(footer)}</p>
</div>
</body>
</html>`;

  return {
    from: { name: "WebGFA", address: settings.email },
    to: "",
    subject: message.subject,
    text,
    html,
    attachments: [{ filename: "webgfa-logo.png", path: LOGO, cid: LOGO_CID, contentDisposition: "inline" as const }],
    headers: { "Auto-Submitted": "auto-generated", "X-Auto-Response-Suppress": "All" },
  };
}

async function send(settings: MailSettings, recipient: string, message: Message) {
  if (!(await emailDeliverable(recipient))) throw new UndeliverableEmailError("Email address can't receive mail");
  await getTransport().sendMail({ ...render(settings, message), to: recipient });
}

export async function sendSignupCode(settings: MailSettings, recipient: string, username: string, code: string) {
  await send(settings, recipient, {
    subject: code + " is your WebGFA sign-up code",
    preheader: "Use this code to finish creating your account.",
    intro: "Hi " + username + ", enter this code on WebGFA to finish creating your account.",
    code,
    outro: "The code works for 15 minutes. If you didn't sign up for WebGFA, you can ignore this email and no account will be made.",
  });
}

export async function sendEmailChangeCode(settings: MailSettings, recipient: string, username: string, code: string) {
  await send(settings, recipient, {
    subject: code + " is your WebGFA email change code",
    preheader: "Use this code to confirm your new email.",
    intro: "Hi " + username + ", enter this code on WebGFA to use this email address for your account.",
    code,
    outro: "The code works for 15 minutes. If you didn't ask for this, you can ignore this email and nothing will change.",
  });
}

// No link on purpose: school filters block the site's own domain, so the code is typed on whatever page they reached.
export async function sendPasswordResetCode(settings: MailSettings, recipient: string, username: string, code: string) {
  await send(settings, recipient, {
    subject: "Your WebGFA password reset code",
    preheader: "Use this code to choose a new password.",
    intro: "Hi " + username + ", enter this code on the WebGFA account page to choose a new password. Your username is " + username + ".",
    code,
    outro: "The code works for 15 minutes. If you didn't ask to reset your password, you can ignore this email and your password stays the same.",
    noSiteAddress: true,
  });
}

export async function sendEmailChangedNotice(settings: MailSettings, recipient: string, username: string, newEmail: string) {
  await send(settings, recipient, {
    subject: "Your WebGFA email was changed",
    preheader: "Your account now uses a different email address.",
    intro: "Hi " + username + ", the email for your WebGFA account was changed to " + newEmail + ".",
    outro: "If you made this change, you don't need to do anything. If you didn't, contact the site owner.",
  });
}

export async function sendAccountLink(settings: MailSettings, recipient: string, username: string, purpose: "create" | "reset", token: string) {
  const link = new URL("/account/" + purpose + "/", settings.url);
  if (!["http:", "https:"].includes(link.protocol)) throw new Error("Invalid site URL");
  link.searchParams.set("username", username);
  link.searchParams.set(purpose === "create" ? "creationID" : "resetID", token);
  const create = purpose === "create";
  await send(settings, recipient, {
    subject: create ? "Finish creating your WebGFA account" : "Reset your WebGFA password",
    preheader: create ? "One more step to finish your account." : "Use this link to choose a new password.",
    intro: "Hi " + username + ", " + (create
      ? "open this link to finish creating your WebGFA account."
      : "open this link to choose a new password for your WebGFA account."),
    link: link.href,
    outro: create
      ? "If you didn't ask for a WebGFA account, you can ignore this email."
      : "If you didn't ask to reset your password, you can ignore this email and your password stays the same.",
  });
}

export async function sendQuasarCode(settings: MailSettings, recipient: string, username: string, code: string) {
  await send(settings, recipient, {
    subject: "Verify your email for Quasar",
    preheader: "Confirm access to your Quasar account from WebGFA.",
    intro: "Enter this code in Quasar only if you want the WebGFA account " + username + " to access your Quasar data.",
    code,
    outro: "This code expires in 15 minutes. Never share it. If you didn't start this, ignore this message.",
    noSiteAddress: true,
  });
}
