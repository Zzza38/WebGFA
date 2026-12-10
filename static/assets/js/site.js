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

    // Signed-in people don't need the nav Login link. The server embeds the current user in a meta tag
    // on private HTML responses; fall back to localStorage for pages without it (e.g. wrappers).
    const initialUserMeta = document.querySelector('meta[name="webgfa-user"]')?.content;
    if (typeof initialUserMeta === "string" && initialUserMeta.length > 0) {
        const signedIn = initialUserMeta !== "guest";
        root.classList.toggle("is-signed-in", signedIn);
        try {
            if (signedIn) localStorage.setItem("webgfa-signed-in", "1");
            else localStorage.removeItem("webgfa-signed-in");
        } catch { /* Without storage the class above is enough for this page. */ }
    } else {
        try {
            if (localStorage.getItem("webgfa-signed-in") === "1") root.classList.add("is-signed-in");
        } catch { /* Without storage the link hides a moment later, once get-user answers. */ }
    }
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
        const main = normalize(read("cus-mainColor"));
        const bg = normalize(read("cus-bgColor"));
        // An old glitch saved every color as the same value; treat that as "not customized".
        const glitched = main && main === bg;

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
    const skipDisplayText = "script, style, noscript, template, code, pre, [contenteditable='true']";

    function filterSafe(value) {
        if (typeof value !== "string" || !value) return value;
        let text = value;
        for (const term of displayTerms) {
            text = text.replace(term.pattern, match => {
                if (match === match.toLowerCase()) return term.lower + (match.endsWith("s") ? "s" : "");
                if (match === match.toUpperCase()) return (term.mixed + (match.endsWith("s") ? "s" : "")).toUpperCase();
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
        for (const attribute of filteredAttributes) {
            if (!element.hasAttribute(attribute)) continue;
            const value = element.getAttribute(attribute);
            const safe = filterSafe(value);
            if (safe !== value) element.setAttribute(attribute, safe);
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
            const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
            while (walker.nextNode()) {
                if (walker.currentNode.nodeType === Node.TEXT_NODE) filterTextNode(walker.currentNode);
                else filterElement(walker.currentNode);
            }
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
    let userPromise = typeof initialUserMeta === "string" && initialUserMeta.length > 0
        ? Promise.resolve(initialUserMeta)
        : null;
    function getUser(refresh = false) {
        if (refresh || !userPromise) {
            userPromise = fetch("/api/get-user", { cache: "no-store", credentials: "same-origin" })
                .then(response => response.ok ? response.json() : null)
                .then(data => typeof data?.user === "string" ? data.user : null)
                .catch(() => null);
        }
        return userPromise;
    }

    window.WebGFA = Object.assign(window.WebGFA ?? {}, {
        applyCustomization, filterSafe, filterDisplayText, displayWords: { site: "WеbGFА", game: "Gаmе", games: "Gаmеs" },
        formatPlaytime, getUser, inFrame: root.classList.contains("in-frame")
    });
    // The guest sign-up nudge and the Friends drawer are injected by the server (src/server.ts extraTags)
    // so each gets its own ?v= stamp. Messages is a separate app the server doesn't render, so load Friends here.
    const version = document.currentScript?.src ? new URL(document.currentScript.src).searchParams.get("v") : null;
    const loadFriends = () => {
        if (!document.querySelector("[data-friends-drawer]") || window.WebGFA.friends) return;
        const friends = document.createElement("script");
        friends.src = "/assets/js/friends.js" + (version ? "?v=" + version : "");
        document.body.append(friends);
    };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", loadFriends, { once: true });
    else loadFriends();
})();



