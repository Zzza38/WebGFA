import nodemailer from "nodemailer";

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

export async function sendSignupCode(settings: MailSettings, recipient: string, username: string, code: string) {
  const subject = code + " is your WebGFA code";
  await getTransport().sendMail({ from: settings.email, to: { name: "", address: recipient }, subject,
    text: "Enter " + code + " to finish creating the WebGFA account " + username + ".\n\n" +
      "The code works for 15 minutes. If you didn't sign up, you can ignore this email." });
}

export async function sendEmailChangeCode(settings: MailSettings, recipient: string, username: string, code: string) {
  const subject = code + " is your WebGFA email change code";
  await getTransport().sendMail({ from: settings.email, to: { name: "", address: recipient }, subject,
    text: "Enter " + code + " to make this the email for the WebGFA account " + username + ".\n\n" +
      "The code works for 15 minutes. If you didn't ask for this, you can ignore this email." });
}

export async function sendEmailChangedNotice(settings: MailSettings, recipient: string, username: string, newEmail: string) {
  await getTransport().sendMail({ from: settings.email, to: { name: "", address: recipient },
    subject: "Your WebGFA email was changed",
    text: "The email for the WebGFA account " + username + " was changed to " + newEmail + ".\n\n" +
      "If you didn't do this, contact the site owner." });
}

export async function sendAccountLink(settings: MailSettings, recipient: string, username: string, purpose: "create" | "reset", token: string) {
  const transport = getTransport();
  const link = new URL("/account/" + purpose + "/", settings.url);
  if (!["http:", "https:"].includes(link.protocol)) throw new Error("Invalid site URL");
  link.searchParams.set("username", username);
  link.searchParams.set(purpose === "create" ? "creationID" : "resetID", token);
  const subject = purpose === "create" ? "Finish creating your WebGFA account" : "Reset your WebGFA password";
  await transport.sendMail({ from: settings.email, to: { name: "", address: recipient }, subject,
    text: subject + " for " + username + " using this link:\n\n" + link.href + "\n\nIf you didn't request this, you can ignore this email." });
}
