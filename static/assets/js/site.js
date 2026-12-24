// Shared first-party page helpers. Load right after <body> (after the server-injected config).
(() => {
    const root = document.documentElement;

    let frame = null;
    try {
        frame = window.frameElement;
    } catch {
        frame = null;
    }
    if (frame?.id === "webgfa-page") root.classList.add("in-frame");

    // An offline public page has no account identity. Older cached catalogs say
    // "guest" for everyone. The local hint only affects the nav, never authorization.
    const publicCopy = document.querySelector('meta[name="webgfa-catalog"][data-public]');
    const initialUserMeta = publicCopy ? null : document.querySelector('meta[name="webgfa-user"]')?.content;
    const previousSignIn = read("webgfa-signed-in") === "1";
    const checkGuest = initialUserMeta === "guest" && previousSignIn;

    function showAccount(user) {
        const signedIn = user !== "guest";
        root.classList.toggle("is-signed-in", signedIn);
        try {
            if (signedIn) localStorage.setItem("webgfa-signed-in", "1");
            else localStorage.removeItem("webgfa-signed-in");
        } catch { /* Keep the current page usable without localStorage. */ }
    }
    if (initialUserMeta && !checkGuest) showAccount(initialUserMeta);
    else if (previousSignIn) root.classList.add("is-signed-in");
    const hideLogin = document.createElement("style");
    hideLogin.textContent = '.is-signed-in .wg-nav a[href="/login/"],.is-signed-in .wg-nav a[href="login/"],.is-signed-in .wg-nav a[href="/login"]{display:none}';
    (document.head || root).append(hideLogin);

    // Settings stores four colors. Values equal to the configured defaults mean "use the theme".
    const fallbackDefaults = { main: "#007bff", mainText: "#ffffff", buttonText: "#ffffff", bg: "#000000" };
    const cssVars = { main: "--accent", mainText: "--ink", buttonText: "--on-accent", bg: "--bg" };

    function configuredDefaults() {
        try {
            return (typeof config !== "undefined" && config.defaultColors) || fallbackDefaults;
        } catch {
            return fallbackDefaults;
        }
    }

    function normalize(color) {
        if (typeof color !== "string") return "";
        let value = color.trim().toLowerCase();
        if (/^#[0-9a-f]{8}$/.test(value) && value.endsWith("ff")) value = value.slice(0, 7);
        if (/^#[0-9a-f]{3}$/.test(value)) value = "#" + [...value.slice(1)].map(c => c + c).join("");
        return /^#[0-9a-f]{6}([0-9a-f]{2})?$/.test(value) ? value : "";
    }

    function read(key) {
        try {
            return localStorage.getItem(key);
        } catch {
            return null;
        }
    }

    function applyCustomization() {
        const defaults = configuredDefaults();
        const saved = Object.keys(cssVars).map(key => normalize(read(`cus-${key}Color`)));
        // An old glitch saved every color as the same value; treat that as "not customized".
        const glitched = saved[0] && saved.every(color => color === saved[0]);

        for (const [key, prop] of Object.entries(cssVars)) {
            const value = normalize(read(`cus-${key}Color`));
            const isDefault = !value || glitched ||
                value === normalize(defaults[key]) || value === fallbackDefaults[key];
            if (isDefault) root.style.removeProperty(prop);
            else root.style.setProperty(prop, value);
        }
    }

    applyCustomization();
    function formatPlaytime(milliseconds) {
        const seconds = Math.floor(Math.max(0, Number(milliseconds) || 0) / 1000);
        const hours = Math.floor(seconds / 3600);
        const minutes = Math.floor(seconds / 60) % 60;
        if (hours) return `${hours}h ${minutes}m`;
        return minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
    }

    // Keep common first-party labels readable while avoiding exact keyword matches.
    const displayTerms = [
        { pattern: /\bwebgfa\b/gi, mixed: "WеbGFА", lower: "wеbgfа" },
        { pattern: /\bgames?\b/gi, mixed: "Gаmе", lower: "gаmе" },
    ];
    const filteredAttributes = ["aria-label", "alt", "placeholder", "title"];
    const filteredSelector = filteredAttributes.map(name => `[${name}]`).join();
    const skipDisplayText = "script, style, noscript, template, code, pre, [contenteditable='true'], [data-exact]";

    function filterSafe(value) {
        if (typeof value !== "string" || !value) return value;
        let text = value;
        for (const term of displayTerms) {
            text = text.replace(term.pattern, match => {
                if (match === match.toLowerCase()) return term.lower + (match.endsWith("s") ? "s" : "");
                if (match === match.toUpperCase()) return (term.mixed + (match.endsWith("S") ? "s" : "")).toUpperCase();
                return term.mixed + (match.endsWith("s") ? "s" : "");
            });
        }
        return text;
    }

    function filterTextNode(node) {
        const parent = node.parentElement;
        if (!parent || parent.closest(skipDisplayText)) return;
        const safe = filterSafe(node.nodeValue);
        if (safe !== node.nodeValue) node.nodeValue = safe;
    }

    function filterElement(element) {
        if (!(element instanceof Element) || element.closest(skipDisplayText)) return;
        for (const target of [element, ...element.querySelectorAll(filteredSelector)]) {
            for (const attribute of filteredAttributes) {
                if (!target.hasAttribute(attribute)) continue;
                const value = target.getAttribute(attribute);
                const safe = filterSafe(value);
                if (safe !== value && !target.closest(skipDisplayText)) target.setAttribute(attribute, safe);
            }
        }
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) filterTextNode(walker.currentNode);
    }

    function filterDisplayText(root = document.documentElement) {
        if (!root) return;
        if (root.nodeType === Node.TEXT_NODE) {
            filterTextNode(root);
            return;
        }
        if (root.nodeType === Node.DOCUMENT_NODE) root = document.documentElement;
        if (root.nodeType === Node.ELEMENT_NODE) {
            filterElement(root);
            return;
        }
        if (root.nodeType === Node.DOCUMENT_FRAGMENT_NODE) {
            for (const child of root.childNodes) filterDisplayText(child);
        }
    }

    let filteringDisplayText = false;
    const displayObserver = new MutationObserver(records => {
        if (filteringDisplayText) return;
        filteringDisplayText = true;
        for (const record of records) {
            if (record.type === "characterData") filterTextNode(record.target);
            if (record.type === "attributes") filterElement(record.target);
            if (record.type === "childList") {
                for (const node of record.addedNodes) filterDisplayText(node);
            }
        }
        displayObserver.takeRecords();
        filteringDisplayText = false;
    });
    filterDisplayText();
    displayObserver.observe(document.documentElement, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: filteredAttributes,
    });

    try {
        if (localStorage.getItem("nameAB") === "WebGFA") localStorage.setItem("nameAB", "WеbGFА");
    } catch {
        // Storage can be disabled while the rest of the page still works.
    }
    let userPromise = initialUserMeta && !checkGuest ? Promise.resolve(initialUserMeta) : null;
    function getUser(refresh = false) {
        if (!refresh && userPromise) return userPromise;
        const check = fetch("/api/get-user", {
            cache: "no-store", credentials: "same-origin", signal: AbortSignal.timeout(6000),
        }).then(response => response.ok ? response.json() : null)
            .then(data => typeof data?.user === "string" && data.user ? data.user : null)
            .catch(() => null)
            .then(user => {
                if (userPromise === check) {
                    if (user) showAccount(user);
                    else userPromise = null; // A temporary failure isn't a logout. Allow another check.
                }
                return user;
            });
        userPromise = check;
        return check;
    }

    // A successful POST is insufficient if the browser didn't keep the session.
    // Retry a failed read only. Never repeat a password submission or signup.
    async function confirmSignIn(expected) {
        let user = await getUser(true);
        if (!user) {
            await new Promise(resolve => setTimeout(resolve, 400));
            user = await getUser(true);
        }
        if (!user) return "We couldn't confirm your login. Check your connection and reload this page.";
        if (user === "guest") return "Your browser didn't keep you signed in. Allow cookies and site data for this site, then log in again. If your school manages those settings, ask your administrator.";
        if (user.toLowerCase() !== expected.toLowerCase()) return "A different account is signed in. Check your other tabs and try again.";
        return "";
    }

    // A history restore can bring back the old guest popup or another account's nav.
    // Refresh only ordinary site pages, never interrupt a running game.
    if (publicCopy || checkGuest) window.addEventListener("online", () => getUser(true));
    window.addEventListener("pageshow", async event => {
        if (!event.persisted || !initialUserMeta || !document.querySelector(".wg-nav")) return;
        const current = await getUser(true);
        if (current && current !== initialUserMeta) location.reload();
    });

    window.WebGFA = Object.assign(window.WebGFA ?? {}, {
        applyCustomization, filterSafe, filterDisplayText, displayWords: { site: "WеbGFА", game: "Gаmе", games: "Gаmеs" },
        formatPlaytime, getUser, confirmSignIn, inFrame: root.classList.contains("in-frame")
    });
})();
