# Roblox Web Play proxy prototype

Admin-only prototype prefix: `/games/roblox/play/<host>/<path>`.

This is local evidence from December 4, 2026. It is not deployed and has not been tested with a signed-in Roblox account.

## What works

- WebGFA checks the current database session for an exact `admin` permission on every proxied HTTP request, runtime script, service worker script, and WebSocket upgrade.
- Non-admin and guest HTTP requests return `403`. Non-admin and guest WebSocket upgrades also return `403`.
- Invalid hosts return `400` for an admin and `403` for everyone else. Invalid WebSocket hosts now return a clean `400` instead of hanging.
- The signed-out Roblox home renders its hero, game rails, cards, fonts, and images. Roblox's landing bundle reads `window.location.pathname` directly, so the proxy patches only pathname reads in the public `SduiLandingPage` bundle. Arbitrary JavaScript is not rewritten.
- A Natural Disaster Survival detail page renders through the proxy.
- The login page renders one username field and one password field. It preloads CaptchaCore, Challenge, Captcha, and PerimeterX assets plus `apis.rbxcdn.com/captcha/v1/metadata`. No credentials were entered and the login form was not submitted, so Roblox did not instantiate a visible challenge iframe.
- The launcher keeps the direct Roblox link for everyone and shows the admin-only proxy button and iframe to admins.
- Framing headers and `frame-ancestors` are removed. Other CSP directives remain and receive the proxy origin where needed.
- Roblox cookies are renamed with `rblx1_` keys, tagged with their original host and path, and scoped under the proxy prefix. Path matching now uses the original Roblox path.
- Browser requests forward all ordinary headers except hop-by-hop headers, cookies, proxy forwarding headers, client IP headers, `uid`, and the local host. Chrome client hints and `x-csrf-token` reach Roblox unchanged.
- WebGFA never adds `X-Forwarded-For`. It drops incoming IP forwarding headers and never exposes the WebGFA `uid` cookie upstream.

## Verification

The final Edge run used:

```text
--host-resolver-rules=MAP *.roblox.com ~NOTFOUND, MAP *.rbxcdn.com ~NOTFOUND, MAP roblox.com ~NOTFOUND
```

The run made 879 requests to the local proxy origin and zero direct requests to an allowlisted Roblox or captcha host. The browser contacted Google Fonts, Google Analytics, and Sentry directly. None is a general proxy target.

See [final-browser-evidence.json](./final-browser-evidence.json), [observed-hosts.json](./observed-hosts.json), [access-evidence.json](./access-evidence.json), and [transport-analysis.json](./transport-analysis.json).

Screenshots:

- [Launcher and iframe](./launcher-admin-proxy-final.png)
- [Signed-out home, with DNS blocked](./proxy-home-signed-out-final.png)
- [Signed-out game page, with DNS blocked](./proxy-game-signed-out-final.png)
- [Signed-out login page, with DNS blocked](./proxy-login-signed-out-final.png)
- [Earlier Web Play shell redirect](./proxy-webplay-shell-dns-block.png)

The login evidence includes dummy text typed into the form after load. No sign-in request was submitted.

## Access checks

See [access-evidence.json](./access-evidence.json).

| Path | Admin | Non-admin | Guest |
| --- | ---: | ---: | ---: |
| Proxied Roblox page | 200 | 403 | 403 |
| Service worker | 200 | 403 | 403 |
| Runtime bootstrap | 200 | 403 | 403 |
| Arbitrary host | 400 | 403 | 403 |

The admin WebSocket handshake reached `realtime.roblox.com` and returned that upstream's `404` for its bare root. Non-admin and guest WebSocket attempts returned local `403`. An invalid WebSocket host returned local `400` to the admin.

## Header privacy evidence

The test server supported `WEBGFA_ROBLOX_HEADER_TRACE` for a names-only trace. It stores header names and cookie names, never values, bodies, passwords, or tokens. See [upstream-header-names-summary.json](./upstream-header-names-summary.json) and [upstream-header-names.jsonl](./upstream-header-names.jsonl).

The final trace has 511 entries. It found:

- No `uid` header.
- No `uid` cookie name.
- No `forwarded`, `x-forwarded-*`, `x-real-ip`, or other client IP header.
- `x-csrf-token` present in upstream requests.
- Chrome `sec-ch-ua` client hints present in upstream requests.
- No `.ROBLOSECURITY` cookie during the signed-out run.

Observed cookie names include `GuestData`, `RBXEventTrackerV2`, `RBXPaymentFlowContext`, `RBXRoute_sp`, `RBXSource`, `RBXcb`, `rbx-ip2`, and PerimeterX/Google analytics cookies.

## Host policy

