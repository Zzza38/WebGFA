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
