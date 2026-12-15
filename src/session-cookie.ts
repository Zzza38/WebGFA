import crypto from "node:crypto";

// Options for the `uid` session cookie, for guests and signed-in accounts alike. Without an expiry the browser
// treats it as a session cookie and deletes it when it closes, which signed everyone out (and gave guests a new
// identity) every time. 400 days is the longest expiry Chrome accepts. Logging out still clears it.
export const SESSION_COOKIE = {
  path: "/",
  httpOnly: true,
  secure: true,
  sameSite: "lax" as const,
  maxAge: 400 * 24 * 60 * 60,
};

export function generateUID() {
  const hex1 = crypto.randomBytes(2).toString("hex"); // 4 chars
  const hex2 = crypto.randomBytes(2).toString("hex"); // 4 chars
  const hex3 = crypto.randomBytes(1).toString("hex"); // 2 chars
  const hex4 = crypto.randomBytes(2).toString("hex"); // 4 chars
  const hex5 = crypto.randomBytes(3).toString("hex"); // 6 chars

  return `${hex1}-${hex2}-${hex3}-${hex4}-${hex5}`.toUpperCase();
}
