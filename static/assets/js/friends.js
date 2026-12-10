// Site-wide friends: a Friends button with a request badge, a side drawer to manage friends, and a toast when a new
// friend request arrives. site.js loads this on pages with the site nav (and inside Messages); the about:blank
// toolbar loads it too so friends stay reachable while playing.
//
// Data comes from the Messages app's own tRPC API (proxied by src/chat.ts), so friendships live in one place.
// The proxy adds the signed-in session server-side; the chat app refuses cross-site requests and mutations whose
// Origin isn't this site, so these same-origin fetches are the only way in.
(() => {
    const WebGFA = (window.WebGFA = window.WebGFA ?? {});
    if (WebGFA.friends) return;

    const script = document.currentScript;
    const base = new URL(script?.src || "/", location.href);
    const version = base.searchParams.get("v");
    const href = path => new URL(path, base).href;
    const filterSafe = value => WebGFA.filterSafe?.(value) ?? value;
    const changedEvent = "webgfa:friends-changed";
    const pollMs = 30_000;

    // Pages inside the cloak/toolbar frame leave the button, polling and toasts to the toolbar around them.
    let framed = false;
    try {
        framed = window.frameElement?.id === "webgfa-page";
    } catch {
        framed = false;
    }
    if (framed) {
        WebGFA.friends = { open: () => window.parent.WebGFA?.friends?.open?.() };
        document.addEventListener("click", event => {
            if (!event.target.closest?.("[data-friends-open]")) return;
            event.preventDefault();
            WebGFA.friends.open();
        });
        return;
    }

    const toolbar = document.querySelector("nav.toolbar");
    const frame = document.getElementById("webgfa-page");
    const nav = toolbar ? null : document.querySelector(".wg-nav");
    // The server injects this on every page; only pages with somewhere to put the button get the drawer.
    // (On toolbar.html this runs before the toolbar exists, and the toolbar script loads it again.)
    if (!toolbar && !nav && !document.querySelector("[data-friends-drawer]")) return;

    let me = null;
    let data = null;
    let loadError = "";
    let refreshing = null;
    let pollTimer = 0;
    let busy = false;
    let notice = { text: "", tone: "" };
    let menuFor = null; // Member id whose extra actions (Remove / Block) are showing.
    let confirmFor = null; // { id, action } waiting for a second click.
    let query = "";
    let results = null;
    let searchError = "";
    let searchTicket = 0;
    let searchTimer = 0;
    let people = null; // Everyone in the directory, shown while the search box is empty.
    let peopleError = "";
    let peopleTicket = 0;
    let opener = null;
    let lastKey = null; // The last focused drawer button, so focus survives a re-render.

    // Server-rendered pages already link friends.css with its own stamp.
    if (!document.querySelector('link[href*="/assets/css/friends.css"]')) {
        const stylesheet = document.createElement("link");
        stylesheet.rel = "stylesheet";
        stylesheet.href = href("/assets/css/friends.css" + (version ? "?v=" + version : ""));
        document.head.append(stylesheet);
    }

    /* ---------- Talking to the Messages app ---------- */

    async function unwrap(response) {
        let body;
        try {
            body = await response.json();
        } catch {
            throw new Error(response.status === 503
                ? "Friends are still starting up. Try again in a moment."
                : "Couldn't reach friends right now. Try again in a moment.");
        }
        const item = Array.isArray(body) ? body[0] : body;
        if (item?.error) {
            const message = String(item.error.message ?? "");
            const code = item.error.data?.code;
            // Validation errors arrive as raw JSON, and the signed-out message talks about Google sign-in, which
            // WebGFA doesn't use. Everything else is already written for people.
            const readable = code === "UNAUTHORIZED" ? "You've been signed out. Log in again to see your friends."
                : message && !message.startsWith("[") ? message : "Something went wrong. Try again.";
            throw Object.assign(new Error(readable), { code });
        }
        return item?.result?.data;
    }

    async function query_(name, input) {
        const search = input === undefined ? "" : "?input=" + encodeURIComponent(JSON.stringify(input));
        const response = await fetch(href("/api/trpc/" + name + search), {
            credentials: "same-origin", cache: "no-store", headers: { accept: "application/json" },
        });
        return unwrap(response);
    }

    async function mutate(name, input) {
        const response = await fetch(href("/api/trpc/" + name), {
            method: "POST", credentials: "same-origin", cache: "no-store",
            headers: { "content-type": "application/json", accept: "application/json" },
            body: JSON.stringify({ accountId: me.id, ...input }),
        });
        return unwrap(response);
    }

    async function signedInUser(refresh = false) {
        try {
            let user;
            if (window.WebGFA?.getUser) {
                user = await window.WebGFA.getUser(refresh);
            } else {
                const response = await fetch(href("/api/get-user"), { cache: "no-store", credentials: "same-origin" });
                if (!response.ok) return null;
                ({ user } = await response.json());
            }
            return user && user !== "guest" ? user : null;
        } catch {
            return null;
        }
    }

    /* ---------- DOM helpers ---------- */

    const present = children => children.flat().filter(child => child !== null && child !== undefined && child !== false);

    // replaceChildren() would print "null" for the optional parts, so drop them first.
    function fill(element, ...children) {
        element.replaceChildren(...present(children));
    }

    function h(tag, attrs = {}, ...children) {
        const element = document.createElement(tag);
        for (const [key, value] of Object.entries(attrs)) {
            if (value === undefined || value === null || value === false) continue;
            if (key === "class") element.className = value;
            else if (key === "text") element.textContent = value;
            else if (key.startsWith("on")) element.addEventListener(key.slice(2), value);
            else element.setAttribute(key, value === true ? "" : value);
        }
        element.append(...present(children));
        return element;
    }

    const icons = {
        friends: '<circle cx="9" cy="8" r="3.2"/><path d="M3 19.5c.6-3.3 3-5.2 6-5.2s5.4 1.9 6 5.2"/><path d="M15.5 5.2a3 3 0 0 1 0 5.6M17.5 14.6c1.8.6 3 2.3 3.4 4.9"/>',
        close: '<path d="M6 6l12 12M18 6 6 18"/>',
        search: '<circle cx="10.5" cy="10.5" r="5.5"/><path d="m15 15 4 4"/>',
        more: '<circle cx="5" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="19" cy="12" r="1.2"/>',
    };

    function icon(name, className = "wgf-icon") {
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("class", className);
        svg.setAttribute("viewBox", "0 0 24 24");
        svg.setAttribute("aria-hidden", "true");
        svg.innerHTML = icons[name];
        return svg;
    }

    function avatar(member) {
        const initial = h("span", { class: "wgf-avatar", "aria-hidden": "true", text: (member.displayName || "?").trim().charAt(0).toUpperCase() });
        if (member.avatar) {
            const image = h("img", { src: href(member.avatar), alt: "", loading: "lazy" });
            image.addEventListener("error", () => image.remove(), { once: true });
            initial.append(image);
        }
        return initial;
    }

    function button(label, onClick, { variant = "ghost", key, disabled, ariaLabel } = {}) {
        return h("button", {
            type: "button", class: "wgf-btn wgf-btn--" + variant, "data-key": key, "aria-label": ariaLabel,
            disabled: disabled || busy, onclick: onClick,
        }, label);
    }

    /* ---------- The Friends button ---------- */

    const trigger = h("button", {
        type: "button", class: "wgf wgf-trigger" + (toolbar ? " wgf-trigger--toolbar" : ""), hidden: true,
        title: "Friends", "aria-haspopup": "dialog", onclick: () => open(),
    }, icon("friends"), toolbar ? null : h("span", { class: "wgf-trigger__label", text: "Friends" }),
    h("span", { class: "wgf-badge", hidden: true, "aria-hidden": "true" }));
    const badge = trigger.querySelector(".wgf-badge");

    if (toolbar) toolbar.append(trigger);
    else if (nav) nav.after(trigger);

    /* ---------- The drawer ---------- */

    const status = h("p", { class: "wgf-status", role: "status", "aria-live": "polite" });
    const requestsSection = h("section", { class: "wgf-section", "aria-labelledby": "wgf-requests-title" });
    const friendsSection = h("section", { class: "wgf-section", "aria-labelledby": "wgf-friends-title" });
    const outgoingSection = h("section", { class: "wgf-section", "aria-labelledby": "wgf-outgoing-title" });
    const blockedSection = h("section", { class: "wgf-section" });
    const peopleSection = h("section", { class: "wgf-section", "aria-labelledby": "wgf-people-title" });
    const searchResults = h("div", { class: "wgf-results" });
    const searchInput = h("input", {
        id: "wgf-search", class: "wgf-input", type: "search", placeholder: "Search by username", maxlength: "80",
        autocomplete: "off", spellcheck: "false", "aria-describedby": "wgf-search-hint",
    });
    searchInput.addEventListener("input", () => {
        query = searchInput.value;
        clearTimeout(searchTimer);
        renderPeople(); // The People list only shows while the box is empty.
        if (!query.trim()) {
            searchTicket += 1;
            results = null;
            searchError = "";
            renderSearch();
            return;
        }
        searchTimer = setTimeout(runSearch, 250);
    });
    const findSection = h("section", { class: "wgf-section", "aria-labelledby": "wgf-find-title" },
        h("h3", { id: "wgf-find-title", class: "wgf-heading", text: "Find people" }),
        h("label", { class: "wgf-sr", for: "wgf-search", text: "Search for people by username" }),
        h("div", { class: "wgf-search" }, icon("search", "wgf-icon wgf-search__icon"), searchInput),
        h("p", { id: "wgf-search-hint", class: "wgf-hint", text: "Type a name, or pick someone from People on WebGFA below." }),
        searchResults);

    const dialog = h("dialog", { class: "wgf wgf-drawer", "aria-labelledby": "wgf-title" },
        h("div", { class: "wgf-drawer__inner" },
            h("header", { class: "wgf-drawer__head" },
                h("h2", { id: "wgf-title", text: "Friends" }),
                h("button", { type: "button", class: "wgf-close", "aria-label": "Close friends", title: "Close", onclick: () => close() }, icon("close"))),
            status,
            h("div", { class: "wgf-drawer__body" }, requestsSection, findSection, friendsSection, outgoingSection, peopleSection, blockedSection)));
    dialog.addEventListener("click", event => {
        if (event.target === dialog) close();
    });
    dialog.addEventListener("close", () => {
        menuFor = null;
        confirmFor = null;
        lastKey = null;
        const target = opener?.isConnected ? opener : trigger;
        opener = null;
        target.focus?.({ preventScroll: true });
    });
    dialog.addEventListener("focusin", event => {
        if (event.target.dataset?.key) lastKey = event.target.dataset.key;
    });
    document.body.append(dialog);

    const toasts = h("div", { class: "wgf wgf-toasts", role: "region", "aria-label": "Friend requests", "aria-live": "polite" });
    document.body.append(toasts);

    async function open() {
        if (!me) {
            me = await start();
            if (!me) {
                if (frame) frame.src = href("/login/");
                else location.assign(href("/login/"));
                return;
            }
        }
        if (dialog.open) return;
        opener = document.activeElement instanceof HTMLElement ? document.activeElement : trigger;
        notice = { text: "", tone: "" };
        toasts.replaceChildren(); // The drawer shows the same requests.
        render();
        if (query.trim()) runSearch(); // Friend states in old results may have changed.
        loadPeople();
        dialog.showModal();
        // Jump to the first request; otherwise the search box, except on touch screens where it would pop the keyboard.
        const firstAction = dialog.querySelector(".wgf-section .wgf-btn--primary");
        const typing = matchMedia("(pointer: fine)").matches ? searchInput : dialog.querySelector(".wgf-close");
        (firstAction ?? typing).focus();
        refresh().catch(() => {});
    }

    function close() {
        if (dialog.open) dialog.close();
    }

    function setNotice(text, tone = "ok") {
        notice = { text, tone };
        status.textContent = text;
        status.dataset.tone = tone;
    }

    function messageLink(member) {
        return href("/tools/messages/?with=" + encodeURIComponent(member.id));
    }

    function openMessages(member) {
        const url = messageLink(member);
        close();
        if (frame) frame.src = url;
        else location.assign(url);
    }

    async function act(work, done) {
        busy = true;
        setNotice("", "");
        render();
        let failure = null;
        try {
            await work();
        } catch (error) {
            failure = error;
        }
        menuFor = null;
        confirmFor = null;
        try {
            // The People list reloads too, so its buttons never offer an action that already happened.
            await Promise.all([refresh(), loadPeople()]);
        } catch {
            // The list keeps its last state and shows the load error.
        }
        busy = false;
        if (failure) setNotice(failure.message || "Something went wrong. Try again.", "error");
        else if (done) setNotice(done);
        render();
        if (query.trim()) runSearch();
        window.dispatchEvent(new CustomEvent(changedEvent, { detail: { source: "drawer" } }));
    }

    const actions = {
        add: member => act(() => mutate("community.request", { userId: member.id }), `Friend request sent to ${member.displayName}.`),
        accept: member => act(() => mutate("community.respond", { userId: member.id, accept: true }), `You and ${member.displayName} are now friends.`),
        decline: member => act(() => mutate("community.respond", { userId: member.id, accept: false }), `Declined ${member.displayName}'s request.`),
        cancel: member => act(() => mutate("community.remove", { userId: member.id }), `Cancelled your request to ${member.displayName}.`),
        remove: member => act(() => mutate("community.remove", { userId: member.id }), `${member.displayName} is no longer your friend.`),
        block: member => act(() => mutate("community.block", { userId: member.id, blocked: true }), `Blocked ${member.displayName}.`),
        unblock: member => act(() => mutate("community.block", { userId: member.id, blocked: false }), `Unblocked ${member.displayName}.`),
    };

    // Remove and Block sit behind a "more" button and need a second click, so nobody blocks a friend by accident.
    function moreButton(member) {
        const more = button(icon("more"), () => {
            menuFor = menuFor === member.id ? null : member.id;
            confirmFor = null;
            render();
        }, { variant: "icon", key: "more-" + member.id, ariaLabel: `More options for ${member.displayName}` });
        more.setAttribute("aria-expanded", String(menuFor === member.id));
        return more;
    }

    function moreMenu(member, { canRemove }) {
        if (menuFor !== member.id) return null;
        if (confirmFor?.id === member.id) {
            const blocking = confirmFor.action === "block";
            return h("div", { class: "wgf-confirm", role: "group", "aria-label": blocking ? `Block ${member.displayName}?` : `Remove ${member.displayName}?` },
                h("p", { text: blocking
                    ? `Block ${member.displayName}? You won't see each other in search and any friendship or request ends.`
                    : `Remove ${member.displayName} as a friend? Your private chat closes until you're friends again.` }),
                h("div", { class: "wgf-row__actions" },
                    button(blocking ? "Block" : "Remove", () => actions[confirmFor.action](member), { variant: "danger", key: "confirm-" + member.id }),
                    button("Never mind", () => { confirmFor = null; render(); }, { key: "cancel-confirm-" + member.id })));
        }
        return h("div", { class: "wgf-menu" },
            canRemove ? button("Remove friend", () => { confirmFor = { id: member.id, action: "remove" }; render(); }, { key: "remove-" + member.id }) : null,
            button("Block", () => { confirmFor = { id: member.id, action: "block" }; render(); }, { key: "block-" + member.id }));
    }

    function row(member, actionsList, { sub, more } = {}) {
        return h("li", { class: "wgf-row" },
            h("div", { class: "wgf-row__main" },
                avatar(member),
                h("span", { class: "wgf-row__text" },
                    h("strong", { text: member.displayName }),
                    sub ? h("small", { text: sub }) : null),
                h("span", { class: "wgf-row__actions" }, actionsList, more ? moreButton(member) : null)),
            more ? moreMenu(member, more) : null);
    }

    function sectionHead(id, title, count) {
        return h("h3", { id, class: "wgf-heading" }, title, count ? h("span", { class: "wgf-count", text: String(count) }) : null);
    }

    // Re-rendering replaces the buttons, so put focus back on the same button (or the close button if it's gone).
    function restoreFocus() {
        if (!dialog.open || busy) return;
        const active = document.activeElement;
        if (active && active !== dialog && dialog.contains(active)) return;
        const previous = lastKey && dialog.querySelector(`[data-key="${CSS.escape(lastKey)}"]`);
        (previous && !previous.disabled ? previous : dialog.querySelector(".wgf-close")).focus();
    }

    function render() {
        status.textContent = notice.text || loadError;
        status.dataset.tone = notice.text ? notice.tone : loadError ? "error" : "";

        const incoming = data?.incoming ?? [];
        const friends = [...(data?.friends ?? [])].sort((a, b) => a.displayName.localeCompare(b.displayName));
        const outgoing = data?.outgoing ?? [];
        const blocked = data?.blocked ?? [];

        requestsSection.hidden = incoming.length === 0;
        fill(requestsSection,
            sectionHead("wgf-requests-title", "Friend requests", incoming.length),
            h("ul", { class: "wgf-list", "aria-label": "Friend requests" }, incoming.map(member => row(member, [
                button("Accept", () => actions.accept(member), { variant: "primary", key: "accept-" + member.id }),
                button("Decline", () => actions.decline(member), { key: "decline-" + member.id }),
            ], { sub: "Wants to be friends", more: { canRemove: false } }))));

        fill(friendsSection,
            sectionHead("wgf-friends-title", "Your friends", friends.length),
            !data && !loadError ? h("p", { class: "wgf-hint", text: "Loading your friends…" }) : null,
            data && friends.length === 0 ? h("p", { class: "wgf-empty", text: "No friends yet. Pick someone from People on WebGFA below, or search for them above." }) : null,
            friends.length ? h("ul", { class: "wgf-list", "aria-label": "Your friends" }, friends.map(member => row(member, [
                button("Message", () => openMessages(member), { variant: "soft", key: "message-" + member.id, ariaLabel: `Message ${member.displayName}` }),
            ], { more: { canRemove: true } }))) : null);

        outgoingSection.hidden = outgoing.length === 0;
        fill(outgoingSection,
            sectionHead("wgf-outgoing-title", "Waiting for a reply", outgoing.length),
            h("ul", { class: "wgf-list", "aria-label": "Sent friend requests" }, outgoing.map(member => row(member, [
                button("Cancel", () => actions.cancel(member), { key: "cancel-" + member.id, ariaLabel: `Cancel request to ${member.displayName}` }),
            ], { sub: "Request sent" }))));

        blockedSection.hidden = blocked.length === 0;
        const details = blockedSection.querySelector("details");
        const wasOpen = details?.open ?? false;
        blockedSection.replaceChildren(h("details", { class: "wgf-blocked", open: wasOpen },
            h("summary", { class: "wgf-heading" }, "Blocked", h("span", { class: "wgf-count", text: String(blocked.length) })),
            h("ul", { class: "wgf-list", "aria-label": "Blocked people" }, blocked.map(member => row(member, [
                button("Unblock", () => actions.unblock(member), { key: "unblock-" + member.id, ariaLabel: `Unblock ${member.displayName}` }),
            ])))));

        renderSearch();
        renderPeople();
        updateBadge();
        restoreFocus();
    }

    // One result row with the button that fits the friendship: used by search and by the People list.
    function memberResult(member, prefix) {
        const state = member.friendState;
        const control = state === "friends"
            ? button("Message", () => openMessages(member), { variant: "soft", key: prefix + "message-" + member.id, ariaLabel: `Message ${member.displayName}` })
            : state === "incoming"
                ? button("Accept", () => actions.accept(member), { variant: "primary", key: prefix + "accept-" + member.id, ariaLabel: `Accept ${member.displayName}'s request` })
                : state === "requested"
                    ? button("Cancel request", () => actions.cancel(member), { key: prefix + "cancel-" + member.id, ariaLabel: `Cancel request to ${member.displayName}` })
                    : button("Add friend", () => actions.add(member), { variant: "primary", key: prefix + "add-" + member.id, ariaLabel: `Add ${member.displayName} as a friend` });
        const sub = state === "friends" ? "Friend" : state === "incoming" ? "Wants to be friends" : state === "requested" ? "Request sent" : null;
        return row(member, [control], { sub });
    }

    // While the search box is empty, list everyone so nobody has to guess names to find people.
    function renderPeople() {
        peopleSection.hidden = Boolean(query.trim());
        if (peopleSection.hidden) return;
        fill(peopleSection,
            sectionHead("wgf-people-title", "People on WebGFA", people?.length ?? 0),
            peopleError ? h("p", { class: "wgf-hint wgf-hint--error", text: peopleError })
                : !people ? h("p", { class: "wgf-hint", text: "Loading people…" })
                    : !people.length ? h("p", { class: "wgf-empty", text: "Nobody else has an account yet." })
                        : h("ul", { class: "wgf-list", "aria-label": "People on WebGFA" }, people.map(member => memberResult(member, "p-"))));
        restoreFocus();
    }

    async function loadPeople() {
        if (!me) return;
        const ticket = ++peopleTicket;
        try {
            const found = await query_("community.members", { query: "" });
            if (ticket !== peopleTicket) return;
            people = found?.members ?? [];
            peopleError = "";
        } catch (error) {
            if (ticket !== peopleTicket) return;
            // Keep the last list if there is one; a refresh failing shouldn't blank it.
            if (!people) peopleError = error.message;
        }
        if (dialog.open) renderPeople();
    }

    function renderSearch() {
        if (!query.trim()) {
            searchResults.replaceChildren();
            return;
        }
        if (searchError) {
            searchResults.replaceChildren(h("p", { class: "wgf-hint wgf-hint--error", text: searchError }));
            return;
        }
        if (!results) {
            searchResults.replaceChildren(h("p", { class: "wgf-hint", text: "Searching…" }));
            return;
        }
        if (!results.length) {
            searchResults.replaceChildren(h("p", { class: "wgf-hint", text: "Nobody by that name." }));
            return;
        }
        searchResults.replaceChildren(h("ul", { class: "wgf-list", "aria-label": "Search results" }, results.slice(0, 25).map(member => memberResult(member, "s-"))));
        restoreFocus();
    }

    async function runSearch() {
        const text = query.trim().slice(0, 80);
        if (!text || !me) return;
        const ticket = ++searchTicket;
        searchError = "";
        if (!results) renderSearch();
        try {
            const found = await query_("community.members", { query: text });
            if (ticket !== searchTicket) return;
            results = found?.members ?? [];
        } catch (error) {
            if (ticket !== searchTicket) return;
            searchError = error.message;
            results = null;
        }
        renderSearch();
    }

    function updateBadge() {
        const count = data?.incoming?.length ?? 0;
        // friends.css needs its .wgf-badge[hidden] rule for this to work: .wgf-badge sets display, which beats [hidden].
        badge.hidden = count < 1;
        badge.textContent = count < 1 ? "" : count > 9 ? "9+" : String(count);
        const label = count ? `Friends, ${count} new friend request${count === 1 ? "" : "s"}` : "Friends";
        trigger.setAttribute("aria-label", label);
        trigger.title = label;
    }

    /* ---------- Toasts for new requests ---------- */

    function seenKey() {
        return "webgfa-friend-requests-seen:" + me.id;
    }

    function readSeen() {
        try {
            const value = JSON.parse(localStorage.getItem(seenKey()) ?? "[]");
            return Array.isArray(value) ? value : [];
        } catch {
            return [];
        }
    }

    function writeSeen(ids) {
        try {
            localStorage.setItem(seenKey(), JSON.stringify(ids));
        } catch {
            // Without storage a request may toast again on the next page; nothing breaks.
        }
    }

    // Each request toasts once, across tabs and page loads. The seen list only keeps requests still pending, so a
    // person who asks again later gets a new toast.
    function announceNewRequests() {
        const incoming = data?.incoming ?? [];
        const seen = new Set(readSeen());
        const fresh = incoming.filter(member => !seen.has(member.id));
        writeSeen(incoming.map(member => member.id));
        if (!fresh.length || dialog.open) return;
        if (fresh.length > 2) {
            showToast(null, `${fresh.length} people want to be friends`);
            return;
        }
        for (const member of fresh) showToast(member, `${member.displayName} wants to be friends`);
    }

    function showToast(member, text) {
        let timer = 0;
        const dismiss = () => {
            clearTimeout(timer);
            toast.classList.add("wgf-toast--leaving");
            setTimeout(() => toast.remove(), 200);
        };
        const schedule = (ms = 12_000) => {
            clearTimeout(timer);
            timer = setTimeout(() => {
                if (!toast.matches(":hover, :focus-within")) dismiss();
                else schedule(4_000);
            }, ms);
        };
        const body = h("p", { class: "wgf-toast__text", text });
        const accept = member ? h("button", {
            type: "button", class: "wgf-btn wgf-btn--primary", onclick: async () => {
                accept.disabled = true;
                try {
                    await mutate("community.respond", { userId: member.id, accept: true });
                    body.textContent = `You and ${member.displayName} are now friends.`;
                    actionsRow.remove();
                    window.dispatchEvent(new CustomEvent(changedEvent, { detail: { source: "drawer" } }));
                    schedule(4_000);
                } catch (error) {
                    body.textContent = error.message || "Couldn't accept that request.";
                    accept.disabled = false;
                }
                refresh().catch(() => {});
            },
        }, "Accept") : null;
        const actionsRow = h("div", { class: "wgf-toast__actions" }, accept,
            h("button", { type: "button", class: "wgf-btn wgf-btn--ghost", onclick: () => { dismiss(); open(); } }, member ? "View" : "View requests"));
        const toast = h("div", { class: "wgf-toast", role: "status" },
            member ? avatar(member) : h("span", { class: "wgf-avatar wgf-avatar--icon", "aria-hidden": "true" }, icon("friends")),
            h("div", { class: "wgf-toast__body" }, body, actionsRow),
            h("button", { type: "button", class: "wgf-close wgf-close--small", "aria-label": "Dismiss", title: "Dismiss", onclick: dismiss }, icon("close")));
        toasts.append(toast);
        while (toasts.children.length > 3) toasts.firstElementChild.remove();
        schedule();
    }

    /* ---------- Loading and polling ---------- */

    function refresh() {
        if (!me) return Promise.resolve();
        if (refreshing) return refreshing;
        refreshing = (async () => {
            try {
                data = await query_("community.friends");
                loadError = "";
                announceNewRequests();
            } catch (error) {
                loadError = error.message;
                // Logged out (or into another account) somewhere else: hide everything, then look again.
                if (error.code === "UNAUTHORIZED") setTimeout(signOut);
                throw error;
            } finally {
                refreshing = null;
                if (dialog.open) render();
                else updateBadge();
            }
        })();
        return refreshing;
    }

    function poll() {
        clearTimeout(pollTimer);
        pollTimer = setTimeout(async () => {
            if (!document.hidden) await refresh().catch(() => {});
            poll();
        }, pollMs);
    }

    function signOut() {
        me = null;
        data = null;
        results = null;
        people = null;
        peopleError = "";
        clearTimeout(pollTimer);
        close();
        WebGFA.messageToasts?.stop();
        toasts.replaceChildren();
        trigger.hidden = true;
        updateBadge();
        start(true);
    }

    // New-message toasts (message-toasts.js). The server adds that script to its pages for signed-in people; the
    // about:blank toolbar has no server-rendered page, so it loads the script here. Either way it reuses this account.
    function startMessageToasts() {
        if (WebGFA.messageToasts) {
            WebGFA.messageToasts.start(me);
            return;
        }
        if (!toolbar) return;
        const messageToasts = document.createElement("script");
        messageToasts.src = href("/assets/js/message-toasts.js" + (version ? "?v=" + version : ""));
        messageToasts.addEventListener("load", () => { if (me) WebGFA.messageToasts?.start(me); }, { once: true });
        document.body.append(messageToasts);
    }

    let starting = null;
    function start(forceRefresh = false) {
        if (me) return Promise.resolve(me);
        starting ??= (async () => {
            const name = await signedInUser(forceRefresh);
            if (!name) return null;
            try {
                const session = await query_("session");
                if (!session?.user?.id) return null;
                me = { id: session.user.id, name };
            } catch {
                return null;
            }
            trigger.hidden = false;
            startMessageToasts();
            await refresh().catch(() => {});
            poll();
            return me;
        })().finally(() => { starting = null; });
        return starting;
    }

    document.addEventListener("visibilitychange", () => {
        if (!document.hidden && me) refresh().catch(() => {});
    });
    window.addEventListener(changedEvent, event => {
        if (event.detail?.source !== "drawer") refresh().catch(() => {});
    });
    // Buttons elsewhere (such as the People page in Messages) open the drawer with data-friends-open.
    document.addEventListener("click", event => {
        if (!event.target.closest?.("[data-friends-open]")) return;
        event.preventDefault();
        open();
    });
    // The toolbar outlives logins inside its frame, so check again when a guest's page changes.
    frame?.addEventListener("load", () => {
        if (!me) start(true);
    });

    WebGFA.friends = { open, close, refresh };
    start();
})();
