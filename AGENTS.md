# AGENTS.md

Notes for coding agents working in this repo. See CLAUDE.md for the architecture overview and commands.

## Decisions that look like bugs

- **Passwords are stored in plain text on purpose.** The `users.password` column holds the password as typed, and login compares it directly (`handleLogin` in `src/server.ts`). This is a deliberate choice by the owner, not an oversight. Don't add hashing, don't migrate existing passwords, and don't flag it in reviews unless the owner asks.

## Every commit updates the changelog

Every commit adds an entry to the top of `static/changeLog/releases.json` (shown at `/changeLog/`) in the same commit. Follow the existing entries:

- `version`: the newest entry's version with the patch number raised by one (`2.0.4` after `2.0.3`). Raise the minor or major number only when the owner asks.
- `date`: today, as `YYYY-MM-DD`.
- `note`: one plain sentence for players about what changed. Use `notes` (an array) when one commit changes several things people will notice. Write it for someone using the site, not for a developer: "Krillion's menus open through the school launcher again", not "Expose X-NextJS-Deployment-ID in launcher CORS".
- Leave out `commit`. A commit can't contain its own hash, and the page only links the hash when there is one.

This includes commits that only change internals: say briefly what got better for people, such as "Pages load a little faster" or "Fixed a rare crash when saving". Keep the file valid JSON and keep its two-space indentation.
