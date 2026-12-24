import { generateUID, SESSION_COOKIE } from "./session-cookie.js";
import { intervalReport, validTimeZone } from "./player-analytics.js";
import { selfplayReport } from "./selfplay-stats.js";
import { p2pDisabled } from "./p2p-switch.js";
import { MAX_SELFPLAY_CORES, selfplayCoreLimits, selfplayAccounts, selfplayDefaultOn, selfplayDisabled, selfplayCores, selfplayOptedOut, setSelfplayCores, setSelfplayOptOut } from "./selfplay-optout.js";
import { accountTotals, handleInsights, isInsightsRoute } from "./admin-insights.js";
import { FastifyReply, FastifyRequest } from "fastify";
import { coinHistory, db, dropExpiredSignups, isTestAccount, markEmailVerified, pendingSignup, DbUser, PendingSignup, gamePopularity, messages, metadata, users } from "./database.js";
import { issueDebugTicket } from "./debug-report-links.js";
import { playerKey, refreshPopularityPeriods } from "./game-activity.js";
import { addGameReport, gameReports, reportReasons, resolveGameReport } from "./game-reports.js";
import { activeAnnouncements, allAnnouncements, endAnnouncement, postAnnouncement } from "./announcements.js";

import { createHash, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { setImmediate as nextTurn } from "node:timers/promises";
import { sendQuasarCode, emailAvailable, emailDeliverable, sendEmailChangeCode, sendEmailChangedNotice, sendPasswordResetCode, sendAccountLink, sendSignupCode } from "./account-email.js";
import path from "path";
import fs from "fs";

const apiDir = path.dirname(fileURLToPath(import.meta.url));
const apiStaticDir = path.resolve(apiDir, "../static");

const webgfaConfig = (
  await import(`../config.json`, { with: { type: "json" } })
).default;
import games, { gamesFor, gamesPayload } from "./catalog.js";
import { getArtworkBundle } from "./artwork.js";
import { allowedTools, inheritGuestTaste } from "./recommendation-api.js";
import { importLegacyBackup, legacyAccountBackup } from "./saves.js";
import { mergeGuestProgress } from "./leaderboards/index.js";
import { accountForOldName, checkNewUsername, chooseNewUsername, oldNameLoggedIn, renameAccount, renameRequired, renameRequiredAccounts, setRenameRequired } from "./account-rename.js";
import { NAME_NOT_ALLOWED, blockedWord, filterLists, setFilterLists, usernameAllowed } from "./username-filter.js";

/** Existing accounts the username filter catches, with the word each one matched. Admin only. */
function filterMatches() {
  return users.getUsernames().flatMap(username => {
    const word = blockedWord(username);
    return word ? [{ username, word }] : [];
  });
}

function isAdmin(user: DbUser | undefined) {
  return Boolean(user?.permissions?.split(",").some(role => role.trim() === "admin"));
}

function sendJsonWithEtag(
  request: FastifyRequest,
  reply: FastifyReply,
  json: string,
  etag: string,
  cacheControl: string,
) {
  reply.header("Cache-Control", cacheControl).header("ETag", etag);
  const inm = request.headers["if-none-match"];
  const bare = etag.startsWith("W/") ? etag.slice(2) : etag;
  if (typeof inm === "string" && (inm === etag || inm === bare || inm === `W/${bare}`)) {
    return reply.code(304).send();
  }
  return reply.type("application/json; charset=utf-8").send(json);
}

export function toolsPayload(admin: boolean): { json: string; version: string; etag: string } {
  const json = JSON.stringify({ base: allowedTools(admin) });
  const version = (admin ? "a-" : "u-") + createHash("sha256").update(json).digest("base64url").slice(0, 10);
  return { json, version, etag: `W/"t-${version}"` };
}

let popCache: Record<"admin" | "user", { at: number; json: string; etag: string } | null> = {
  admin: null,
  user: null,
};


const retiredMessageRoutes = new Set([
  "send-message", "edit-message", "delete-message", "get-messages", "updates",
  "admin-delete-message", "admin-edit-message", "admin-get-all-messages",
]);

interface SaveDataRequest {
  data: string | Record<string, any>;
}

function withoutWebGPTChats(value: unknown): unknown {
  if (typeof value === "string") {
    try { return withoutWebGPTChats(JSON.parse(value)); } catch { return value; }
  }
  if (!value || typeof value !== "object" || !("localStorage" in value)) return value;
  const storage = value.localStorage;
  if (!storage || typeof storage !== "object" || Array.isArray(storage)) return value;
  return { ...value, localStorage: Object.fromEntries(Object.entries(storage).filter(([key]) => !/^webgpt-/i.test(key))) };
}

interface CreateAccountRequest {
  username: string;
  password: string;
  creationID: string;
  updatedUsername?: string;
}

// Popup signups wait on a 6-digit email code, kept in creation_id (see pendingSignup in src/database.ts).
const signupCodeLifetime = 15 * 60 * 1000;
const signupMaxTries = 5;
const emailPattern = /^[^\s@,;<>:"()]+@[^\s@,;<>:"()]+\.[^\s@,;<>:"()]+$/;

function hashSession(sessionId: string) {
  return createHash("sha256").update(sessionId).digest("hex").slice(0, 24);
}

function pendingSignupId({ code, expires, tries, session }: PendingSignup) {
  return ["signup", code, expires, tries, session].join(":");
}

// Caps how many code emails one IP, email address or browser can trigger per hour.
const signupSends = new Map<string, number[]>();
function allowSignupSend(limits: [key: string, max: number][]) {
  const now = Date.now();
  if (signupSends.size > 10000) signupSends.clear();
  const recent = limits.map(([key]) => (signupSends.get(key) ?? []).filter(time => now - time < 60 * 60 * 1000));
  if (limits.some(([, max], i) => recent[i].length >= max)) return false;
  limits.forEach(([key], i) => signupSends.set(key, [...recent[i], now]));
  return true;
}

// Email changes wait on a code sent to the new address. They only live in memory, so a
// restart just means asking for a new code.
const pendingEmailChanges = new Map<string, { email: string; code: string; expires: number; tries: number }>();

// An email is free if nobody has it, or only an expired popup signup was holding it.
function emailTakenBy(email: string) {
  dropExpiredSignups({ email });
  return users.getByEmail(email);
}

function readCloak(username: string): { title: string; icon: string; updatedAt: number } | null {
  try {
    const cloak = JSON.parse(metadata.get("cloak:" + username) ?? "null");
    return cloak && typeof cloak.title === "string" && typeof cloak.icon === "string" && Number.isFinite(cloak.updatedAt) ? cloak : null;
  } catch {
    return null;
  }
}

// Password resets wait on a 6-digit code emailed to the account, typed back on the account page. Like email
// changes they only live in memory, keyed by the exact username, so a restart just means sending a new code.
const quasarCodes = new Map<string, { email: string; code: string; expires: number; tries: number }>();
const pendingPasswordResets = new Map<string, { code: string; expires: number; tries: number }>();
const lastResetSend = new Map<string, number>();
const resetResendGap = 60 * 1000;
const genericResetReply = "If that account has an email, we sent it a 6-digit code.";

// The reset form takes a username (any capitalization), an old name that still logs in, or the account's email.
function findResetAccount(login: unknown): DbUser | undefined {
  if (typeof login !== "string") return undefined;
  const value = login.trim();
  if (!value || value.length > 254) return undefined;
  return value.includes("@") ? users.getByEmail(value) : users.findByName(value) ?? accountForOldName(value);
}

function sameCode(typed: string, expected: string) {
  return /^\d{6}$/.test(typed) && timingSafeEqual(Buffer.from(typed), Buffer.from(expected));
}

interface ResetPasswordRequest {
  username: string;
  resetID: string;
  password: string;
}

interface LoginRequest {
  username: string;
  password: string;
}

export async function handleLogin(request: FastifyRequest, reply: FastifyReply) {
  reply.header("Cache-Control", "private, no-store");
  const { username: typed, password } = request.body as LoginRequest;

  // Usernames ignore capitalization at login ("sammy" logs into "Sammy"). Everything after uses the stored spelling.
  // An account that has to pick a new name also logs in with its old name, once, and that leads only to the rename screen.
  // Phone keyboards add a space after a word, so the name also works without the spaces around it. Exactly as typed
  // comes first: an older account can have an unusual name, or a longer one than sign-up allows now.
  const name = typeof typed === "string" ? typed.trim() : "";
  const named = typeof typed === "string" ? users.get(typed) ?? (name.length <= 50 ? users.findByName(name) : undefined) : undefined;
  const viaOldName = !named && typeof typed === "string" ? accountForOldName(typed) : undefined;
  const dbUser = named ?? viaOldName;
  if (!dbUser) return reply.code(403).send("User doesn't exist");
  const username = dbUser.username;
  if ((pendingSignup(dbUser)?.expires ?? Infinity) < Date.now()) return reply.code(403).send("User doesn't exist");
  if (dbUser.creation_id?.startsWith("signup:")) return reply.code(403).send("Finish verifying your email first.");
  if (dbUser.password === password) {
    // Set login cookies
    const uid =
      username === "guest" ? "GUEST-ACCOUNT-" + generateUID() : generateUID();
    users.setSessionId(username, uid);
    if (viaOldName) oldNameLoggedIn(typed);
    // Whatever this browser earned as a guest (recommendation history, leaderboard stats, plays, playtime) moves to the account.
    const previous = String(request.cookies.uid ?? "");
    if (username !== "guest" && previous.startsWith("GUEST-ACCOUNT-")) {
      try {
        inheritGuestTaste(previous, username);
      } catch (error) {
        console.error(`Login: couldn't move guest recommendations to ${username}:`, error);
      }
      mergeGuestProgress(previous, username);
    }
    // Only set cookie after DB write succeeds
    reply.cookie("uid", uid, SESSION_COOKIE);
    reply.header("X-WebGFA-Username", username);
    if (renameRequired(username)) reply.header("X-WebGFA-Rename", "/account/rename/");
    return reply.code(200).send("Login successful");
  }

  return reply.code(401).send("Invalid credentials");
}

export async function handleApiRequest(request: FastifyRequest, reply: FastifyReply) {
  try {
    // Extract 'service' from the URL
    let service = request.url.split("?")[0].split("/")[2];
    if (!service) return reply.code(400).send("Missing service parameter");
    // The handlers are looked up on plain objects, where "toString" and "constructor" exist too.
    if (service in Object.prototype) return reply.code(400).send("Invalid service / method for service");

    if (service === "webgpt") return reply.code(410).send({ error: "WebGPT is offline." });

    if (retiredMessageRoutes.has(service)) {
      return reply.code(410).send({ error: "Reload Messages to open the current chat.", url: "/tools/messages/" });
    }

    const sessionId = String(request.cookies.uid);
    const dbUser = sessionId.includes("GUEST-ACCOUNT")
      ? null
      : users.getBySessionId(sessionId);
    const sessionUser =
      dbUser?.username ||
      (sessionId.includes("GUEST-ACCOUNT") ? "guest" : null);

    if (service === "get-user" && request.method === "GET") {
      return reply.header("Cache-Control", "private, no-store").send({ user: sessionUser ?? "guest" });
    }
    const isPublicCatalogRequest = request.method === "GET" &&
      ["getGames", "getTools", "getPopGames", "artwork", "announcements", "reload-signal", "game-report-reasons"].includes(service);
    if (!sessionUser && !isPublicCatalogRequest) {
      return reply.code(401).send("User does not exist");
    }
    const user = sessionUser ?? "guest";

    // Helper to get current user data (refreshes on each call)
    const getCurrentUser = (): DbUser | undefined =>
      user === "guest" ? undefined : users.get(user);

    reply.statusCode = 200;
    if (request.method === "GET" && isInsightsRoute(service)) {
      if (!getCurrentUser()?.permissions?.split(",").some(role => role.trim() === "admin"))
        return reply.code(403).send({ error: "Admin access required" });
      return handleInsights(service, request.query, reply);
    }
    // Handlers in postHandler that also answer GET: the reload signal pages poll, and the admin site controls read.
    const readableByGet = new Set(["reload-signal", "admin-site-controls", "admin-username-filter"]);
    const postHandler = {
      logout: async () => {
        // Clear session cookie
        reply.clearCookie("uid");
        if (user !== "guest") {
          users.endSession(user, sessionId);
        }
        reply.redirect("/login");
      },
      "save-data": async () => {
        const body = request.body as SaveDataRequest;

        // Validate data exists
        if (!body.data) return reply.code(400).send("Missing data");

        // Size limit check (10MB)
        let dataStr: string;
        try {
          dataStr = JSON.stringify(withoutWebGPTChats(body.data));
          if (Buffer.byteLength(dataStr) > 10 * 1024 * 1024) {
            return reply.code(413).send("Save data too large (max 10MB)");
          }
        } catch (error) {
          return reply
            .code(400)
            .send(
              "Invalid data format (circular reference or non-serializable)",
            );
        }

        if (user === "guest")
          return reply.code(403).send("Forbidden for guests");

        users.setSaveData(user, dataStr);
        importLegacyBackup(user, dataStr);
        reply.send({ success: true });
      },
      "request-account-creation": async () => {
        const settings = webgfaConfig.features.login;
        if (!emailAvailable(settings)) return reply.code(503).send("Account email is unavailable.");
        const { username, email } = (request.body ?? {}) as Record<string, unknown>;
        if (typeof username !== "string" || !/^[a-zA-Z0-9_-]{1,50}$/.test(username) ||
            typeof email !== "string" || email.length > 254 || !/^[^\s@,;<>:"()]+@[^\s@,;<>:"()]+\.[^\s@,;<>:"()]+$/.test(email)) {
          return reply.code(400).send("Invalid username or email.");
        }
        if (!(await emailDeliverable(email))) return reply.code(400).send("That email can't get mail. Check the spelling.");
        const check = checkNewUsername(username);
        if (!check.ok) return reply.code(check.status).send(check.error);
        if (emailTakenBy(email)) return reply.code(409).send("Username or email already in use.");
        const ip = String(request.headers["cf-connecting-ip"] ?? request.ip);
        if (!allowSignupSend([["ip:" + ip, 30], ["email:" + email.toLowerCase(), 5], ["session:" + hashSession(sessionId), 5]])) {
          return reply.code(429).send("That's a lot of emails. Wait a few minutes and try again.");
        }
        const token = randomUUID();
        users.create({ username, password: randomUUID(), email, creation_id: token });
        try {
          await sendAccountLink(settings, email, username, "create", token);
        } catch {
          if (users.get(username)?.creation_id === token) users.delete(username);
          return reply.code(503).send("Account email could not be sent.");
        }
        return reply.send("Account creation email sent.");
      },
      "quick-signup": async () => {
        const settings = webgfaConfig.features.login;
        if (!emailAvailable(settings)) return reply.code(503).send("Account email is unavailable.");
        if (user !== "guest") return reply.code(409).send("You're already logged in.");
        const { username, email, password } = (request.body ?? {}) as Record<string, unknown>;
        if (typeof username !== "string" || !/^[a-zA-Z0-9_-]{3,30}$/.test(username)) {
          return reply.code(400).send("Usernames are 3 to 30 letters, numbers, dashes or underscores.");
        }
        if (!usernameAllowed(username)) return reply.code(400).send(NAME_NOT_ALLOWED);
        if (typeof email !== "string" || email.length > 254 || !emailPattern.test(email)) {
          return reply.code(400).send("That email doesn't look right.");
        }
        if (typeof password !== "string" || password.length < 6 || password.length > 100) {
          return reply.code(400).send("Passwords need 6 to 100 characters.");
        }
        if (!(await emailDeliverable(email))) return reply.code(400).send("That email can't get mail. Check the spelling.");

        const now = Date.now();
        const session = hashSession(sessionId);
        // Throw out expired pending signups so they don't hold a name or email forever.
        dropExpiredSignups({ name: username, email }, now);
        const byName = users.findByName(username);
        const byEmail = users.getByEmail(email);
        const ownPending = (account: DbUser | undefined) => pendingSignup(account)?.session === session;
        if (pendingSignup(byName) && !ownPending(byName)) {
          return reply.code(409).send("Someone is signing up with that username right now. Pick another one.");
        }
        // This browser's own waiting signup may change its capitals. Old names kept for accounts that still have to pick a new one are refused.
        const check = checkNewUsername(username, ownPending(byName) ? byName?.username : undefined);
        if (!check.ok) return reply.code(check.status).send(check.error);
        if (byEmail && byEmail.username !== byName?.username) {
          if (!pendingSignup(byEmail)) return reply.code(409).send("That email already has an account. Log in instead.");
          if (!ownPending(byEmail)) return reply.code(409).send("That email is already waiting on a code. Check the inbox or try again in 15 minutes.");
        }

        const ip = String(request.headers["cf-connecting-ip"] ?? request.ip);
        if (!allowSignupSend([["ip:" + ip, 30], ["email:" + email.toLowerCase(), 5], ["session:" + session, 5]])) {
          return reply.code(429).send("That's a lot of codes. Wait a few minutes and try again.");
        }

        const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
        const creationId = pendingSignupId({ code, expires: now + signupCodeLifetime, tries: 0, session });
        db.transaction(() => {
          // Replaces this browser's own earlier signup. Every check has passed, so its code isn't lost for nothing.
          for (const own of [byName, byEmail]) if (own) users.delete(own.username);
          users.create({ username, password, email, creation_id: creationId });
        }).immediate();
        try {
          await sendSignupCode(settings, email, username, code);
        } catch {
          if (users.get(username)?.creation_id === creationId) users.delete(username);
          return reply.code(503).send("The code email couldn't be sent. Try again in a bit.");
        }
        return reply.send({ sent: true });
      },
      "verify-signup": async () => {
        if (user !== "guest") return reply.code(409).send("You're already logged in.");
        const { username, code } = (request.body ?? {}) as Record<string, unknown>;
        if (typeof username !== "string" || typeof code !== "string") return reply.code(400).send("Enter the 6-digit code.");
        const account = users.get(username);
        const pending = pendingSignup(account);
        if (!account || !pending || pending.session !== hashSession(sessionId)) {
          return reply.code(404).send("That signup isn't waiting anymore. Start again.");
        }
        if (pending.expires < Date.now()) {
          users.delete(username);
          return reply.code(410).send("That code expired. Start again.");
        }
        if (code.replace(/\s/g, "") !== pending.code) {
          const tries = pending.tries + 1;
          if (tries >= signupMaxTries) {
            users.delete(username);
            return reply.code(429).send("Too many wrong codes. Start again.");
          }
          users.setCreationId(username, pendingSignupId({ ...pending, tries }));
          const left = signupMaxTries - tries;
          return reply.code(400).send(`Wrong code. ${left} ${left === 1 ? "try" : "tries"} left.`);
        }

        const initialCoins = webgfaConfig.features?.openai?.coinAllocation?.initial ?? 100;
        const newSessionId = randomUUID();
        db.transaction(() => {
          users.update({
            ...account,
            permissions: "",
            session_id: newSessionId,
            creation_date: new Date().toISOString(),
            creation_id: null,
            coins: initialCoins,
          });
          if (account.email) markEmailVerified(username, account.email);
          inheritGuestTaste(sessionId, username);
          mergeGuestProgress(sessionId, username);
          coinHistory.add({
            username,
            timestamp: new Date().toISOString(),
            amount: initialCoins,
            reason: "Initial allocation",
            balance: initialCoins,
          });
        }).immediate();
        reply.cookie("uid", newSessionId, SESSION_COOKIE);
        return reply.send("Account Created!");
      },
      "create-account": async () => {
        const body = request.body as CreateAccountRequest;
        let { username, password, creationID, updatedUsername } = body;

        // Validate required fields
        if (!username || !password || !creationID) {
          return reply.code(400).send("Missing required fields");
        }

        // Type validation
        if (
          typeof username !== "string" ||
          typeof password !== "string" ||
          typeof creationID !== "string"
        ) {
          return reply.code(400).send("Invalid field types");
        }

        // Length validation
        if (username.length > 50 || password.length > 100) {
          return reply.code(400).send("Username or password too long");
        }

        // Username format (alphanumeric + underscore/dash)
        if (!/^[a-zA-Z0-9_-]+$/.test(username)) {
          return reply.code(400).send("Invalid username format");
        }
        if (!usernameAllowed(username)) return reply.code(400).send(NAME_NOT_ALLOWED);

        const existingUser = users.get(username);
        if (!existingUser) {
          return reply
            .code(404)
            .send(
              "User does not exist. Please request account creation first.",
            );
        }

        const currentUser = getCurrentUser();
        if (
          existingUser.creation_id !== creationID &&
          !currentUser?.permissions?.includes("admin")
        ) {
          return reply
            .code(403)
            .send(
              "The specified username either does not have a creationID specified or the creationID is wrong.",
            );
        }

        const oldEmail = existingUser.email;

        if (updatedUsername) {
          if (typeof updatedUsername !== "string") {
            return reply.code(400).send("Invalid updatedUsername type");
          }
          if (updatedUsername === username) return reply.code(409).send("Account with this username already exists.");
          const check = checkNewUsername(updatedUsername, username);
          if (!check.ok) return reply.code(check.status).send(check.error);
        }
        // Allocate initial coins
        const initialCoins =
          webgfaConfig.features?.openai?.coinAllocation?.initial ?? 100;

        const newSessionId = randomUUID();
        db.transaction(() => {
          if (updatedUsername) {
            users.delete(username);
            username = updatedUsername;
          }
          // Create or update the user
          if (users.exists(username)) {
            const u = users.get(username)!;
            users.update({
              ...u,
              permissions: "",
              password: password,
              session_id: newSessionId,
              email: oldEmail || null,
              creation_date: new Date().toISOString(),
              creation_id: null,
              coins: initialCoins,
            });
            users.setSaveData(username, "{}");
          } else {
            users.create({
              username,
              password,
              permissions: "",
              session_id: newSessionId,
              email: oldEmail || null,
              creation_date: new Date().toISOString(),
              coins: initialCoins,
            });
          }

          if (!currentUser && user === "guest") {
            inheritGuestTaste(sessionId, username);
            mergeGuestProgress(sessionId, username);
          }
          // Add initial coin history
          coinHistory.add({
            username,
            timestamp: new Date().toISOString(),
            amount: initialCoins,
            reason: "Initial allocation",
            balance: initialCoins,
          });
        }).immediate();

        if (!currentUser?.permissions?.includes("admin"))
          reply.cookie("uid", newSessionId, SESSION_COOKIE);
        return reply.code(200).send("Account Created!");
      },
      "request-email-change": async () => {
        const settings = webgfaConfig.features.login;
        if (!emailAvailable(settings)) return reply.code(503).send("Account email is unavailable.");
        const account = getCurrentUser();
        if (!account) return reply.code(403).send("Log in to change your email.");
        const { email } = (request.body ?? {}) as Record<string, unknown>;
        if (typeof email !== "string" || email.length > 254 || !emailPattern.test(email.trim())) {
          return reply.code(400).send("That email doesn't look right.");
        }
        const newEmail = email.trim();
        if (!(await emailDeliverable(newEmail))) return reply.code(400).send("That email can't get mail. Check the spelling.");
        if (account.email?.toLowerCase() === newEmail.toLowerCase()) return reply.code(400).send("That's already your email.");
        const holder = emailTakenBy(newEmail);
        if (holder && holder.username !== account.username) return reply.code(409).send("Another account already uses that email.");

        const ip = String(request.headers["cf-connecting-ip"] ?? request.ip);
        if (!allowSignupSend([["ip:" + ip, 30], ["email:" + newEmail.toLowerCase(), 5], ["user:" + account.username, 5]])) {
          return reply.code(429).send("That's a lot of codes. Wait a few minutes and try again.");
        }
        const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
        try {
          await sendEmailChangeCode(settings, newEmail, account.username, code);
        } catch {
          return reply.code(503).send("The code email couldn't be sent. Try again in a bit.");
        }
        pendingEmailChanges.set(account.username, { email: newEmail, code, expires: Date.now() + signupCodeLifetime, tries: 0 });
        return reply.send({ sent: true });
      },
      "confirm-email-change": async () => {
        const account = getCurrentUser();
        if (!account) return reply.code(403).send("Log in to change your email.");
        const { code } = (request.body ?? {}) as Record<string, unknown>;
        const pending = pendingEmailChanges.get(account.username);
        if (!pending || pending.expires < Date.now()) {
          pendingEmailChanges.delete(account.username);
          return reply.code(410).send("That code expired. Send a new one.");
        }
        if (typeof code !== "string" || code.replace(/\s/g, "") !== pending.code) {
          pending.tries += 1;
          if (pending.tries >= signupMaxTries) {
            pendingEmailChanges.delete(account.username);
            return reply.code(429).send("Too many wrong codes. Send a new one.");
          }
          const left = signupMaxTries - pending.tries;
          return reply.code(400).send(`Wrong code. ${left} ${left === 1 ? "try" : "tries"} left.`);
        }
        const holder = emailTakenBy(pending.email);
        if (holder && holder.username !== account.username) {
          pendingEmailChanges.delete(account.username);
          return reply.code(409).send("Another account took that email in the meantime.");
        }
        pendingEmailChanges.delete(account.username);
        pendingPasswordResets.delete(account.username);
        users.setEmail(account.username, pending.email);
        markEmailVerified(account.username, pending.email);
        // Tell the old address, in case someone else made the change.
        if (account.email && emailPattern.test(account.email)) {
          sendEmailChangedNotice(webgfaConfig.features.login, account.email, account.username, pending.email)
            .catch(error => request.log.warn({ err: error }, "Email change notice failed"));
        }
        return reply.send({ email: pending.email });
      },
      "report-game": async () => {
        const body = (request.body ?? {}) as Record<string, unknown>;
        const reporter = user === "guest" ? playerKey(undefined, sessionId) : user;
        const result = addGameReport({ url: body.url, title: body.title, reason: body.reason, note: body.note }, reporter, Date.now(), !isTestAccount(dbUser ?? undefined));
        if (!result.ok) return reply.code(result.status).send({ error: result.error });
        // A new report gets a one-time ticket the browser uses to send its debug report along (src/debug-reports.ts).
        const debugTicket = result.id ? issueDebugTicket(result.id, sessionId) : null;
        return reply.send({ success: true, ...(result.id ? { report: result.id } : {}), ...(debugTicket ? { debugTicket } : {}) });
      },
      "resolve-game-report": async () => {
        if (!getCurrentUser()?.permissions?.split(",").some(role => role.trim() === "admin")) {
          return reply.code(403).send({ error: "Admin access required" });
        }
        const { id, resolved } = (request.body ?? {}) as Record<string, unknown>;
        if (typeof id !== "number" || !Number.isInteger(id)) return reply.code(400).send({ error: "Missing report." });
        if (!resolveGameReport(id, resolved !== false)) return reply.code(404).send({ error: "Report not found." });
        return reply.send({ success: true });
      },
      // Site-wide switches on the admin Announcements tab: reload every open page, self-play, and file sharing between players.
      "admin-site-controls": async () => {
        if (!isAdmin(getCurrentUser())) return reply.code(403).send({ error: "Admin access required" });
        if (request.method === "POST") {
          const body = (request.body ?? {}) as { reload?: unknown; selfplayEnabled?: unknown; selfplayDefaultOn?: unknown; p2pEnabled?: unknown };
          if (body.reload !== true && typeof body.selfplayEnabled !== "boolean" && typeof body.selfplayDefaultOn !== "boolean"
            && typeof body.p2pEnabled !== "boolean") {
            return reply.code(400).send({ error: "Send reload: true, or selfplayEnabled, selfplayDefaultOn or p2pEnabled as true or false." });
          }
          if (body.reload === true) metadata.set("reload_at", String(Date.now()));
          if (typeof body.selfplayEnabled === "boolean") metadata.set("selfplay_disabled", body.selfplayEnabled ? "0" : "1");
          if (typeof body.selfplayDefaultOn === "boolean") metadata.set("selfplay_default", body.selfplayDefaultOn ? "on" : "off");
          if (typeof body.p2pEnabled === "boolean") metadata.set("p2p_disabled", body.p2pEnabled ? "0" : "1");
        }
        return reply.header("Cache-Control", "private, no-store")
          .send({
            reloadAt: Number(metadata.get("reload_at")) || 0, selfplayEnabled: !selfplayDisabled(),
            selfplayDefaultOn: selfplayDefaultOn(), p2pEnabled: !p2pDisabled(),
          });
      },
      // Open pages poll this (static/assets/js/announcements.js) and reload once when it moves forward.
      "reload-signal": async () => {
        reply.header("Cache-Control", "public, max-age=15").send({ at: Number(metadata.get("reload_at")) || 0 });
      },
      "post-announcement": async () => {
        const admin = getCurrentUser();
        if (!isAdmin(admin)) return reply.code(403).send({ error: "Admin access required" });
        const body = (request.body ?? {}) as Record<string, unknown>;
        const result = postAnnouncement({ message: body.message, tone: body.tone, link: body.link, hours: body.hours }, admin!.username);
        if (!result.ok) return reply.code(result.status).send({ error: result.error });
        return reply.send({ id: result.id, announcements: allAnnouncements() });
      },
      "end-announcement": async () => {
        if (!isAdmin(getCurrentUser())) return reply.code(403).send({ error: "Admin access required" });
        const { id } = (request.body ?? {}) as Record<string, unknown>;
        if (typeof id !== "number" || !Number.isInteger(id)) return reply.code(400).send({ error: "Missing announcement." });
        if (!endAnnouncement(id)) return reply.code(404).send({ error: "That announcement already ended." });
        return reply.send({ announcements: allAnnouncements() });
      },
      "admin-update-email": async () => {
        const currentUser = getCurrentUser();
        if (!currentUser?.permissions?.includes("admin")) {
          return reply.code(403).send({ error: "Admin access required" });
        }
        const { username: targetUser, email } = (request.body ?? {}) as Record<string, unknown>;
        if (typeof targetUser !== "string" || !users.exists(targetUser)) {
          return reply.code(404).send({ error: "User not found" });
        }
        if (typeof email !== "string" || email.length > 254 || (email.trim() && !emailPattern.test(email.trim()))) {
          return reply.code(400).send({ error: "That email doesn't look right." });
        }
        const newEmail = email.trim() || null;
        const holder = newEmail ? emailTakenBy(newEmail) : undefined;
        if (holder && holder.username !== targetUser) {
          return reply.code(409).send({ error: `${holder.username} already uses that email.` });
        }
        users.setEmail(targetUser, newEmail);
        pendingEmailChanges.delete(targetUser);
        pendingPasswordResets.delete(targetUser);
        return reply.send({ success: true, email: newEmail });
      },
      "verify-quasar-email": async () => {
        const account = getCurrentUser();
        if (!account?.email || account.creation_id || !emailPattern.test(account.email)) return reply.code(401).send("Sign in to WebGFA first.");
        if (!request.headers["content-type"]?.startsWith("application/json")) return reply.code(415).send("JSON required.");
        const { action, code } = (request.body ?? {}) as Record<string, unknown>;
        if (action === "send") {
          if (!emailAvailable(webgfaConfig.features.login)) return reply.code(503).send("Email is unavailable.");
          const ip = String(request.headers["cf-connecting-ip"] ?? request.ip);
          if (!allowSignupSend([["ip:" + ip, 30], ["quasar:" + account.email.toLowerCase(), 5], ["quasar-session:" + hashSession(sessionId), 5]]))
            return reply.code(429).send("You requested too many codes. Wait an hour, then try again.");
          const pending = { email: account.email, code: String(randomInt(100000, 1000000)), expires: Date.now() + signupCodeLifetime, tries: 0 };
          for (const [key, entry] of quasarCodes) if (entry.expires <= Date.now()) quasarCodes.delete(key);
          quasarCodes.set(sessionId, pending);
          try { await sendQuasarCode(webgfaConfig.features.login, account.email, account.username, pending.code); }
          catch {
            if (quasarCodes.get(sessionId) === pending) quasarCodes.delete(sessionId);
            return reply.code(503).send("Could not send your code.");
          }
          return reply.header("Cache-Control", "private, no-store").send({ sent: true, email: pending.email });
        }
        const pending = quasarCodes.get(sessionId);
        if (!pending || pending.expires <= Date.now() || pending.email !== account.email) {
          quasarCodes.delete(sessionId);
          return reply.code(410).send("This code no longer works. Tap Send another code and use the newest email.");
        }
        if (action !== "verify" || typeof code !== "string" || !sameCode(code.trim(), pending.code)) {
          if (++pending.tries >= signupMaxTries) {
            quasarCodes.delete(sessionId);
            return reply.code(410).send("Too many guesses. Tap Send another code to start over.");
          }
          return reply.code(400).send("That code does not match. Enter the 6 digits from the newest WebGFA email.");
        }
        quasarCodes.delete(sessionId);
        markEmailVerified(account.username, pending.email);
        return reply.send({ verified: true });
      },
      cloak: async () => {
        if (user === "guest") return reply.code(403).send({ error: "Log in to save your cloak." });
        const { title, icon } = (request.body ?? {}) as Record<string, unknown>;
        if (typeof title !== "string" || !title.trim() || title.length > 200 ||
            typeof icon !== "string" || icon.length > 300 || !/^\/[^/\\]/.test(icon)) {
          return reply.code(400).send({ error: "Invalid cloak." });
        }
        const cloak = { title, icon, updatedAt: Date.now() };
        metadata.set("cloak:" + user, JSON.stringify(cloak));
        return reply.send({ cloak });
      },
      "request-password-reset": async () => {
        const settings = webgfaConfig.features.login;
        if (!emailAvailable(settings)) return reply.code(503).send("Account email is unavailable.");
        const { username: login } = (request.body ?? {}) as Record<string, unknown>;
        if (typeof login !== "string" || !login.trim() || login.length > 254) {
          return reply.code(400).send("Type your username or email.");
        }
        // Per-IP cap first, counted for every request so it also slows down guessing which accounts exist.
        // School networks share one IP, so it's looser than the signup cap.
        const ip = String(request.headers["cf-connecting-ip"] ?? request.ip);
        if (!allowSignupSend([["reset-ip:" + ip, 60]])) {
          return reply.code(429).send("That's a lot of codes. Wait a few minutes and try again.");
        }
        const account = findResetAccount(login);
        if (!account?.email || account.creation_id || !emailPattern.test(account.email)) return reply.send(genericResetReply);

        // One email per account per minute, 5 per hour. Limited accounts get the same reply, so the
        // answer never shows whether an account exists, and the code already sent keeps working.
        const now = Date.now();
        if (now - (lastResetSend.get(account.username) ?? 0) < resetResendGap) return reply.send(genericResetReply);
        if (!allowSignupSend([["reset:" + account.username, 5], ["email:" + account.email.toLowerCase(), 5]])) {
          return reply.send(genericResetReply);
        }

        const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
        const pending = { code, expires: now + signupCodeLifetime, tries: 0 };
        if (lastResetSend.size > 10000) lastResetSend.clear();
        lastResetSend.set(account.username, now);
        pendingPasswordResets.set(account.username, pending);
        // Not awaited, so accounts with and without an email answer equally fast.
        sendPasswordResetCode(settings, account.email, account.username, code).catch(error => {
          if (pendingPasswordResets.get(account.username) === pending) pendingPasswordResets.delete(account.username);
          request.log.warn({ err: error }, "Password reset code email failed");
        });
        return reply.send(genericResetReply);
      },
      "confirm-password-reset": async () => {
        const { username: login, code, password } = (request.body ?? {}) as Record<string, unknown>;
        if (typeof password !== "string" || password.length < 6 || password.length > 100) {
          return reply.code(400).send("Passwords need 6 to 100 characters.");
        }
        const account = findResetAccount(login);
        const pending = account && pendingPasswordResets.get(account.username);
        if (!account || !pending || pending.expires < Date.now()) {
          if (account) pendingPasswordResets.delete(account.username);
          return reply.code(410).send("That code expired or was never sent. Send a new one.");
        }
        const typed = typeof code === "string" ? code.replace(/\s/g, "") : "";
        if (!sameCode(typed, pending.code)) {
          pending.tries += 1;
          if (pending.tries >= signupMaxTries) {
            pendingPasswordResets.delete(account.username);
            return reply.code(429).send("Too many wrong codes. Send a new one.");
          }
          const left = signupMaxTries - pending.tries;
          return reply.code(400).send(`Wrong code. ${left} ${left === 1 ? "try" : "tries"} left.`);
        }
        pendingPasswordResets.delete(account.username);
        users.setPassword(account.username, password);
        users.setResetId(account.username, null);
        return reply.send({ username: account.username });
      },
      "reset-password": async () => {
        const { username, resetID, password } =
          request.body as ResetPasswordRequest;

        // Validate required fields
        if (!username || !password || !resetID) {
          return reply.code(400).send("Missing required fields");
        }

        // Type validation
        if (
          typeof username !== "string" ||
          typeof password !== "string" ||
          typeof resetID !== "string"
        ) {
          return reply.code(400).send("Invalid field types");
        }

        // Length validation
        if (password.length === 0) {
          return reply.code(400).send("Password cannot be empty");
        }
        if (password.length > 100) {
          return reply.code(400).send("Password too long (max 100 characters)");
        }

        // Check if user exists
        const targetUser = users.get(username);
        if (!targetUser) {
          return reply.code(404).send("User not found");
        }

        // Verify resetID (allow admins to bypass)
        const currentUser = getCurrentUser();
        if (
          targetUser.reset_id !== resetID &&
          !currentUser?.permissions?.includes("admin")
        ) {
          return reply
            .code(403)
            .send(
              "The specified username either does not have a resetID specified or the resetID is wrong.",
            );
        }

        // Update password and clear resetID
        users.setPassword(username, password);
        users.setResetId(username, null);

        return reply.code(200).send("Password successfully reset!");
      },
      "add-coins": async () => {
        // Admin-only endpoint
        const currentUser = getCurrentUser();
        if (user === "guest" || !currentUser?.permissions?.includes("admin")) {
          return reply.code(403).send({ error: "Admin access required" });
        }

        const { targetUser, amount, reason } = request.body as {
          targetUser: string;
          amount: number;
          reason?: string;
        };

        // Validate target user exists
        const targetUserData = users.get(targetUser);
        if (!targetUserData) {
          return reply.code(404).send({ error: "User not found" });
        }

        // Validate amount
        if (typeof amount !== "number" || isNaN(amount)) {
          return reply.code(400).send({ error: "Invalid amount" });
        }

        // Update coins
        const currentCoins = targetUserData.coins ?? 100;
        const newBalance = Math.max(0, currentCoins + amount);
        users.setCoins(targetUser, newBalance);

        // Record transaction
        coinHistory.add({
          username: targetUser,
          timestamp: new Date().toISOString(),
          amount: amount,
          reason: reason || `Admin adjustment by ${user}`,
          balance: newBalance,
        });

        reply.send({
          success: true,
          newBalance,
        });
      },
      "choose-username": async () => {
        reply.header("Cache-Control", "private, no-store");
        if (user === "guest") return reply.code(403).send({ error: "Log in first." });
        const { username: wanted } = (request.body ?? {}) as Record<string, unknown>;
        const result = chooseNewUsername(user, typeof wanted === "string" ? wanted.trim() : wanted);
        if (!result.ok) return reply.code(result.status).send({ error: result.error });
        return reply.send({ username: result.username });
      },
      // Admin Panel Endpoints
      "admin-rename-user": async () => {
        if (!isAdmin(getCurrentUser())) return reply.code(403).send({ error: "Admin access required" });
        const { username: target, newUsername, requireNewName } = (request.body ?? {}) as Record<string, unknown>;
        if (typeof target !== "string" || typeof newUsername !== "string") return reply.code(400).send({ error: "Send the username and the new username." });
        const result = renameAccount(target, newUsername.trim(), { by: user, keepOldLogin: requireNewName === true || renameRequired(target) });
        if (!result.ok) return reply.code(result.status).send({ error: result.error });
        if (requireNewName === true) setRenameRequired(result.username, true, user);
        return reply.send({ success: true, username: result.username, renameRequired: renameRequired(result.username) });
      },
      "admin-require-rename": async () => {
        if (!isAdmin(getCurrentUser())) return reply.code(403).send({ error: "Admin access required" });
        const { username: target, required } = (request.body ?? {}) as Record<string, unknown>;
        if (typeof target !== "string" || typeof required !== "boolean") return reply.code(400).send({ error: "Send a username and required true or false." });
        if (target === user && required) return reply.code(400).send({ error: "You can't lock yourself out." });
        if (!setRenameRequired(target, required, user)) return reply.code(404).send({ error: "No account with that username." });
        return reply.send({ success: true, renameRequired: required });
      },
      "admin-username-filter": async () => {
        if (!isAdmin(getCurrentUser())) return reply.code(403).send({ error: "Admin access required" });
        reply.header("Cache-Control", "private, no-store");
        if (request.method === "POST") {
          const { blocked, allowed } = (request.body ?? {}) as Record<string, unknown>;
          const result = setFilterLists(blocked, allowed);
          if ("error" in result) return reply.code(400).send(result);
          return reply.send({ ...filterLists(), rejected: result.rejected, matches: filterMatches() });
        }
        return reply.send({ ...filterLists(), rejected: [], matches: filterMatches() });
      },
      "admin-create-user": async () => {
        // Admin-only
        const currentUser = getCurrentUser();
        if (user === "guest" || !currentUser?.permissions?.includes("admin")) {
          return reply.code(403).send({ error: "Admin access required" });
        }

        const { username, password, permissions, email, coins } =
          request.body as {
            username: string;
            password: string;
            permissions?: string;
            email?: string;
            coins?: number;
          };

        // Validation
        if (!username || !password) {
          return reply
            .code(400)
            .send({ error: "Username and password required" });
        }

        if (typeof username !== "string" || typeof password !== "string") {
          return reply.code(400).send({ error: "Invalid field types" });
        }

        const check = checkNewUsername(username);
        if (!check.ok) return reply.code(check.status).send({ error: check.error });

        if (password.length > 100) {
          return reply
            .code(400)
            .send({ error: "Password too long (max 100 characters)" });
        }

        if (email && (typeof email !== "string" || email.length > 254 || (email.trim() && !emailPattern.test(email.trim())))) {
          return reply.code(400).send({ error: "That email doesn't look right." });
        }
        const newEmail = typeof email === "string" ? email.trim() || null : null;
        const holder = newEmail ? emailTakenBy(newEmail) : undefined;
        if (holder) return reply.code(409).send({ error: `${holder.username} already uses that email.` });

        // Create user
        const initialCoins =
          coins ??
          webgfaConfig.features?.openai?.coinAllocation?.initial ??
          100;

        users.create({
          username,
          password,
          permissions: permissions || "",
          session_id: "",
          email: newEmail,
          creation_date: new Date().toISOString(),
          coins: initialCoins,
        });

        // Add initial coin history
        coinHistory.add({
          username,
          timestamp: new Date().toISOString(),
          amount: initialCoins,
          reason: "Initial allocation",
          balance: initialCoins,
        });

        reply.send({ success: true, username });
      },
      "admin-delete-user": async () => {
        // Admin-only
        const currentUser = getCurrentUser();
        if (user === "guest" || !currentUser?.permissions?.includes("admin")) {
          return reply.code(403).send({ error: "Admin access required" });
        }

        const { username: targetUser } = request.body as { username: string };

        // Validation
        if (!targetUser) {
          return reply.code(400).send({ error: "Username required" });
        }

        if (!users.exists(targetUser)) {
          return reply.code(404).send({ error: "User not found" });
        }

        // Cannot delete yourself
        if (targetUser === user) {
          return reply.code(400).send({ error: "Cannot delete yourself" });
        }

        // Cannot delete guest account
        if (targetUser === "guest") {
          return reply.code(400).send({ error: "Cannot delete guest account" });
        }

        // Delete user (coin_history is deleted via CASCADE). A new account with this name must not start out
        // locked to the rename screen or wearing the old one's cloak.
        db.transaction(() => {
          setRenameRequired(targetUser, false, user);
          db.prepare("DELETE FROM metadata WHERE key = ?").run("cloak:" + targetUser);
          users.delete(targetUser);
        }).immediate();

        reply.send({ success: true });
      },
      "admin-selfplay-optout": async () => {
        if (!isAdmin(getCurrentUser())) return reply.code(403).send({ error: "Admin access required" });
        const { username: target, optedOut } = (request.body ?? {}) as { username?: unknown; optedOut?: unknown };
        if (typeof target !== "string" || !target.trim() || typeof optedOut !== "boolean") {
          return reply.code(400).send({ error: "Send a username and optedOut true or false." });
        }
        if (!setSelfplayOptOut(target.trim(), optedOut, user)) return reply.code(404).send({ error: "No account with that username." });
        return reply.header("Cache-Control", "private, no-store").send(selfplayAccounts());
      },
      "admin-selfplay-cores": async () => {
        if (!isAdmin(getCurrentUser())) return reply.code(403).send({ error: "Admin access required" });
        const { username: target, cores } = (request.body ?? {}) as { username?: unknown; cores?: unknown };
        const valid = cores === null || (typeof cores === "number" && Number.isInteger(cores) && cores >= 1 && cores <= MAX_SELFPLAY_CORES);
        if (typeof target !== "string" || !target.trim() || !valid) {
          return reply.code(400).send({ error: `Send a username and cores: null for auto, or a whole number from 1 to ${MAX_SELFPLAY_CORES}.` });
        }
        if (!setSelfplayCores(target.trim(), cores as number | null, user)) return reply.code(404).send({ error: "No account with that username." });
        return reply.header("Cache-Control", "private, no-store").send({ cores: selfplayCoreLimits() });
      },
      "admin-update-permissions": async () => {
        // Admin-only
        const currentUser = getCurrentUser();
        if (user === "guest" || !currentUser?.permissions?.includes("admin")) {
          return reply.code(403).send({ error: "Admin access required" });
        }

        const { username: targetUser, permissions } = request.body as {
          username: string;
          permissions: string;
        };

        // Validation
        if (!targetUser || permissions === undefined) {
          return reply
            .code(400)
            .send({ error: "Username and permissions required" });
        }

        if (!users.exists(targetUser)) {
          return reply.code(404).send({ error: "User not found" });
        }

        if (typeof permissions !== "string") {
          return reply
            .code(400)
            .send({ error: "Permissions must be a string" });
        }

        // Update permissions
        users.setPermissions(targetUser, permissions);

        reply.send({ success: true });
      },
      "admin-reset-password": async () => {
        // Admin-only
        const currentUser = getCurrentUser();
        if (user === "guest" || !currentUser?.permissions?.includes("admin")) {
          return reply.code(403).send({ error: "Admin access required" });
        }

        const { username: targetUser, newPassword } = request.body as {
          username: string;
          newPassword: string;
        };

        // Validation
        if (!targetUser || !newPassword) {
          return reply
            .code(400)
            .send({ error: "Username and new password required" });
        }

        if (!users.exists(targetUser)) {
          return reply.code(404).send({ error: "User not found" });
        }

        if (typeof newPassword !== "string" || newPassword.length > 100) {
          return reply
            .code(400)
            .send({ error: "Invalid password (max 100 characters)" });
        }

        // Update password
        users.setPassword(targetUser, newPassword);

        reply.send({ success: true });
      },
      "admin-logout-user": async () => {
        // Admin-only
        const currentUser = getCurrentUser();
        if (user === "guest" || !currentUser?.permissions?.includes("admin")) {
          return reply.code(403).send({ error: "Admin access required" });
        }

        const { username: targetUser } = request.body as { username: string };

        // Validation
        if (!targetUser) {
          return reply.code(400).send({ error: "Username required" });
        }

        if (!users.exists(targetUser)) {
          return reply.code(404).send({ error: "User not found" });
        }

        // Logout user
        users.setSessionId(targetUser, "");

        reply.send({ success: true });
      },
      "admin-reset-game-stats": async () => {
        // Admin-only
        const currentUser = getCurrentUser();
        if (user === "guest" || !currentUser?.permissions?.includes("admin")) {
          return reply.code(403).send({ error: "Admin access required" });
        }

        const { gameName, resetType } = request.body as {
          gameName: string;
          resetType: "weekly" | "monthly" | "allTime" | "all";
        };

        // Validation
        if (!gameName || !resetType) {
          return reply
            .code(400)
            .send({ error: "Game name and reset type required" });
        }

        const gameStats = gamePopularity.get(gameName);
        if (!gameStats) {
          return reply
            .code(404)
            .send({ error: "Game not found in statistics" });
        }

        // Reset based on type
        const updates = {
          game_name: gameName,
          url: gameStats.url,
          all_time:
            resetType === "allTime" || resetType === "all"
              ? 0
              : gameStats.all_time,
          monthly:
            resetType === "monthly" || resetType === "all"
              ? 0
              : gameStats.monthly,
          weekly:
            resetType === "weekly" || resetType === "all"
              ? 0
              : gameStats.weekly,
        };
        gamePopularity.upsert(updates);
        popCache = { admin: null, user: null };

        reply.send({ success: true });
      },
    }[service];
    const getHandler = {
      getCSV: async () => {
        if (!isAdmin(getCurrentUser())) {
          return reply.code(403).send("Forbidden");
        }

        try {
          const csv = await fs.promises.open(path.resolve(apiDir, "../logs/webgfa.csv"), "r");
          return reply.header("Cache-Control", "private, no-store")
            .header("Content-Disposition", 'attachment; filename="webgfa.csv"')
            .type("text/csv").send(csv.createReadStream());
        } catch (error) {
          const err = error as NodeJS.ErrnoException;
          if (err.code === "ENOENT") {
            return reply.code(404).send("File not found");
          }
          throw error;
        }
      },
      // The tab cloak (Settings > Cloaking) follows the account, so the launcher, the site and every device match.
      cloak: async () => {
        reply.header("Cache-Control", "private, no-store").send({ signedIn: user !== "guest", cloak: user === "guest" ? null : readCloak(user) });
      },
      announcements: async () => {
        const json = JSON.stringify({ announcements: activeAnnouncements() });
        const etag = `W/"ann-${createHash("sha256").update(json).digest("base64url").slice(0, 12)}"`;
        sendJsonWithEtag(request, reply, json, etag, "public, max-age=60");
      },
      artwork: async () => {
        const bundle = getArtworkBundle(apiStaticDir);
        const reqVersion = (request.query as Record<string, string> | undefined)?.v;
        const cc = reqVersion === bundle.version
          ? "public, max-age=31536000, immutable"
          : "public, max-age=300, stale-while-revalidate=3600";
        sendJsonWithEtag(request, reply, bundle.json, bundle.etag, cc);
      },
      "admin-announcements": async () => {
        if (!isAdmin(getCurrentUser())) return reply.code(403).send({ error: "Admin access required" });
        reply.header("Cache-Control", "private, no-store").send({ announcements: allAnnouncements() });
      },
      "game-report-reasons": async () => {
        reply.header("Cache-Control", "public, max-age=86400").send({ reasons: reportReasons });
      },
      "game-reports": async () => {
        if (!getCurrentUser()?.permissions?.split(",").some(role => role.trim() === "admin")) {
          return reply.code(403).send({ error: "Admin access required" });
        }
        const showResolved = (request.query as Record<string, string> | undefined)?.resolved === "1";
        reply.header("Cache-Control", "private, no-store").send({ reports: gameReports(showResolved) });
      },
      "get-email": async () => {
        const account = getCurrentUser();
        if (!account) return reply.code(403).send({ error: "Log in to see your email." });
        reply.header("Cache-Control", "private, no-store").send({ email: account.email || null });
      },
      "get-save": async () => {
        if (user === "guest")
          return reply.code(403).send("Forbidden for guests");
        // Saves now live per game (src/saves.ts). Old clients get them merged into one backup.
        reply.header("Cache-Control", "private, no-store").send({ data: legacyAccountBackup(user) });
      },

      getGames: async () => {
        const payload = gamesPayload(isAdmin(getCurrentUser()));
        const reqVersion = (request.query as Record<string, string> | undefined)?.v;
        const cc = reqVersion === payload.version
          ? "private, max-age=3600"
          : "private, no-cache";
        sendJsonWithEtag(request, reply, payload.json, payload.etag, cc);
      },
      getTools: async () => {
        const payload = toolsPayload(isAdmin(getCurrentUser()));
        const reqVersion = (request.query as Record<string, string> | undefined)?.v;
        const cc = reqVersion === payload.version
          ? "private, max-age=3600"
          : "private, no-cache";
        sendJsonWithEtag(request, reply, payload.json, payload.etag, cc);
      },
      getPopGames: async () => {
        const admin = isAdmin(getCurrentUser());
        const key = admin ? "admin" : "user";
        const now = Date.now();
        let entry = popCache[key];
        if (!entry || now - entry.at > 15_000) {
          // Convert SQLite format to old JSON format for API compatibility
          refreshPopularityPeriods();
          const allGames = gamePopularity.getAll();
          const availableGames = gamesFor(admin);
          const popObj: Record<string, any> = {};
          for (const game of allGames) {
            if (!Object.hasOwn(availableGames, game.game_name)) continue;
            popObj[game.game_name] = {
              allTime: game.all_time,
              monthly: game.monthly,
              weekly: game.weekly,
              playtimeMs: game.playtime_ms,
              url: availableGames[game.game_name],
            };
          }
          const json = JSON.stringify(popObj);
          const etag = `W/"pop-${createHash("sha256").update(json).digest("base64url").slice(0, 12)}"`;
          entry = { at: now, json, etag };
          popCache[key] = entry;
        }
        sendJsonWithEtag(request, reply, entry.json, entry.etag, "private, max-age=60");
      },
      "has-email": async () => {
        return reply.code(503).send("Email service down");
        /*
                if (user === "guest") return reply.code(403).send("Guests do not have an email.");
                const hasEmail = String(Boolean(emailUtils.isValidEmail(db.users[user].email)));
                return reply.code(200).send(hasEmail);
                 */
      },
      "get-coins": async () => {
        if (user === "guest") {
          return reply.code(403).send({ error: "Forbidden for guests" });
        }

        const currentUser = getCurrentUser();
        const coins = currentUser?.coins ?? 100;
        const history = coinHistory.get(user);

        reply.header("Cache-Control", "private, no-store").send({
          balance: coins,
          history: history.slice(0, 10), // Last 10 transactions (already ordered DESC)
        });
      },
      "selfplay-status": async () => {
        return reply.header("Cache-Control", "private, no-store").send({ allowed: !selfplayOptedOut(user), cores: selfplayCores(user) });
      },
      // Admin Panel GET Endpoints
      "admin-get-users": async () => {
        // Admin-only
        const currentUser = getCurrentUser();
        if (user === "guest" || !currentUser?.permissions?.includes("admin")) {
          return reply.code(403).send({ error: "Admin access required" });
        }

        // Get all users including passwords for admin viewing
        const totals = accountTotals();
        const mustRename = renameRequiredAccounts();
        const allUsers = users.getAll().map((u) => ({
          renameRequired: mustRename.has(u.username),
          plays: totals.get(u.username)?.plays ?? 0,
          playtimeMs: totals.get(u.username)?.ms ?? 0,
          gamesPlayed: totals.get(u.username)?.games ?? 0,
          lastPlayed: totals.get(u.username)?.last ?? null,
          username: u.username,
          password: u.password || "",
          permissions: u.permissions || "",
          email: u.email || "",
          creationDate: u.creation_date || "",
          coins: u.coins ?? 0,
          hasSession: u.session_id !== "",
        }));

        reply.header("Cache-Control", "private, no-store").send({ users: allUsers });
      },
      "admin-get-user-details": async () => {
        // Admin-only
        const currentUser = getCurrentUser();
        if (user === "guest" || !currentUser?.permissions?.includes("admin")) {
          return reply.code(403).send({ error: "Admin access required" });
        }

        const targetUser = String((request.query as any).username || "");

        if (!targetUser) {
          return reply
            .code(400)
            .send({ error: "Username query parameter required" });
        }

        const u = users.get(targetUser);
        if (!u) {
          return reply.code(404).send({ error: "User not found" });
        }

        // Get coin history for this user
        const history = coinHistory.get(targetUser);

        // Return full user object (except password)
        reply.header("Cache-Control", "private, no-store").send({
          username: targetUser,
          permissions: u.permissions || "",
          email: u.email || "",
          creationDate: u.creation_date || "",
          coins: u.coins ?? 0,
          coinHistory: history,
          sessionID: u.session_id,
          save: legacyAccountBackup(targetUser),
        });
      },
      "admin-player-analytics": async () => {
        if (user === "guest" || !getCurrentUser()?.permissions?.split(",").some(role => role.trim() === "admin"))
          return reply.code(403).send("Admin access required");
        const {unit = "hour", before, tz} = request.query as Record<string, unknown>;
        if (unit !== "hour" && unit !== "day" && unit !== "week") return reply.code(400).send("Invalid interval");
        if (before !== undefined && (typeof before !== "string" || !/^\d{1,15}$/.test(before))) return reply.code(400).send("Invalid date");
        if (tz !== undefined && !validTimeZone(tz)) return reply.code(400).send("Invalid time zone");
        return reply.header("Cache-Control","private, no-store").send(intervalReport(unit,Date.now(),before === undefined ? undefined : Number(before),tz ?? "UTC"));
      },
      "admin-selfplay-optouts": async () => {
        if (!isAdmin(getCurrentUser())) return reply.code(403).send({ error: "Admin access required" });
        return reply.header("Cache-Control", "private, no-store").send({ ...selfplayAccounts(), cores: selfplayCoreLimits() });
      },
      "admin-selfplay-stats": async () => {
        if (user === "guest" || !getCurrentUser()?.permissions?.split(",").some(role => role.trim() === "admin"))
          return reply.code(403).send("Admin access required");
        return reply.header("Cache-Control", "private, no-store").send(await selfplayReport());
      },
      "admin-get-game-stats": async () => {
        // Admin-only
        const currentUser = getCurrentUser();
        if (user === "guest" || !currentUser?.permissions?.includes("admin")) {
          return reply.code(403).send({ error: "Admin access required" });
        }

        // Get game popularity stats
        refreshPopularityPeriods();
        const allGames = gamePopularity.getAll();
        const stats: Record<string, any> = {};
        for (const game of allGames) {
          stats[game.game_name] = {
            allTime: game.all_time,
            monthly: game.monthly,
            weekly: game.weekly,
            playtimeMs: game.playtime_ms,
            url: game.url,
          };
        }

        const lastMonthReset = metadata.get("popularity_month_reset") || "";
        const lastWeekReset = metadata.get("popularity_week_reset") || "";

        reply.header("Cache-Control", "private, no-store").send({
          stats,
          lastUpdated: { month: lastMonthReset, week: lastWeekReset },
        });
      },
      "admin-export-database": async () => {
        // Admin-only
        const currentUser = getCurrentUser();
        if (user === "guest" || !currentUser?.permissions?.includes("admin")) {
          return reply.code(403).send({ error: "Admin access required" });
        }

        // Export database in the old JSON format for compatibility. All saves together can be larger than one string may
        // be, so accounts are read and sent one at a time, with other requests in between.
        const usersJson = async function* () {
          const seen = new Set<string>();
          let comma = "";
          // An account renamed on the way is picked up under its new name in the next round.
          for (let names = users.getUsernames(); names.length; names = users.getUsernames().filter(name => !seen.has(name))) {
            for (const name of names) {
              await nextTurn();
              // Read everything about an account at once, or a rename in between could mix two people up.
              const u = users.get(name);
              seen.add(name);
              if (!u) continue;
              yield comma + JSON.stringify(name) + ":" + JSON.stringify({
                permissions: u.permissions,
                password: u.password,
                save: legacyAccountBackup(name),
                sessionID: u.session_id,
                email: u.email,
                creationDate: u.creation_date,
                coins: u.coins,
                coinHistory: coinHistory.get(name),
              });
              comma = ",";
            }
          }
        };

        const allMessages = messages.getAll();
        const messagesObj: Record<number, any> = {};
        for (const msg of allMessages) {
          messagesObj[msg.id] = {
            id: msg.id,
            content: msg.content,
            user: msg.username,
            timestamp: msg.timestamp,
            edited: !!msg.edited,
          };
        }

        const allGames = gamePopularity.getAll();
        const popObj: Record<string, any> = {
          updated: {
            month: metadata.get("popularity_month_reset") || "",
            week: metadata.get("popularity_week_reset") || "",
          },
        };
        for (const game of allGames) {
          popObj[game.game_name] = {
            allTime: game.all_time,
            monthly: game.monthly,
            weekly: game.weekly,
            playtimeMs: game.playtime_ms,
            url: game.url,
          };
        }

        reply.header("Cache-Control", "private, no-store").type("application/json").send(Readable.from((async function* () {
          yield '{"users":{';
          yield* usersJson();
          yield `},"messages":${JSON.stringify(messagesObj)},"gamePopularity":${JSON.stringify(popObj)}}`;
        })()));
      },
    }[service];

    if (request.method === "POST" && postHandler) {
      await postHandler();
      return reply;
    } else if (request.method === "GET" && getHandler) {
      await getHandler();
      return reply;
    } else if (request.method === "GET" && postHandler && readableByGet.has(service)) {
      // These live with the POST handlers but are read with GET too.
      await postHandler();
      return reply;
    } else {
      console.error(`Invalid service: ${service}`);
      return reply.code(400).send("Invalid service / method for service");
    }
  } catch (error) {
    console.error("API error:", error);
    return reply.code(500).send("Server error");
  }
}
