// Keeps sign-ins to the proxied app tools (Spotify, TikTok, Netflix, ...) with the WebGFA account, so signing in on a
// school Chromebook also signs you in at home. Each app's cookies and localStorage are encrypted here, in the
// browser, with a key made from the WebGFA password, and the server (src/app-logins.ts) only stores the ciphertext.
//
// Loads as a plain script or with import(); either way it sets self.WebGFAAppLogins. Used by the login page, the
// sign-up dialog, the account create and reset pages, the catalog's logout, and every app tool
// (static/assets/js/scramjet-app.js).
(() => {
    if (self.WebGFAAppLogins) return;

    const KEY_DB = "webgfa-app-keys";
    const KEY_STORE = "keys";
    // OWASP's 2023 figure for PBKDF2-SHA-256. It takes about a second on a Chromebook, once per sign-in.
    const ITERATIONS = 600_000;
    const SALT_PREFIX = "webgfa-app-logins:v1:";
    const BLOB_LIMIT = 1024 * 1024;
    // keepalive requests may carry 64 KB at most, counting every one still in flight.
    const KEEPALIVE_LIMIT = 48 * 1024;
    const PUSH_INTERVAL_MS = 30_000;
    const PROMPT_SNOOZE_MS = 14 * 24 * 60 * 60 * 1000;
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const canCrypt = () => Boolean(self.crypto?.subtle && self.indexedDB);
    const userId = username => String(username).toLowerCase();

    // ---------- The key, kept in IndexedDB ----------

    // A CryptoKey stored in IndexedDB stays non-extractable: this origin can encrypt and decrypt with it, but no
    // script can read its bytes back out.
    function keyStore(mode, run, create = true) {
        return new Promise((resolve, reject) => {
            const open = indexedDB.open(KEY_DB, 1);
            open.onupgradeneeded = () => {
                if (create) open.result.createObjectStore(KEY_STORE);
                else open.transaction.abort();
            };
            open.onerror = () => reject(open.error);
            open.onsuccess = () => {
                const db = open.result;
                try {
                    const tx = db.transaction(KEY_STORE, mode);
                    const request = run(tx.objectStore(KEY_STORE));
                    tx.oncomplete = () => { db.close(); resolve(request?.result); };
                    tx.onabort = () => { db.close(); reject(tx.error); };
                } catch (error) {
                    db.close();
                    reject(error);
                }
            };
        });
    }

    async function deriveKey(username, password) {
        const material = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveKey"]);
        return crypto.subtle.deriveKey(
            { name: "PBKDF2", hash: "SHA-256", iterations: ITERATIONS, salt: encoder.encode(SALT_PREFIX + userId(username)) },
            material,
            { name: "AES-GCM", length: 256 },
            false,
            ["encrypt", "decrypt"],
        );
    }

    async function saveKey(username, key) {
        await keyStore("readwrite", store => store.put({ key, savedAt: Date.now() }, userId(username)));
    }

    // Called with the password wherever it's typed: login, sign-up, account creation and password reset.
    // Never throws, so a browser without WebCrypto still signs in.
    async function remember(username, password) {
        if (!canCrypt() || !username || !password) return null;
        try {
            const key = await deriveKey(username, password);
            await saveKey(username, key);
            return key;
        } catch (error) {
            console.warn("Couldn't keep the app sync key", error);
            return null;
        }
    }

    async function getKey(username) {
        if (!canCrypt()) return null;
        try {
            const entry = await keyStore("readonly", store => store.get(userId(username)));
            return entry?.key instanceof CryptoKey ? entry.key : null;
        } catch { return null; }
    }

    // Drops every stored key except the signed-in account's. With no username, drops them all (logout).
    async function forget(keepUsername) {
        if (!canCrypt()) return;
        const keep = keepUsername ? userId(keepUsername) : null;
        try {
            await keyStore("readwrite", store => {
                const cursor = store.openKeyCursor();
                cursor.onsuccess = () => {
                    const at = cursor.result;
                    if (!at) return;
                    if (at.key !== keep) store.delete(at.key);
                    at.continue();
                };
                return cursor;
            });
        } catch { /* nothing stored */ }
    }

    // ---------- Encryption ----------

    function toBase64(bytes) {
        let text = "";
        for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        return btoa(text);
    }
    function fromBase64(text) {
        const raw = atob(text);
        const bytes = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
        return bytes;
    }
    // Binding the account and app into each blob means a copy moved to another account or app fails to decrypt.
    const additionalData = (username, app) => encoder.encode(userId(username) + "\n" + app);

    async function encrypt(key, username, app, value) {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const ct = await crypto.subtle.encrypt(
            { name: "AES-GCM", iv, additionalData: additionalData(username, app) },
            key,
            encoder.encode(JSON.stringify(value)),
        );
        return { v: 1, iv: toBase64(iv), ct: toBase64(new Uint8Array(ct)) };
    }

    async function decrypt(key, username, app, blob) {
        if (blob?.v !== 1 || typeof blob.iv !== "string" || typeof blob.ct !== "string") throw new Error("Unknown format");
        const plain = await crypto.subtle.decrypt(
            { name: "AES-GCM", iv: fromBase64(blob.iv), additionalData: additionalData(username, app) },
            key,
            fromBase64(blob.ct),
        );
        return JSON.parse(decoder.decode(plain));
    }

    async function sha256(text) {
        const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
        return Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
    }

    // ---------- Server ----------

    async function api(path, init = {}) {
        const res = await fetch("/api/app-logins" + path, { credentials: "same-origin", cache: "no-store", ...init });
        const body = await res.json().catch(() => ({}));
        return { ok: res.ok, status: res.status, body };
    }
    const jsonInit = (method, value, extra = {}) => ({
        method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(value), ...extra,
    });

    // Names the account a request is for. If another one has logged in since this page opened, the server refuses with
    // {wrongUser: true} instead of handing over or replacing that account's copy.
    const forUser = username => "?user=" + encodeURIComponent(username);

    async function verifyPassword(password) {
        return api("/verify", jsonInit("POST", { password }));
    }

    // A password reset on a device that still holds the old key: decrypt every synced app with the old key and
    // store it again under the new one, so other devices keep their sign-ins once they learn the new password.
    async function reencrypt(username, oldKey, newKey) {
        const list = await api(forUser(username));
        if (!list.ok) return;
        for (const app of Object.keys(list.body.apps ?? {})) {
            try {
                const path = "/" + encodeURIComponent(app) + forUser(username);
                const remote = await api(path);
                if (!remote.ok) continue;
                const value = await decrypt(oldKey, username, app, remote.body.blob);
                await api(path, jsonInit("PUT", await encrypt(newKey, username, app, value)));
            } catch { /* this device's next push for that app overwrites it */ }
        }
    }

    // Called by the reset page after the server accepted a new password.
    async function passwordChanged(username, newPassword) {
        if (!canCrypt()) return;
        const oldKey = await getKey(username);
        const newKey = await remember(username, newPassword);
        if (!oldKey || !newKey) return;
        try {
            const me = await fetch("/api/spotify-web/me", { credentials: "same-origin", cache: "no-store" }).then(res => res.json());
            if (me.user && userId(me.user) === userId(username)) await reencrypt(me.user, oldKey, newKey);
        } catch { /* offline: the next push overwrites */ }
    }

    // ---------- One app's sync, on its tool page ----------

    // Scramjet stores a proxied page's localStorage in the real localStorage as "<host>@<key>".
    const hostMatches = (host, domains) => domains.some(domain => host === domain || host.endsWith("." + domain));
    function storageHost(key) {
        const at = key.indexOf("@");
        if (at <= 0) return null;
        const host = key.slice(0, at).replace(/:\d+$/, "").toLowerCase();
        return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(host) ? host : null;
    }
    function appStorageKeys(domains) {
        const keys = [];
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            const host = key && storageHost(key);
            if (host && hostMatches(host, domains)) keys.push(key);
        }
        return keys;
    }

    // Same input, same text: object keys sorted, so the hash only changes when the data does.
    function stable(value) {
        if (Array.isArray(value)) return "[" + value.map(stable).join(",") + "]";
        if (value && typeof value === "object") {
            return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + stable(value[key])).join(",") + "}";
        }
        return JSON.stringify(value);
    }

    // Asks the Scramjet service worker (static/scramjet/sw.js), which holds the proxy's cookie jar.
    function askWorker(worker, message, ms = 8000) {
        return new Promise((resolve, reject) => {
            const channel = new MessageChannel();
            const timer = setTimeout(() => reject(new Error("The service worker didn't answer.")), ms);
            channel.port1.onmessage = event => {
                clearTimeout(timer);
                if (event.data?.ok) resolve(event.data);
                else reject(new Error(event.data?.error || "The service worker refused."));
            };
            worker.postMessage({ type: "webgfa-app-cookies", ...message }, [channel.port2]);
        });
    }

    // A worker updated by this page load may still be installing behind the old one. Use the newest.
    async function newestWorker(registration) {
        const pending = registration.installing ?? registration.waiting;
        if (pending) {
            await new Promise(resolve => {
                const timer = setTimeout(resolve, 5000);
                pending.addEventListener("statechange", () => {
                    if (pending.state === "activated" || pending.state === "redundant") { clearTimeout(timer); resolve(); }
                });
            });
        }
        return registration.active;
    }

    // Keys in localStorage that remember this device's sync. Nothing secret: times and a hash.
    // Accounts named like one of the other keys below get a longer one, so their sync times can't overwrite it.
    const MARKER_NAMES = ["owner", "owner-id", "cleared", "snooze"];
    const metaKey = (username, app) => {
        const id = userId(username);
        return `webgfa-app-sync.${MARKER_NAMES.includes(id) ? "user." : ""}${id}.${app}`;
    };
    const ownerKey = app => `webgfa-app-sync.owner.${app}`;
    // {name, id}: the owner's id on the server, which survives a rename. Only counts while name matches ownerKey, since
    // pages from before it was added write ownerKey alone.
    const ownerIdKey = app => `webgfa-app-sync.owner-id.${app}`;
    // A new random value each time another account's sign-in is cleared here, so a tab that was open before can tell.
    const clearedKey = app => `webgfa-app-sync.cleared.${app}`;
    const snoozeKey = username => `webgfa-app-sync.snooze.${userId(username)}`;
    function readJson(key) {
        try { return JSON.parse(localStorage.getItem(key) ?? "null"); } catch { return null; }
    }
    function writeJson(key, value) {
        try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* full or blocked storage */ }
    }

    // The prompt for a signed-in account with no key on this device (signed in before sync existed, or on a device
    // that kept the session but not the key). Built from the tool page's own classes so it matches #gate and #start.
    function askForPassword(ui, { name, reason }) {
        const prefix = (ui.status.className.match(/([a-z]+)-status/) || [])[1] || "sp";
        const panel = document.createElement("section");
        panel.className = `wg-panel ${prefix}-gate wg-rise`;
        panel.id = "app-sync";
        panel.innerHTML = `
            <h2>Keep ${name} signed in on every device</h2>
            <p class="${prefix}-muted"></p>
            <form class="${prefix}-sync-form" novalidate>
                <div class="wg-field">
                    <label for="app-sync-password">WebGFA password</label>
                    <input id="app-sync-password" type="password" autocomplete="current-password" required maxlength="100">
                </div>
                <p class="${prefix}-status" role="status"></p>
                <div class="${prefix}-actions">
                    <button class="wg-btn" type="submit">Turn on sync</button>
                    <button class="wg-btn wg-btn--ghost" type="button" data-later>Not now</button>
                </div>
            </form>`;
        panel.querySelector("p").textContent = reason;
        ui.start.before(panel);
        ui.start.hidden = true;
        const form = panel.querySelector("form");
        const input = form.querySelector("input");
        const note = form.querySelector('[role="status"]');
        const buttons = form.querySelectorAll("button");
        input.focus();
        return new Promise(resolve => {
            const done = key => {
                panel.remove();
                ui.start.hidden = false;
                resolve(key);
            };
            form.querySelector("[data-later]").addEventListener("click", () => {
                writeJson(snoozeKey(ui.username), Date.now());
                done(null);
            });
            form.addEventListener("submit", async event => {
                event.preventDefault();
                if (!input.value) { note.textContent = "Type your WebGFA password."; note.dataset.tone = "error"; return; }
                buttons.forEach(button => { button.disabled = true; });
                delete note.dataset.tone;
                note.textContent = "Checking…";
                try {
                    const check = await verifyPassword(input.value);
                    if (!check.ok) throw new Error(check.body.error || "That didn't work. Try again.");
                    note.textContent = "Turning on sync…";
                    const key = await remember(ui.username, input.value);
                    if (!key) throw new Error("This browser can't encrypt your sign-ins.");
                    done(key);
                } catch (error) {
                    note.textContent = error.message;
                    note.dataset.tone = "error";
                    buttons.forEach(button => { button.disabled = false; });
                    input.select();
                }
            });
        });
    }

    // ui: { username, status, start } where status and start are the tool page's #status and #start.
    function appSync({ app, name, domains, ui }) {
        const username = ui.username;
        let key = null;
        let remote = null;
        let remoteData = null;
        let worker = null;
        let accountId = null;
        let idReady = null;
        let cleared = null;
        let pushing = null;
        let again = false;

        function loadAccountId() {
            idReady = api(forUser(username), { signal: AbortSignal.timeout(8000) }).then(res => {
                if (res.ok && typeof res.body.owner === "string") accountId = res.body.owner;
            }).catch(() => {});
            return idReady;
        }

        // Whose sign-in this device holds: "nobody" (never marked), "me", "other", or "unknown" when the device has an
        // owner's id and this account's couldn't be fetched. A name alone doesn't settle it, because names get reused.
        function holder() {
            let name = localStorage.getItem(ownerKey(app));
            if (name === null) return "nobody";
            // Older pages wrote the account "owner"'s sync times over its marker.
            if (name.startsWith("{")) name = "owner";
            const mark = readJson(ownerIdKey(app));
            const id = mark?.name === name && typeof mark.id === "string" ? mark.id : null;
            if (id) return !accountId ? "unknown" : id === accountId ? "me" : "other";
            return name === userId(username) ? "me" : "other";
        }

        function markMine() {
            const name = userId(username);
            if (accountId) {
                localStorage.removeItem(ownerIdKey(app));
                writeJson(ownerIdKey(app), { name, id: accountId });
            }
            localStorage.setItem(ownerKey(app), name);
        }

        async function readRemote() {
            const res = await api("/" + encodeURIComponent(app) + forUser(username));
            if (res.status === 404) return null;
            if (!res.ok) throw new Error("HTTP " + res.status);
            return res.body;
        }

        // Before the app opens: make sure there's a key and fetch this account's copy.
        async function prepare() {
            loadAccountId(); // restore() waits for it
            if (!canCrypt()) return;
            await forget(username);
            key = await getKey(username);
            if (!key) {
                const snoozed = Number(readJson(snoozeKey(username))) || 0;
                if (Date.now() - snoozed < PROMPT_SNOOZE_MS) return;
                key = await askForPassword(ui, {
                    name,
                    reason: `Type your WebGFA password once and your ${name} sign-in follows your WebGFA account, `
                        + "so you stay signed in at school and at home. It's encrypted on this device with your password "
                        + "before it's saved.",
                });
                if (!key) return;
            }
            try {
                remote = await readRemote();
            } catch {
                // Offline or a server error: this device can't tell whether another one saved something newer, so
                // it doesn't upload this time either.
                key = null;
                return;
            }
            if (!remote) return;
            try {
                remoteData = await decrypt(key, username, app, remote.blob);
            } catch {
                // Usually the WebGFA password changed on another device. Ask again rather than overwrite a copy
                // another device can still read.
                key = null;
                await keyStore("readwrite", store => store.delete(userId(username))).catch(() => {});
                key = await askForPassword(ui, {
                    name,
                    reason: `Your ${name} sign-in was saved with a different WebGFA password. Type your current `
                        + "password to keep syncing it.",
                });
                if (!key) return;
                try { remoteData = await decrypt(key, username, app, remote.blob); }
                catch { remoteData = null; /* saved with an old password: this device's next push replaces it */ }
            }
        }

        async function snapshot() {
            const { cookies } = await askWorker(worker, { op: "get", domains });
            const storage = {};
            for (const storageKey of appStorageKeys(domains)) storage[storageKey] = localStorage.getItem(storageKey);
            return { app, cookies, localStorage: storage };
        }

        async function replaceLocal(data) {
            const cookies = data && typeof data.cookies === "object" ? data.cookies : {};
            await askWorker(worker, { op: "replace", domains, cookies });
            for (const storageKey of appStorageKeys(domains)) localStorage.removeItem(storageKey);
            for (const [storageKey, value] of Object.entries(data?.localStorage ?? {})) {
                const host = storageHost(storageKey);
                if (!host || !hostMatches(host, domains) || typeof value !== "string") continue;
                try { localStorage.setItem(storageKey, value); } catch { /* full storage */ }
            }
        }

        // What the server held when this page last read or wrote it. Pushes name its time (?base=), so a page left
        // open on one device can't silently overwrite a newer sign-in from another: the server refuses, and this
        // page merges. Kept in memory only, since it holds cookie values.
        const EMPTY = { cookies: {}, localStorage: {} };
        let base = { updatedAt: 0, data: EMPTY };
        const section = (data, name) => (data && typeof data[name] === "object" && data[name]) || {};

        // After Scramjet's worker is running and before the app's first page loads. Throws when this device may hold
        // another account's sign-in that couldn't be cleared, or can't remember whose sign-in it is about to hold.
        // Then the app must not open.
        async function restore(registration) {
            await (idReady ?? loadAccountId());
            if (holder() === "unknown") await loadAccountId();
            const held = holder();
            if (held === "unknown") {
                throw new Error(`WebGFA couldn't check whose ${name} sign-in is on this device. Reload to try again.`);
            }
            if (held === "nobody") {
                // The next account here would find an unmarked sign-in and keep it.
                try { markMine(); } catch (error) {
                    throw new Error(`WebGFA couldn't save whose ${name} sign-in this device holds, because the browser's storage is full or blocked. Free up some space, then reload to try again.`, { cause: error });
                }
            }
            cleared = localStorage.getItem(clearedKey(app));
            // Only another account's sign-in is ever cleared, with or without a key: "Not now" and a failed fetch leave
            // the player's own alone.
            if (key || held === "other") worker = await newestWorker(registration);
            if (held === "other") {
                try {
                    if (!worker) throw new Error("No service worker.");
                    // Before clearing, so a tab that finds the sign-in gone also finds the new value.
                    cleared = Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-");
                    localStorage.removeItem(clearedKey(app));
                    localStorage.setItem(clearedKey(app), cleared);
                    await replaceLocal(null);
                    // Forget what this account last synced here too, so its own copy loads below or on a later visit.
                    localStorage.removeItem(metaKey(username, app));
                    markMine();
                } catch (error) {
                    throw new Error(`WebGFA couldn't clear another account's ${name} sign-in from this device. Reload to try again.`, { cause: error });
                }
            }
            if (!key) {
                try { markMine(); } catch { /* full or blocked storage */ }
                return;
            }
            if (!worker) { key = null; return; }
            // A deploy can replace the worker while the app is open, and the old one never answers again.
            const first = worker;
            worker = { postMessage: (...args) => (registration.active ?? first).postMessage(...args) };
            const meta = readJson(metaKey(username, app)) ?? {};
            try {
                markMine();
                if (remoteData && remote && !(meta.syncedAt >= remote.updatedAt)) {
                    ui.setStatus(`Loading your ${name} sign-in…`);
                    await replaceLocal(remoteData);
                    writeJson(metaKey(username, app), { syncedAt: remote.updatedAt, hash: await sha256(stable(await snapshot())) });
                }
                // A copy that didn't decrypt (saved under an old password) counts as empty, so the next push replaces it.
                if (remote) base = { updatedAt: remote.updatedAt, data: remoteData ?? EMPTY };
            } catch (error) {
                // An older Scramjet worker without the sync handler (it updates within minutes). Skip sync this time.
                console.warn(`[${app}] App sign-in sync is off for now`, error);
                key = null;
            }
        }

        // Fit the blob under the server's cap by leaving out the biggest localStorage values. Cookies always go.
        async function sealed(data) {
            let blob = await encrypt(key, username, app, data);
            const storage = { ...data.localStorage };
            const bySize = Object.keys(storage).sort((a, b) => storage[b].length - storage[a].length);
            while (JSON.stringify(blob).length > BLOB_LIMIT && bySize.length) {
                delete storage[bySize.shift()];
                blob = await encrypt(key, username, app, { ...data, localStorage: storage });
            }
            return JSON.stringify(blob).length > BLOB_LIMIT ? null : blob;
        }

        const differs = (a, b) => stable(a) !== stable(b);
        // Another device saved a newer copy while this page was open. Start from that copy, put back what this page
        // changed since its base, and apply the result here too, so both devices end up with the same sign-in.
        // False when the newer copy can't be read.
        async function mergeNewer() {
            const fresh = await readRemote();
            if (!fresh) { base = { updatedAt: 0, data: EMPTY }; return true; }
            let theirs;
            try { theirs = await decrypt(key, username, app, fresh.blob); }
            catch { return false; }
            const mine = await snapshot();
            const result = {};
            for (const part of ["cookies", "localStorage"]) {
                const before = section(base.data, part), now = section(mine, part), target = { ...section(theirs, part) };
                for (const name of new Set([...Object.keys(before), ...Object.keys(now)])) {
                    if (!differs(before[name], now[name])) continue;
                    if (now[name] === undefined) delete target[name];
                    else target[name] = now[name];
                }
                const set = {}, remove = [];
                for (const name of Object.keys(target)) if (differs(target[name], now[name])) set[name] = target[name];
                for (const name of Object.keys(now)) if (!(name in target)) remove.push(name);
                result[part] = { set, remove };
            }
            await askWorker(worker, { op: "patch", domains, set: result.cookies.set, remove: result.cookies.remove });
            for (const name of result.localStorage.remove) localStorage.removeItem(name);
            for (const [name, value] of Object.entries(result.localStorage.set)) {
                const host = storageHost(name);
                if (!host || !hostMatches(host, domains) || typeof value !== "string") continue;
                try { localStorage.setItem(name, value); } catch { /* full storage */ }
            }
            base = { updatedAt: fresh.updatedAt, data: theirs };
            return true;
        }

        async function pushOnce(leaving) {
            for (let attempt = 0; attempt < 3; attempt++) {
                const data = await snapshot();
                // Another account opened this app here since, so what this device holds isn't what this page was
                // syncing, even if this account has come back in another tab.
                if (localStorage.getItem(ownerKey(app)) !== userId(username) || localStorage.getItem(clearedKey(app)) !== cleared) {
                    key = null;
                    return;
                }
                const hash = await sha256(stable(data));
                const meta = readJson(metaKey(username, app)) ?? {};
                if (hash === meta.hash && meta.syncedAt === base.updatedAt) return;
                const blob = await sealed({ ...data, updatedAt: Date.now() });
                if (!blob) return;
                const body = JSON.stringify(blob);
                const res = await fetch(`/api/app-logins/${encodeURIComponent(app)}${forUser(username)}&base=${base.updatedAt}`, {
                    method: "PUT",
                    credentials: "same-origin",
                    headers: { "Content-Type": "application/json" },
                    body,
                    // Lets the upload finish after the tab closes. Big ones can't, so they rely on the 30 s timer.
                    keepalive: leaving && body.length <= KEEPALIVE_LIMIT,
                });
                if (res.status === 409) {
                    // A closing page can't merge. Dropping its upload is safe: the newer copy stays, and this device
                    // loads it next time.
                    if (leaving) return;
                    // Saved with a different WebGFA password, so it was changed on another device. Leave the copy that
                    // device can read alone and stop syncing here; prepare() asks for the password on the next visit.
                    if (!await mergeNewer()) { key = null; return; }
                    continue;
                }
                // Another account logged in while this page stayed open.
                if (res.status === 403 && (await res.json().catch(() => ({}))).wrongUser) { key = null; return; }
                if (!res.ok) return;
                const { updatedAt } = await res.json().catch(() => ({}));
                if (typeof updatedAt !== "number") return;
                base = { updatedAt, data };
                writeJson(metaKey(username, app), { syncedAt: updatedAt, hash });
                return;
            }
        }

        function push(leaving = false) {
            if (!key || !worker) return Promise.resolve();
            if (pushing) { again = true; return pushing; }
            pushing = pushOnce(leaving)
                .catch(error => console.warn(`[${app}] Couldn't sync the sign-in`, error))
                .finally(() => {
                    pushing = null;
                    if (again) { again = false; push(leaving); }
                });
            return pushing;
        }

        function startPushing() {
            if (!key || !worker) return;
            setInterval(() => push(), PUSH_INTERVAL_MS);
            document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") push(true); });
            addEventListener("pagehide", () => push(true));
        }

        return { prepare, restore, startPushing, push };
    }

    async function debugStatus(username) {
        if (!username || username === "guest") return { keyPresent: false, lastSyncByApp: {} };
        // Count the key's record without reading the CryptoKey. Only export sync timestamps from metadata.
        const keyPresent = Boolean(await keyStore("readonly", store => store.count(userId(username)), false).catch(() => 0));
        const lastSyncByApp = {};
        for (const app of ["spotify-web", "tiktok", "netflix", "disney-plus", "prime-video", "geforce-now", "xbox", "instagram"]) {
            const time = readJson(metaKey(username, app))?.syncedAt;
            lastSyncByApp[app] = Number.isFinite(time) ? time : null;
        }
        return { keyPresent, lastSyncByApp };
    }

    self.WebGFAAppLogins = { remember, saveKey, getKey, forget, passwordChanged, deriveKey, encrypt, decrypt, appSync, debugStatus };
})();
