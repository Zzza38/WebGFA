A games site made for my school. I own and operate this website independently, hoping for someone to help me. Because I don't want to leak all of the data when my school admins find this, no personal information that can help shut this website down is posted. This also helps you adopt it for yourself a lot easier. I'm currently working on converting this to be easily deployed with people outside of my school and without my help, but that isn't the case yet.

### Configuration

Account creation and password resets use SMTP. In `config.json`, set `features.login.emailEnabled` to `true`, set `features.login.email` to your sender address, and set `features.login.url` to the full URL players use to open the site. Set `SMTP_URL` in the server environment or the root `.env`, then restart WebGFA.

```dotenv
SMTP_URL=smtps://USERNAME:PASSWORD@mail.example.com:465
```

Use `smtp://` on port 587 for STARTTLS. Percent-encode special characters in the SMTP username and password. Keep the credentials server-side.

To configure your instance, run
```bash
npm run config
```
Press Enter at a question to keep the setting you have. You can run it again at any time.

This site has the option to enable [Interstellar](https://github.com/UseInterstellar/Interstellar) and [WebSSH2](https://github.com/billchurch/webssh2) to run alongside it. 

### Server Deployment

```bash
npm i
npm run build
npm start
```

The build also compiles Messages from the pinned Quasar source with WebGFA's
account and navigation changes. It needs Git, tar, Node 22.12 or later, and
network access on the first build. Use `pnpm build:chat` to rebuild Messages
alone. WebGFA starts the chat process on a private loopback port when needed.
The public page is `/tools/messages/`.

Back up `data/chat/` along with the WebGFA database. `node scripts/backup-db.mjs`
saves a checked copy of both databases, and keeps the last 14 days of each.
Chat uses WebGFA login sessions and imports the previous Global chat history on first member access.
Browser push uses the optional `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and
`VAPID_SUBJECT` environment variables.

If you are hosting this locally, then PM2 is highly recommended. This ensures zero downtime and a config file is already provided.

To install and configure PM2, run
```bash
# Install and run pm2
npm install pm2 -g
pm2 start ecosystem.config.cjs

# Have pm2 run on startup
pm2 startup {YOUR STARTUP SYSTEM HERE (systemd, upstart, launchd, etc.)}
pm2 save
```

After an update, run `pnpm run build` and then `pm2 reload webgfa`. PM2 no longer restarts
the site when files change, so auto-pull needs `pnpm run build && pm2 reload webgfa` as its
restart command. If you started the site with an older `ecosystem.config.cjs`, run
`pm2 delete webgfa`, `pm2 start ecosystem.config.cjs` and `pm2 save` once to pick up the
new settings.
