# Roblox Web Play proxy prototype

Admin-only prototype prefix: `/games/roblox/play/<host>/<path>`.

This is local evidence from December 4, 2026. It is not deployed and has not been tested with a signed-in Roblox account.

## What works

- WebGFA checks the current database session for an exact `admin` permission on every HTTP request, runtime script request, service worker request, and WebSocket upgrade.
- Non-admin and guest HTTP requests return `403`. The admin-only service worker script and injected runtime also return `403` without an admin session.
- An arbitrary host returns `400` for an admin and `403` for everyone else.
- The proxy stays on the local origin while navigating. The first Roblox Web Play shell request reached `play.roblox.com` bundles, detected a signed-out session, and stayed under `/games/roblox/play/www.roblox.com/login`.
- With Roblox DNS deliberately broken, the proxy loaded the signed-out home shell, a Natural Disaster Survival game page, and the Roblox login form without a direct request to an allowlisted Roblox host.
- The login page has one username field and one password field. Captcha metadata, styles, scripts, and PerimeterX traffic load through the proxy. No credentials were submitted.
- The launcher shows the test button only to admins and opens the proxy in an iframe.
- Upstream cookies are renamed to `rblx1_` keys and scoped under the proxy path. The outgoing header-name trace contains no `uid` cookie name and no forwarding headers.
- `x-csrf-token` is forwarded in the observed traffic.
- Framing headers and `frame-ancestors` are removed. Other CSP directives are kept and extended with the proxy origin.

## DNS-block evidence

Edge was launched with:

```text
--host-resolver-rules=MAP *.roblox.com ~NOTFOUND, MAP *.rbxcdn.com ~NOTFOUND, MAP roblox.com ~NOTFOUND
```

The final browser run made 775 proxy-origin requests and zero direct requests to an allowed Roblox or captcha host. See [final-browser-evidence.json](./final-browser-evidence.json) and [observed-hosts.json](./observed-hosts.json).

Screenshots:

- [Launcher and iframe](./launcher-admin-proxy-final.png)
- [Signed-out game page](./proxy-game-signed-out-final.png)
- [Signed-out login form](./proxy-login-signed-out-final.png)
- [Signed-out home shell](./proxy-home-signed-out-final.png)
- [Web Play shell redirect](./proxy-webplay-shell-dns-block.png)

The home shell has DOM content but renders as an incomplete black loading surface. The game page and login surface render normally.

## Access evidence

See [access-evidence.json](./access-evidence.json).

- Proxied page: admin `200`, non-admin `403`, guest `403`.
- Service worker: admin `200`, non-admin `403`, guest `403`.
- Runtime script: admin `200`, non-admin `403`, guest `403`.
- Arbitrary host: admin `400`, non-admin `403`, guest `403`.
- WebSocket: admin handshake reached `realtime.roblox.com` and returned upstream `404`. Non-admin was rejected locally with `403`.

The bare `realtime.roblox.com` handshake is not a valid SignalR endpoint, so this proves WebSocket forwarding and admin gating. It does not prove a logged-in SignalR connection.

## Header-name privacy evidence

The test server supported `WEBGFA_ROBLOX_HEADER_TRACE` for a names-only trace. It stores header names and cookie names, never values, bodies, passwords, or tokens. See [upstream-header-names-summary.json](./upstream-header-names-summary.json) and [upstream-header-names.jsonl](./upstream-header-names.jsonl).

Observed header names included `cookie`, `origin`, `referer`, `content-type`, `traceparent`, and `x-csrf-token`. Observed upstream cookie names were `GuestData`, `RBXEventTrackerV2`, `RBXRoute_sp`, and `rbx-ip2`. The names-only trace found no `uid` header, no `uid` cookie name, and no forwarding header.

## Host policy

The proxy allows these suffixes and their subdomains:

```text
roblox.com
rbxcdn.com
robloxlabs.com
rblx.org
rblx.co
rbx.com
roblox.cn
roblox.net
rbxinfra.com
robloxapp.vnggames.com
arkoselabs.com
funcaptcha.com
kaptcha.com
px-cloud.net
px-cdn.net
px-client.net
perimeterx.net
```

Observed proxied hosts in the DNS-block run included `www.roblox.com`, `apis.roblox.com`, `auth.roblox.com`, `games.roblox.com`, `locale.roblox.com`, `users.roblox.com`, `badges.roblox.com`, `thumbnails.roblox.com`, `voice.roblox.com`, `lms.roblox.com`, `metrics.roblox.com`, `ecsv2.roblox.com`, regional game servers such as `fra2-128-116-5-3.roblox.com`, Roblox CDN hosts, `realtime.roblox.com`, `play.roblox.com`, and the PerimeterX hosts used by the captcha sensor.

The network also reached non-allowlisted third-party hosts directly, including Google Fonts, Google Tag Manager, Sentry, and `roblox-poc.global.ssl.fastly.net`. These are not open-proxy targets because the proxy refuses them. A school filter that blocks them may remove analytics, fonts, or a Roblox visual asset.

## Game transport

The current public Web Play engine bundle constructs WebTransport directly:

```js
new WebTransport(url, { allowPooling: false, requireUnreliable: true })
```

The same engine bundle also includes WebSocket bindings. The inspected engine did not expose WebRTC data-channel, RakNet, raw UDP, or bare-IP game transport strings. The exact WebTransport URL comes from WASM runtime state and could not be captured while signed out.

The WebGFA server is HTTP/1.1. It can raw-pipe WebSocket upgrades, but it does not implement HTTP/3 or WebTransport forwarding. The runtime rewrites WebTransport constructor URLs under the proxy, but a live game join over WebTransport is expected to fail until an HTTP/3 listener is added.

WebTransport is UDP with HTTP/3. A DNS-only school filter would not intercept a bare-IP UDP connection, but a URL proxy cannot carry it. Raw browser UDP is impossible. WebSocket fallback is the practical next target if Roblox exposes it for the tested account and game.

Roblox's launch CSP names `*.qdmux.roblox.net` and `*.qdmux.roblox.com`. Those are likely game transport hosts, but exact live endpoints remain unverified until an owner signs in.

## Owner test steps

1. Check out this branch and keep the worktree isolated from production.
2. Use a disposable Roblox account. Do not use the main account.
3. Run the local WebGFA server on `PORT=8330 HOST=127.0.0.1`.
4. Sign in to WebGFA as an admin account in that worktree's database.
5. Open `/games/roblox/` and press `Play through WebGFA (test)`.
6. Open `/games/roblox/play/www.roblox.com/Login` directly if the iframe login is awkward.
7. Sign in with the disposable account without submitting any captcha for the automated test.
8. Open a game page, press `Play in browser`, and keep DevTools Network open.
9. Record the exact WebSocket or WebTransport URL, status, and whether the game reaches a live server.
10. Test once with the Roblox DNS-block rule and once without it.

## Risks

- All proxied users share the WebGFA server IP. Roblox rate limits and anti-bot systems can treat concurrent users as one source.
- The login, captcha, CSRF, cookie, and engine flows have not been tested while signed in.
- The home shell renders incompletely under the proxy.
- A captcha asset can load while the challenge iframe stays absent until Roblox decides to show it.
- PerimeterX traffic still emits a console `SecurityError: This is an invalid domain` in some nested contexts. The main login page and form still render.
- Live WebTransport joins are expected to fail on the current HTTP/1.1 server.
- The prototype forwards official Roblox traffic through WebGFA. Review Roblox's terms and the beta's browser requirements before broader use.
