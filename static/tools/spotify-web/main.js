// Opens open.spotify.com through Scramjet. This page sets up Scramjet (its service worker has scope /scramjet/
// only), points bare-mux at the libcurl transport and this site's Wisp relay, then shows Spotify in one
// full-window frame. src/spotify-web.ts serves the files and runs the relay.
//
// Why a frame and not a navigation of this page: bare-mux keeps the transport in a SharedWorker owned by the page
// that made it. When that page navigates away, Chrome leaves the worker half-shut, the next page reattaches to it,
// and every request hangs. Keeping this page alive keeps the worker alive.
(() => {
    const PREFIX = "/scramjet/go/";
    const LIB = "/tools/spotify-web/lib";
    const HOME = "https://open.spotify.com/";
    const $ = id => document.getElementById(id);
    const status = (text, tone) => {
        $("status").textContent = text;
        if (tone) $("status").dataset.tone = tone; else delete $("status").dataset.tone;
    };

    const isSpotify = url => url.protocol === "https:" && (url.hostname === "spotify.com" || url.hostname.endsWith(".spotify.com"));

    // Where to land. "?to=" holds an encoded Spotify URL: the last page shown here, or the page a proxied tab
    // wanted when it had to come through here first. Only Spotify pages are accepted, so this page can't be used
    // as a link that opens anything else.
    function target() {
        const to = new URLSearchParams(location.search).get("to");
        if (!to) return HOME;
        try {
            const url = new URL(decodeURIComponent(to));
            if (isSpotify(url)) return url.href;
        } catch { /* fall through */ }
        return HOME;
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

    let starting = null;
    async function start() {
        status("Starting Spotify…");
        // init() creates Scramjet's IndexedDB tables. It has to run before the service worker starts, because
        // the worker opens the same database without creating them.
        const { ScramjetController } = $scramjetLoadController();
        const scramjet = new ScramjetController({
            prefix: PREFIX,
            files: { wasm: LIB + "/scramjet.wasm.wasm", all: LIB + "/scramjet.all.js", sync: LIB + "/scramjet.sync.js" },
        });
        await scramjet.init();

        const onLauncher = site !== location.origin;
        // On the launcher, the bucket's own sw.js loads Scramjet's worker from the site (see s3/sw.js).
        const script = onLauncher ? "/sw.js?" + new URLSearchParams({ scramjet: "1", site }) : "/scramjet/sw.js";
        const registration = await navigator.serviceWorker.register(script, { scope: "/scramjet/" });
        await waitForActive(registration);

        const wisp = site.replace(/^http/, "ws") + "/wisp/";
        const connection = new BareMux.BareMuxConnection(LIB + "/baremux/worker.js");
        await connection.setTransport(LIB + "/libcurl/index.mjs", [{ websocket: wisp }]);

        // One real request before showing Spotify. libcurl's wasm takes a moment to load and its first request
        // can fail while it does; this also catches a refused relay (signed out, too many tabs) with a clear error.
        status("Connecting to Spotify…");
        const client = new BareMux.BareClient();
        for (let attempt = 1; ; attempt++) {
            try {
                const res = await client.fetch("https://open.spotify.com/robots.txt");
                await res.arrayBuffer().catch(() => {});
                break;
            } catch (error) {
                if (attempt >= 20) throw new Error("WebGFA couldn't reach Spotify. Reload to try again.", { cause: error });
                await new Promise(resolve => setTimeout(resolve, 500));
            }
        }

        status("Opening Spotify…");
        const frame = scramjet.createFrame();
        frame.frame.id = "spotify-frame";
        frame.frame.title = "Spotify";
        frame.frame.allow = "encrypted-media; autoplay; fullscreen; clipboard-write";
        frame.frame.allowFullscreen = true;
        // Remember the Spotify page in this page's address, so a reload comes back to it. On Google's sign-in, explain
        // the way around it: Google refuses sign-in pages loaded through a proxy ("This browser or app may not be
        // secure"), but Spotify can email a login code to the same Gmail address.
        frame.addEventListener("urlchange", event => {
            let url;
            try { url = new URL(event.url); } catch { return; }
            if (isSpotify(url)) history.replaceState(null, "", "?to=" + encodeURIComponent(encodeURIComponent(url.href)));
            $("google-note").hidden = url.hostname !== "accounts.google.com";
        });
        $("google-back").addEventListener("click", () => {
            $("google-note").hidden = true;
            frame.go("https://accounts.spotify.com/login");
        });
        $("google-dismiss").addEventListener("click", () => { $("google-note").hidden = true; });
        document.body.appendChild(frame.frame);
        document.body.classList.add("spw-playing");
        frame.go(target());
    }

    function open() {
        starting ??= start().catch(error => {
            starting = null;
            console.error("[spotify-web]", error);
            status("Spotify didn't start: " + (error?.message || error), "error");
        });
    }

    async function main() {
        let user = null;
        try {
            const res = await fetch("/api/spotify-web/me", { credentials: "same-origin" });
            const me = res.ok ? await res.json() : {};
            user = me.user ?? null;
            if (typeof me.site === "string" && /^https?:\/\/[^/]+$/.test(me.site)) site = me.site;
        } catch { /* offline */ }
        if (!user) { $("gate").hidden = false; return; }

        $("start").hidden = false;
        $("open").addEventListener("click", open);
        $("new-tab").addEventListener("click", () => {
            // about:blank has no origin of its own in location, but its base URL is still this site.
            window.open(new URL("/tools/spotify-web/" + location.search, document.baseURI).href, "_blank", "noopener");
        });
        if (!canRunHere()) {
            $("open").hidden = true;
            $("new-tab").hidden = false;
            status("Spotify can't run in this tab. Open it in a new tab instead.");
            return;
        }
        open();
    }

    main();
})();
