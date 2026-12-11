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

## Match the existing UI exactly

The owner notices every inconsistency. Before adding any control to a page, find how that page (or the closest similar page) already does the same thing, and reuse it: same class, same markup, same wording.

- **Reuse the page's own components.** If the page has a button class, use it. In `/admin/` that's `.small-btn`, with the label "Refresh" for every refresh. On the main site it's `.wg-btn` and its variants. Don't invent a new button style, an icon-only variant, or a link that looks different from the buttons next to it.
- **Never fall back to native-looking browser controls** where the site has its own look. Checkboxes, radios, selects, text inputs and file inputs must be styled from the page's tokens. A bare `<input type="checkbox">` or an unstyled `<input>` is a bug. `static/admin/style.css` styles every admin checkbox, and the main site's inputs use the `.wg-field` styles.
- **The same action looks the same everywhere.** One refresh button style, one close button, one toggle pattern, one way to show "loading" and "error" per page. When you add something to one tab, check the other tabs and match them.
- **No decorative side lines.** Don't put accent stripes, rails or colored left borders on cards, rows, toasts or list items. The owner has removed them several times.
- **Look before you finish.** Screenshot the page you changed next to an existing part of the same page and compare: font, size, border, radius, colors, spacing and hover state should all match.