The exact host `roblox-poc.global.ssl.fastly.net` is allowed. It is a specific Roblox asset host, so this does not allow arbitrary `fastly.net` hosts.

These suffixes and their subdomains are allowed:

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

The final signed-out run observed these proxied hosts:

```text
www.roblox.com
auth.roblox.com
apis.roblox.com
games.roblox.com
locale.roblox.com
badges.roblox.com
thumbnails.roblox.com
voice.roblox.com
lms.roblox.com
metrics.roblox.com
ecsv2.roblox.com
pulsar.roblox.com
assetdelivery.roblox.com
assetdelivery.sitetest3.robloxlabs.com
cdn.foundation.roblox.com
roblox-poc.global.ssl.fastly.net
regional *.roblox.com game servers
*/rbxcdn.com hosts:
  apis.rbxcdn.com
  css.rbxcdn.com
  fts.rbxcdn.com
  images.rbxcdn.com
  js.rbxcdn.com
  sc0ak.rbxcdn.com
  static.rbxcdn.com
  tr.rbxcdn.com
client.px-cloud.net
collector-pxbf8propw.px-cloud.net
ift.px-cloud.net
```

The Web Play shell and login page also exercise `play.roblox.com`, `auth.roblox.com`, `users.roblox.com`, `realtime.roblox.com`, and captcha hosts depending on the current rollout and account state.

## Game transport

The current public `WebClient.js` engine wrapper exposes both a WebTransport probe and Emscripten's WebSocket bridge.

The probe constructs:

```js
new WebTransport(url, { allowPooling: false, requireUnreliable: true })
```

The wrapper exports `js_web_client_start_webtransport_probe` and `js_web_client_take_webtransport_probe_result` to WASM. It also exports WebSocket open, binary send, text send, message, error, close, and delete functions. The wrapper contains no `RTCDataChannel` or `RakNet` identifiers.

WebGFA can pipe WebSocket traffic after the signed-in join assignment provides the exact URL. The server currently listens on HTTP/1.1, so it cannot terminate HTTP/3 WebTransport or forward QUIC streams and datagrams. The injected runtime maps a WebTransport URL under the proxy prefix, which makes the capability probe time out against this server.

The exact live game-server URL and the signed-in engine's final transport choice remain unverified without an owner login. The signed-out pages only exposed a separate `realtime.roblox.com` SignalR root, which returns upstream `404` even on the direct Roblox site.

A school DNS or URL filter sees the WebSocket URL as the WebGFA server origin and can pass it through. WebTransport is UDP over HTTP/3. A normal URL proxy cannot carry it. A DNS-only filter may miss a connection made directly to a bare IP, but the current browser still needs a hostname for TLS, so this must be measured with the final signed-in endpoint. A bare-IP WebTransport URL is the only case where DNS filtering may not block it.

## Owner test steps

1. Use the disposable Roblox account. Do not use the primary account.
2. Start this worktree's local server with `PORT=8330 HOST=127.0.0.1`.
3. Sign in to WebGFA as an admin in this worktree's database.
4. Open `/games/roblox/` and press `Play through WebGFA (test)`.
5. Sign in to Roblox manually. Do not submit a captcha in an automated test.
6. Open a game page and press `Play in browser`.
7. Keep DevTools Network open and filter by WS, WebTransport, `qdmux`, and the Roblox game-server host.
8. Record the exact join URL, protocol, status, and whether the engine reaches a live server.
9. Repeat with:

```text
--host-resolver-rules=MAP *.roblox.com ~NOTFOUND, MAP *.rbxcdn.com ~NOTFOUND, MAP roblox.com ~NOTFOUND
```

10. If the endpoint is WebSocket, expect the proxy path to carry it. If it is WebTransport, the current server needs an HTTP/3 listener and a QUIC tunnel before gameplay can pass through WebGFA.

## Limitations and risks

- Signed-in Roblox authentication, CSRF rotation, captcha completion, and live gameplay remain untested.
- The login page loads the captcha stack and metadata, but no visible challenge iframe appears before submit.
- PerimeterX still emits `SecurityError: This is an invalid domain` in a nested context. The login form and its assets remain usable.
- The home landing bundle needs one narrow pathname rewrite. Roblox can rename that bundle in a future rollout.
- The bare `realtime.roblox.com` SignalR handshake returns upstream `404` in both direct and proxied runs. A valid signed-in SignalR endpoint still needs testing.
- WebTransport needs HTTP/3 termination and QUIC forwarding. WebSocket is the practical transport path for this HTTP/1.1 prototype.
- All proxied users share the WebGFA server IP. Roblox rate limits and anti-bot systems can treat concurrent users as one source.
- The prototype forwards official Roblox traffic through WebGFA. Review Roblox's terms and the beta's browser requirements before opening it beyond the owner.