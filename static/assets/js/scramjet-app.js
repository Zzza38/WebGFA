// Opens a real website (Spotify, TikTok) through Scramjet. The page sets up Scramjet (its service worker has scope
// /scramjet/ only), points bare-mux at the libcurl transport and this site's Wisp relay, then shows the website in
// one full-window frame. src/spotify-web.ts serves the files and runs the relay. Each tool page calls
// scramjetApp({...}) with its own settings; static/tools/spotify-web/main.js lists them.
//
// Why a frame and not a navigation of this page: bare-mux keeps the transport in a SharedWorker owned by the page
// that made it. When that page navigates away, Chrome leaves the worker half-shut, the next page reattaches to it,
// and every request hangs. Keeping this page alive keeps the worker alive.
//
// The page needs these elements: #gate (shown when signed out), #start, #status, #open, #new-tab, and for each
// entry in signInNotes an #<id> note with #<id>-back and #<id>-dismiss buttons.
//
// The app's frame sits in a shadow root, out of reach of styles added to the tab. The page still styles it with a
// #<frameId> rule in its own stylesheet, and that rule is copied into the root.
//
// Sign-ins follow the WebGFA account to other devices (static/assets/js/app-logins.js): the cookies and localStorage
// of syncDomains (default: domains) are encrypted with the WebGFA password and saved under the tool's folder name.
window.scramjetApp = ({ name, home, domains, syncDomains = domains, path, warmup, frameId, frameAllow = "autoplay; fullscreen; clipboard-write", signInNotes = [], onStartupWait }) => {
    const PREFIX = "/scramjet/go/";
    const LIB = "/tools/spotify-web/lib";
    const $ = id => document.getElementById(id);
    const status = (text, tone) => {
        $("status").textContent = text;
        if (tone) $("status").dataset.tone = tone; else delete $("status").dataset.tone;
    };

    const isOwn = url => url.protocol === "https:"
        && domains.some(domain => url.hostname === domain || url.hostname.endsWith("." + domain));

    // Where to land. "?to=" holds an encoded URL: the last page shown here, or the page a proxied tab wanted when it
    // had to come through here first. Only this website's pages are accepted, so this page can't be used as a link
    // that opens anything else.
    function target() {
        const to = new URLSearchParams(location.search).get("to");
        if (!to) return home;
        try {
            const url = new URL(decodeURIComponent(to));
            if (isOwn(url)) return url.href;
        } catch { /* fall through */ }
        return home;
    }

    // A page shown inside an about:blank tab has no service worker, so Scramjet can't run there.
    function canRunHere() {
        return "serviceWorker" in navigator && /^https?:$/.test(location.protocol) && window.isSecureContext;
    }

    async function waitForActive(registration) {
        if (registration.active) return;
        const worker = registration.installing ?? registration.waiting;
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("The service worker took too long to start.")), 20_000);
            worker.addEventListener("statechange", () => {
                if (worker.state === "activated") { clearTimeout(timer); resolve(); }
                if (worker.state === "redundant") { clearTimeout(timer); reject(new Error("The service worker failed to install.")); }
            });
        });
    }

    // The site's own origin, from the server. It differs from this page's origin under the S3 launcher, where
    // pages come from the site through the launcher's worker but websockets can't: Wisp then connects to the
    // site directly, and the Scramjet worker is told where the site is (see static/scramjet/sw.js).
    let site = location.origin;

    // Scramjet's database ("$scramjet", version 1) only gets its tables when it's first created. If something
    // recreated it without them (save sync restored it from a backup before it learned to skip it), every
    // proxied page fails with "One of the specified object stores was not found", and Scramjet can't repair it
    // because the version never changes. So delete a database that lacks any table; init() then builds a fresh
    // one. Logins survive: Scramjet's cookies are kept in a separate database (static/scramjet/sw.js).
    const SCRAMJET_STORES = ["config", "cookies", "publicSuffixList", "redirectTrackers", "referrerPolicies"];
    async function repairScramjetDatabase() {
        if (!indexedDB.databases || !(await indexedDB.databases()).some(entry => entry.name === "$scramjet")) return;
        const broken = await new Promise(resolve => {
            const open = indexedDB.open("$scramjet");
            open.onupgradeneeded = () => { open.transaction.abort(); resolve(false); };
            open.onerror = () => resolve(false);
            open.onsuccess = () => {
                const names = open.result.objectStoreNames;
                const missing = SCRAMJET_STORES.some(store => !names.contains(store)) || open.result.version !== 1;
                open.result.close();
                resolve(missing);
            };
        });
        if (!broken) return;
        // The worker may hold the database open, which blocks the delete. It's registered again right after.
        // Without one, the browser answers with the site's own worker, which has to stay.
        const registration = await navigator.serviceWorker.getRegistration("/scramjet/");
        if (registration && new URL(registration.scope).pathname === "/scramjet/") await registration.unregister();
        await new Promise(resolve => {
            const removal = indexedDB.deleteDatabase("$scramjet");
            removal.onsuccess = removal.onerror = () => resolve();
            removal.onblocked = () => setTimeout(resolve, 3000);
        });
    }

    // Scramjet 1.1's "captureErrors" debug hook wraps every .catch() callback and throws away what it returns, so
    // `promise.catch(() => fallback())` resolves to undefined instead of the fallback's result. Netflix's player
    // picks its DRM setup that way, gets undefined and spins forever. The hook is off only for the streaming sites
    // below, so Spotify, TikTok and the rest run exactly as before. Every tool saves the same Scramjet config (the
    // service worker reads the last one saved), so the list lives here and not in each tool's page.
    const SITE_FLAGS = {
        // Netflix (/tools/netflix/): its pages and the hosts its scripts come from. The rewriter checks each script's
        // own address, so a script from another host would call the hook while the page lacks it.
        "^https://([a-z0-9-]+\\.)*(netflix\\.com|nflxext\\.com|nflxso\\.net)/": { captureErrors: false },
        // Disney+ (/tools/disney-plus/): its pages, MyDisney's login and the hosts its scripts come from
        "^https://([a-z0-9-]+\\.)*(disneyplus\\.com|disney-plus\\.net|bamgrid\\.com|disney\\.com)/": { captureErrors: false },
        "^https://(d3rvycxfmxcjh\\.cloudfront\\.net|dcf\\.espn\\.com)/": { captureErrors: false },
        // Prime Video (/tools/prime-video/): its pages, Amazon's sign-in and the hosts its scripts come from
        "^https://([a-z0-9-]+\\.)*(primevideo\\.com|amazon\\.com|media-amazon\\.com|ssl-images-amazon\\.com|siege-amazon\\.com|aiv-cdn\\.net)/": { captureErrors: false },
    };

    // App sign-in sync. Anything going wrong here leaves sync off for this visit and never stops the app opening, unless
    // this device may still hold another WebGFA account's sign-in.
    const APP = path.split("/").filter(Boolean).pop();
    let sync = null;
    // app-logins.js didn't load, and the sign-in on this device is marked with another name or with an id only it can check.
    let ownerUnchecked = false;
    // The Open button waits for this, so the app never opens before this account's sign-in is in place.
    let syncReady = Promise.resolve();
    async function loadSync() {
        await import("/assets/js/app-logins.js");
        return self.WebGFAAppLogins;
    }
    async function prepareSync(user) {
        try {
            const logins = await loadSync();
            sync = logins.appSync({
                app: APP, name, domains: syncDomains,
                ui: { username: user, status: $("status"), start: $("start"), setStatus: text => status(text) },
            });
            // Without a prepared copy, restore() still keeps another account's sign-in from opening.
            await sync.prepare().catch(error => console.warn(`[${frameId}] App sign-in sync is off`, error));
        } catch (error) {
            console.warn(`[${frameId}] App sign-in sync is off`, error);
            sync = null;
            const mark = kind => { try { return localStorage.getItem(`webgfa-app-sync.${kind}.${APP}`); } catch { return null; /* blocked storage */ } };
            const owner = mark("owner");
            ownerUnchecked = owner !== null && (owner !== user.toLowerCase() || mark("owner-id") !== null);
        }
    }

    let starting = null;
    let registration;
    let stage = "waiting for sign-in";
    let stageSince = Date.now();
    const setStage = next => {
        if (next !== stage) stageSince = Date.now();
        stage = next;
    };
    const errors = [];
    function debugError(message) {
        errors.push({ time: Date.now(), message });
        if (errors.length > 8) errors.shift();
    }
    // For the debug menu: where the proxied app is (origin and path only), where it went, and what it logged.
    // Never its cookies, storage or form contents.
    const scrub = text => window.WebGFA?.debug?.scrub?.(text) ?? String(text).slice(0, 200);
    const proxiedPlace = url => scrub(url.origin + url.pathname);
    const navigations = [];
    const pageErrors = [];
    let appFrame;
    // What the page's stylesheets give the frame: the site-wide rules for every element, then the page's own
    // #<frameId> rules, with any @media around them kept.
    function frameRules() {
        const own = rules => {
            let text = "";
            for (const rule of rules) {
                if (rule.selectorText !== undefined) {
                    // Also one name in a list, as in "#a-frame, #b-frame { … }".
                    if (rule.selectorText.split(",").some(part => part.trim() === "#" + frameId)) text += `#${frameId} { ${rule.style.cssText} }\n`;
                } else if (rule.cssRules) {
                    // @media, @supports and the like: kept around whatever is found inside.
                    const inner = own(rule.cssRules);
                    if (inner) text += `${rule.cssText.slice(0, rule.cssText.indexOf("{"))}{\n${inner}}\n`;
                }
            }
            return text;
        };
        let text = "iframe { box-sizing: border-box; scrollbar-color: var(--line-2) transparent; scrollbar-width: thin; }\n";
        for (const sheet of document.styleSheets) {
            try { text += own(sheet.cssRules); } catch { /* a stylesheet from another origin can't be read */ }
        }
        return text;
    }
    function pageError(kind, message) {
        pageErrors.push({ time: Date.now(), kind, message: scrub(message) });
        if (pageErrors.length > 30) pageErrors.shift();
    }
    const hooked = new WeakSet();
    function hookPageErrors(win) {
        try {
            if (!win || hooked.has(win)) return;
            hooked.add(win);
            const text = value => {
                try { return value instanceof win.Error || value?.message ? `${value.name}: ${value.message}` : typeof value === "string" ? value : JSON.stringify(value)?.slice(0, 300) ?? String(value); }
                catch { return "[unprintable]"; }
            };
            const original = win.console.error;
            win.console.error = function (...args) {
                try { pageError("console.error", args.slice(0, 6).map(text).join(" ")); } catch { /* keep the app's logging working */ }
                return Reflect.apply(original, this, args);
            };
            EventTarget.prototype.addEventListener.call(win, "error", event => pageError("error", event.error ? text(event.error) : event.message));
            EventTarget.prototype.addEventListener.call(win, "unhandledrejection", event => pageError("unhandled rejection", text(event.reason)));
        } catch { /* a frame on another origin can't be hooked */ }
    }
    function currentPage() {
        try {
            const path = appFrame?.contentWindow?.location.pathname ?? "";
            if (!path.startsWith(PREFIX)) return null;
            return proxiedPlace(new URL(decodeURIComponent(path.slice(PREFIX.length))));
        } catch { return null; }
    }
    (window.WebGFA ??= {}).scramjetDebugStatus = () => ({
        name, stage, stageSince, transport: "bare-mux / libcurl / Wisp",
        worker: registration?.active ?? registration?.waiting ?? registration?.installing,
        errors: errors.slice(), page: currentPage(), navigations: navigations.slice(), pageErrors: pageErrors.slice(),
    });

    // A slow launch is still allowed to complete. Never reload a running stream or a
    // sign-in page on a timer. Start timing only after the WebGFA setup prompt closes.
    let startupTimer;
    function clearStartupWait() {
        clearTimeout(startupTimer);
        onStartupWait?.(null);
    }
    async function start() {
        setStage("initializing");
        if (onStartupWait) startupTimer = setTimeout(() => {
            debugError("Still waiting after 20 seconds: " + stage);
            onStartupWait(stage);
        }, 20000);
        status(`Starting ${name}…`);
        // init() creates Scramjet's IndexedDB tables. It has to run before the service worker starts, because
        // the worker opens the same database without creating them.
        await repairScramjetDatabase();
        const { ScramjetController } = $scramjetLoadController();
        const scramjet = new ScramjetController({
            prefix: PREFIX,
            files: { wasm: LIB + "/scramjet.wasm.wasm", all: LIB + "/scramjet.all.js", sync: LIB + "/scramjet.sync.js" },
            siteFlags: SITE_FLAGS,
        });
        await scramjet.init();

        const onLauncher = site !== location.origin;
        // On the launcher, the bucket's own sw.js loads Scramjet's worker from the site (see s3/sw.js).
        const script = onLauncher ? "/sw.js?" + new URLSearchParams({ scramjet: "1", site }) : "/scramjet/sw.js";
        setStage("starting service worker");
        registration = await navigator.serviceWorker.register(script, { scope: "/scramjet/" });
        await waitForActive(registration);
        // Before the first proxied page, so it already sends this account's cookies.
        if (ownerUnchecked) throw new Error(`WebGFA couldn't check whose ${name} sign-in is on this device. Reload to try again.`);
        await sync?.restore(registration);

        const wisp = site.replace(/^http/, "ws") + "/wisp/";
        setStage("setting transport");
        const connection = new BareMux.BareMuxConnection(LIB + "/baremux/worker.js");
        await connection.setTransport(LIB + "/libcurl/index.mjs", [{ websocket: wisp }]);

        // One real request before showing the website. libcurl's wasm takes a moment to load and its first request
        // can fail while it does; this also catches a refused relay (signed out, too many tabs) with a clear error.
        status(`Connecting to ${name}…`);
        setStage("checking relay");
        const client = new BareMux.BareClient();
        for (let attempt = 1; ; attempt++) {
            try {
                const res = await client.fetch(warmup);
                await res.arrayBuffer().catch(() => {});
                break;
            } catch (error) {
                if (attempt >= 20) throw new Error(`WebGFA couldn't reach ${name}. Reload to try again.`, { cause: error });
                await new Promise(resolve => setTimeout(resolve, 500));
            }
        }

        status(`Opening ${name}…`);
        const frame = scramjet.createFrame();
        frame.frame.id = frameId;
        appFrame = frame.frame;
        frame.addEventListener("contextInit", event => hookPageErrors(event.window));
        frame.frame.addEventListener("load", () => hookPageErrors(frame.frame.contentWindow));
        frame.frame.title = name;
        frame.frame.allow = frameAllow;
        frame.frame.allowFullscreen = true;
        const host = document.createElement("div");
        host.id = frameId + "-host";
        host.dataset.frameHost = "";
        host.style.setProperty("display", "contents", "important");
        const frameStyle = document.createElement("style");
        frameStyle.textContent = frameRules();
        host.attachShadow({ mode: "open" }).append(frameStyle, frame.frame);
        // Catch the key at the window before the app's document handlers can consume it.
        const debugKey = window.WebGFA?.debug?.handleHotkey;
        const watchDebugKeys = target => {
            try {
                EventTarget.prototype.addEventListener.call(target, "keydown", debugKey, true);
            } catch { /* The app can navigate to a frame on another origin. */ }
        };
        if (debugKey) {
            frame.addEventListener("contextInit", event => {
                watchDebugKeys(frame.frame.contentWindow);
                watchDebugKeys(event.window);
            });
            frame.frame.addEventListener("load", () => watchDebugKeys(frame.frame.contentWindow));
        }
        // Remember the page in this page's address, so a reload comes back to it. On a sign-in page that refuses
        // proxies (Google's: "This browser or app may not be secure"), explain the way around it.
        frame.addEventListener("urlchange", event => {
            let url;
            try { url = new URL(event.url); } catch { return; }
            navigations.push({ time: Date.now(), page: proxiedPlace(url) });
            if (navigations.length > 10) navigations.shift();
            if (isOwn(url)) history.replaceState(null, "", "?to=" + encodeURIComponent(encodeURIComponent(url.href)));
            for (const note of signInNotes) $(note.id).hidden = !note.when(url);
        });
        // Sign-in pages that open in a popup instead (TikTok's Google and Facebook buttons) never reach the frame.
        // The service worker reports each proxied page that opens in a window of its own (static/scramjet/sw.js).
        navigator.serviceWorker.addEventListener("message", event => {
            if (event.data?.type !== "webgfa-proxied-window") return;
            let url, referrer = null;
            try {
                url = new URL(event.data.url);
                if (event.data.referrer) referrer = new URL(event.data.referrer);
            } catch { return; }
            if (referrer && !isOwn(referrer)) return;
            for (const note of signInNotes) if (note.when(url)) $(note.id).hidden = false;
        });
        for (const note of signInNotes) {
            $(note.id + "-back").addEventListener("click", () => {
                $(note.id).hidden = true;
                frame.go(note.back);
            });
            $(note.id + "-dismiss").addEventListener("click", () => { $(note.id).hidden = true; });
        }
        document.body.appendChild(host);
        document.body.classList.add("scramjet-open");
        // Appending the blank iframe can fire an initial load before navigation.
        if (onStartupWait) {
            setStage("loading the " + name + " page");
            frame.frame.addEventListener("load", () => {
                setStage("frame loaded");
                clearStartupWait();
            }, { once: true });
        }
        try { frame.go(target()); }
        catch (error) {
            host.remove();
            document.body.classList.remove("scramjet-open");
            throw error;
        }
        if (!onStartupWait) setStage("open");
        sync?.startPushing();
    }

    function open() {
        starting ??= syncReady.then(start).catch(error => {
            clearStartupWait();
            debugError(stage + " failed");
            setStage("failed");
            starting = null;
            console.error(`[${frameId}]`, error);
            status(`${name} didn't start: ` + (error?.message || error), "error");
        });
    }

    async function main() {
        let user = null;
        try {
            const res = await fetch("/api/spotify-web/me", { credentials: "same-origin", signal: AbortSignal.timeout(15000) });
            if (!res.ok) throw new Error("HTTP " + res.status);
            const me = await res.json();
            if (!me || !(me.user === null || (typeof me.user === "string" && me.user))) throw new Error("Invalid response");
            user = me.user;
            if (typeof me.site === "string" && /^https?:\/\/[^/]+$/.test(me.site)) site = me.site;
        } catch (error) {
            setStage("WebGFA account check failed");
            const reason = error.name === "TimeoutError" ? "timed out" :
                /^HTTP \d+$/.test(error.message) ? error.message : "no valid response";
            debugError(stage + " (" + reason + ")");
            $("start").hidden = false;
            status(`Couldn't check your WebGFA account (${reason}). Reload to try again.`, "error");
            $("open").textContent = "Try again";
            $("open").onclick = () => location.reload();
            return;
        }
        if (!user) {
            $("gate").hidden = false;
            // Signed out of WebGFA (or the session ended): this device shouldn't keep a key for anyone's sign-ins.
            loadSync().then(logins => logins.forget()).catch(() => {});
            return;
        }

        $("start").hidden = false;
        setStage("ready");
        $("open").addEventListener("click", open);
        $("new-tab").addEventListener("click", () => {
            // about:blank has no origin of its own in location, but its base URL is still this site.
            window.open(new URL(path + location.search, document.baseURI).href, "_blank", "noopener");
        });
        if (!canRunHere()) {
            setStage("service workers unavailable here");
            $("open").hidden = true;
            $("new-tab").hidden = false;
            status(`${name} can't run in this tab. Open it in a new tab instead.`);
            return;
        }
        setStage("preparing app sign-in sync");
        syncReady = prepareSync(user);
        await syncReady;
        open();
    }

    main();
};
