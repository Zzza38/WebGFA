// Site-wide toasts for new messages: who sent it, a short preview, and a click that opens that chat in Messages.
// The same inbox powers the Messages button and unread badge in the site header or toolbar.
// Messages shows its own toasts (chat/overlay/src/components/webgfa-message-toasts.tsx), so it skips there.
//
// One connection per tab: the Messages event stream (/api/chat/events), which only says "something changed in this
// chat". Each change refetches the chat list (chat.inbox) and compares it with what this account has already been
// shown, kept in localStorage so a page change, or another tab, never shows the same message twice.
// Toasts follow Messages' own rules: muted chats and your own messages never toast, blocked people can't message
// you, and Global chat only toasts when someone mentions you.
(() => {
    const WebGFA = (window.WebGFA = window.WebGFA ?? {});
    if (WebGFA.messageToasts) return;
    // Inside the cloak's page frame, the toolbar around it shows the toasts.
    try {
        if (window.frameElement?.id === "webgfa-page") return;
    } catch { /* A cross-origin parent: this page is the top WebGFA page. */ }
    if (/^\/tools\/messages(?:\/|$)/.test(location.pathname)) return;

    const script = document.currentScript;
    const base = new URL(script?.src || "/", location.href);
    const version = base.searchParams.get("v");
    const href = path => new URL(path, base).href;
    const filterSafe = value => WebGFA.filterSafe?.(value) ?? value;
    const catchUpMs = 90_000; // A message this new still toasts on the next page, when no page has shown it yet.
    const fallbackPollMs = 60_000; // Only while the event stream is down.
    const hiddenCloseMs = 60_000;
    const globalGapMs = 15_000; // Global chat changes reach everyone, so they refetch at most this often.

    let account = null;
    let starting = null;
    let source = null;
    let retryTimer = 0;
    let retryMs = 3000;
    let hiddenTimer = 0;
    let pollTimer = 0;
    let checkTimer = 0;
    let checking = null;
    let again = false;
    let lastGlobalCheck = 0;
    let globalTimer = 0;
    let toasts = null;
    const shown = new Map(); // chat key -> { toast, count, update }
    // The toolbar keeps its page frame in a shadow root. An older saved copy has it in the document.
    const pageFrame = () => document.getElementById("webgfa-page-host")?.shadowRoot?.getElementById("webgfa-page") ?? document.getElementById("webgfa-page");
    const frame = location.pathname === "/toolbar.html" ? pageFrame() : null;
    let trigger;
    let unreadAt = "";
    let generation = 0;

    /* ---------- Talking to Messages ---------- */

    async function query(name, input) {
        const search = input === undefined ? "" : "?input=" + encodeURIComponent(JSON.stringify(input));
        const response = await fetch(href("/api/trpc/" + name + search), {
            credentials: "same-origin", cache: "no-store", headers: { accept: "application/json" },
        });
        if (response.status === 401) throw Object.assign(new Error("Signed out"), { code: "UNAUTHORIZED" });
        const body = await response.json();
        const item = Array.isArray(body) ? body[0] : body;
        if (item?.error) throw Object.assign(new Error("Messages refused"), { code: item.error.data?.code });
        return item?.result?.data;
    }

    // A WebGFA page framed in another one (some games are) leaves the toasts to the outer page.
    function outerPageListens() {
        let current = window;
        while (current !== current.parent) {
            current = current.parent;
            try {
                if (current.WebGFA?.messageToasts) return true;
            } catch {
                return false;
            }
        }
        return false;
    }

    /* ---------- What has been shown ---------- */

    const storeKey = () => "webgfa-message-toasts:" + account.id;

    function readShown() {
        try {
            const value = JSON.parse(localStorage.getItem(storeKey()) ?? "{}");
            return value && typeof value === "object" ? value : {};
        } catch {
            return {};
        }
    }

    function writeShown(value) {
        try {
            localStorage.setItem(storeKey(), JSON.stringify(value));
        } catch { /* Without storage, a message may toast again on the next page. */ }
    }

    // Every chat in the list with its newest message, and whether that message is one to toast.
    function chatsIn(inbox) {
        const chats = [];
        for (const row of inbox?.rows ?? []) {
            if (row.state !== "open" || !row.lastMessage) continue;
            const last = row.lastMessage;
            chats.push({
                key: "peer:" + row.peer.id, at: last.createdAt, member: row.peer,
                title: row.peer.displayName, preview: last.preview,
                url: "/tools/messages/?with=" + encodeURIComponent(row.peer.id),
                wanted: !last.fromMe && !row.muted && row.unread > 0 && !last.deletedBy,
            });
        }
        for (const group of inbox?.groups ?? []) {
            const last = group.lastMessage;
            if (!last) continue;
            chats.push({
                key: "group:" + group.id, at: last.createdAt, member: null,
                title: group.name, sender: last.senderName, preview: last.preview,
                url: "/tools/messages/?group=" + encodeURIComponent(group.id),
                wanted: !last.fromMe && !group.muted && group.unread > 0 && !last.deletedBy,
            });
        }
        const room = inbox?.global;
        if (room?.mention) {
            // The message that mentions you, which may not be the newest one.
            const { createdAt, senderName, preview } = room.mention;
            chats.push({
                key: "global", at: createdAt, member: null,
                title: "Global chat", sender: senderName, preview, url: "/tools/messages/?room=global",
                wanted: !room.muted,
            });
        }
        // The newest message is where Global chat has been seen up to, so a later mention counts as new at any age.
        // It comes after the mention, which it is never older than.
        if (room?.lastMessage) chats.push({ key: "global", at: room.lastMessage.createdAt, wanted: false });
        return chats;
    }

    // The about:blank toolbar's frame is showing Messages, which toasts by itself.
    function messagesOnScreen() {
        try {
            const path = pageFrame()?.contentWindow?.location.pathname ?? "";
            return /^\/tools\/messages(?:\/|$)/.test(path);
        } catch {
            return false;
        }
    }

    function announce(inbox) {
        const seen = readShown();
        const now = Date.now();
        const fresh = [];
        for (const chat of chatsIn(inbox)) {
            const before = seen[chat.key];
            const isNew = before ? chat.at > before : now - Date.parse(chat.at) < catchUpMs;
            if (chat.wanted && isNew) fresh.push(chat);
            if (!before || chat.at > before) seen[chat.key] = chat.at;
        }
        writeShown(seen);
        if (!fresh.length || messagesOnScreen()) return;
        // A burst across many chats becomes one toast; a burst in one chat updates that chat's toast.
        if (fresh.length > 3) {
            showToast({ key: "many", member: null, title: `New messages in ${fresh.length} chats`, preview: null, url: "/tools/messages/" });
            return;
        }
        for (const chat of fresh) showToast(chat);
    }

    /* ---------- Checking ---------- */

    function check() {
        // In full screen nobody would see the toast, and it would count as shown.
        if (!account || document.hidden || document.fullscreenElement) return Promise.resolve();
        if (checking) {
            again = true;
            return checking;
        }
        const current = account;
        checking = (async () => {
            try {
                const inbox = await query("chat.inbox", { accountId: current.id });
                if (account !== current || !inbox || document.fullscreenElement) return;
                updateUnread(inbox.unreadChats, inbox.unreadAt);
                announce(inbox);
            } catch (error) {
                if (account === current && error.code === "UNAUTHORIZED") stop();
            } finally {
                checking = null;
                if (again) {
                    again = false;
                    schedule(300);
                }
            }
        })();
        return checking;
    }

    function schedule(ms = 400) {
        clearTimeout(checkTimer);
        checkTimer = setTimeout(check, ms);
    }

    function onChatEvent(message) {
        let event;
        try {
            event = JSON.parse(message.data);
        } catch {
            return;
        }
        if (event?.typing) return; // The list doesn't show who is typing.
        if (event?.kind === "peer" || event?.kind === "group") schedule();
        else if (event?.kind === "global" && !globalTimer) {
            globalTimer = setTimeout(() => {
                globalTimer = 0;
                lastGlobalCheck = Date.now();
                check();
            }, Math.max(400, lastGlobalCheck + globalGapMs - Date.now()));
        }
    }

    function connect() {
        if (!account || source || document.hidden || typeof EventSource === "undefined") return;
        clearTimeout(retryTimer);
        const current = new EventSource(href("/api/chat/events"), { withCredentials: true });
        source = current;
        fallbackPoll(); // Until it opens. Some networks hold the stream back without an error.
        current.onopen = () => {
            if (source !== current) return;
            retryMs = 3000;
            stopPoll();
            // Events aren't replayed, so catch up on anything that arrived while the stream was down.
            schedule(0);
        };
        current.addEventListener("chat", event => {
            if (source === current) onChatEvent(event);
        });
        const reconnectLater = ms => {
            disconnect();
            retryTimer = setTimeout(connect, ms);
            fallbackPoll();
        };
        // Eight tabs at once are this account's limit; the oldest one gets this and polls instead.
        current.addEventListener("capacity", () => {
            if (source === current) reconnectLater(10 * 60_000);
        });
        current.addEventListener("bye", () => {
            if (source === current) reconnectLater(5000 + Math.random() * 5000);
        });
        current.onerror = () => {
            if (source !== current) return;
            fallbackPoll();
            if (current.readyState !== EventSource.CLOSED) return; // The browser reconnects by itself.
            reconnectLater(retryMs);
            retryMs = Math.min(retryMs * 2, 60_000);
        };
    }

    function disconnect() {
        source?.close();
        source = null;
    }

    // Checks once a minute until the stream is open. A poll that is already due keeps its time, so a stream that
    // keeps failing can't put it off.
    function fallbackPoll() {
        if (!account || pollTimer) return;
        pollTimer = setTimeout(() => {
            pollTimer = 0;
            if (!source || source.readyState !== source.OPEN) check().finally(fallbackPoll);
        }, fallbackPollMs);
    }

    function stopPoll() {
        clearTimeout(pollTimer);
        pollTimer = 0;
    }

    document.addEventListener("visibilitychange", () => {
        clearTimeout(hiddenTimer);
        if (!account) return;
        if (document.hidden) {
            hiddenTimer = setTimeout(disconnect, hiddenCloseMs);
            return;
        }
        if (source) schedule(0);
        else connect();
    });
    document.addEventListener("fullscreenchange", () => {
        if (account && !document.fullscreenElement) schedule(0);
    });

    /* ---------- Toasts ---------- */

    function h(tag, attrs = {}, ...children) {
        const element = document.createElement(tag);
        for (const [key, value] of Object.entries(attrs)) {
            if (value === undefined || value === null || value === false) continue;
            if (key === "class") element.className = value;
            else if (key === "text") element.textContent = value;
            else if (key.startsWith("on")) element.addEventListener(key.slice(2), value);
            else element.setAttribute(key, value);
        }
        element.append(...children.filter(Boolean));
        return element;
    }

    function icon(paths, className = "wgf-icon") {
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("class", className);
        svg.setAttribute("viewBox", "0 0 24 24");
        svg.setAttribute("aria-hidden", "true");
        svg.innerHTML = paths;
        return svg;
    }
    const messageIcon = '<path d="M5 5h14a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H9l-4 3v-3H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z"/>';
    const closeIcon = '<path d="M6 6l12 12M18 6 6 18"/>';

    function markCurrentPage() {
        if (!trigger) return;
        if (messagesOnScreen()) trigger.setAttribute("aria-current", "page");
        else trigger.removeAttribute("aria-current");
    }

    function attachInbox() {
        const nav = document.querySelector(frame ? "nav.toolbar" : ".wg-nav");
        if (!nav || trigger) return;
        trigger = h("button", {
            type: "button", class: "wgf wgf-trigger" + (frame ? " wgf-trigger--toolbar" : ""),
            title: "Messages", "aria-label": "Messages", onclick: () => {
                // A second click should return focus to the conversation without discarding drafts.
                if (frame && messagesOnScreen()) frame.contentWindow.focus();
                else openChat("/tools/messages/");
            },
        }, icon(messageIcon), frame ? null : h("span", { class: "wgf-trigger__label", text: "Messages" }),
        h("span", { class: "wgf-badge", hidden: true, "aria-hidden": "true" }));
        trigger.hidden = !account;
        if (frame) nav.append(trigger);
        else nav.after(trigger);
        markCurrentPage();
        if (account) updateUnread(account.unread ?? 0, unreadAt);
    }

    function updateUnread(count, at) {
        if (!account || !Number.isSafeInteger(count) || count < 0 || typeof at !== "string" || at < unreadAt) return;
        unreadAt = at;
        account.unread = count;
        if (!trigger) return;
        const badge = trigger.querySelector(".wgf-badge");
        badge.hidden = !count;
        badge.textContent = count > 99 ? "99+" : String(count);
        const label = count ? `Messages, ${count} unread chat${count === 1 ? "" : "s"}` : "Messages";
        trigger.title = label;
        trigger.setAttribute("aria-label", label);
    }

    function avatar(member) {
        if (!member) return h("span", { class: "wgf-avatar wgf-avatar--icon", "aria-hidden": "true" }, icon(messageIcon));
        const initial = h("span", { class: "wgf-avatar", "aria-hidden": "true", text: (member.displayName || "?").trim().charAt(0).toUpperCase() });
        if (member.avatar) {
            const image = h("img", { src: href(member.avatar), alt: "", loading: "lazy" });
            image.addEventListener("error", () => image.remove(), { once: true });
            initial.append(image);
        }
        return initial;
    }

    function container() {
        if (toasts?.isConnected) return toasts;
        toasts = h("div", { class: "wgf wgf-toasts", role: "region", "aria-label": "Notifications", "aria-live": "polite" });
        document.body.append(toasts);
        if (!document.querySelector('link[href*="/assets/css/messages.css"]')) {
            document.head.append(h("link", { rel: "stylesheet", href: href("/assets/css/messages.css" + (version ? "?v=" + version : "")) }));
        }
        return toasts;
    }

    function openChat(url) {
        const target = href(url);
        // The about:blank toolbar shows pages in its frame; everywhere else this tab moves.
        if (frame) frame.src = target;
        else location.assign(target);
    }

    function line(chat, count) {
        const text = chat.preview || "Sent a photo";
        const words = chat.sender ? `${chat.sender}: ${text}` : text;
        const clipped = words.length > 90 ? words.slice(0, 89).trimEnd() + "…" : words;
        return count > 1 ? `${count} new messages · ${clipped}` : clipped;
    }

    function showToast(chat) {
        const existing = shown.get(chat.key);
        if (existing?.toast.isConnected) {
            existing.count += 1;
            existing.update(chat);
            return;
        }
        let timer = 0;
        const entry = { toast: null, count: 1, update: null };
        const dismiss = () => {
            clearTimeout(timer);
            if (shown.get(chat.key) === entry) shown.delete(chat.key);
            entry.toast.classList.add("wgf-toast--leaving");
            setTimeout(() => entry.toast.remove(), 200);
        };
        const schedule = (ms = 10_000) => {
            clearTimeout(timer);
            timer = setTimeout(() => {
                if (!entry.toast.matches(":hover, :focus-within")) dismiss();
                else schedule(4_000);
            }, ms);
        };
        const title = h("p", { class: "wgf-toast__text" });
        const preview = h("p", { class: "wgf-toast__preview" });
        let url = chat.url;
        entry.update = next => {
            url = next.url;
            title.textContent = filterSafe(next.title);
            preview.textContent = filterSafe(next.key === "many" ? "Open Messages to catch up." : line(next, entry.count));
            schedule();
        };
        const open = h("button", {
            type: "button", class: "wgf-btn wgf-btn--primary", onclick: () => { dismiss(); openChat(url); },
        }, chat.key === "many" ? "Open Messages" : "Open chat");
        entry.toast = h("div", { class: "wgf-toast wgf-toast--message", role: "status", "data-chat": chat.key },
            avatar(chat.member),
            h("div", { class: "wgf-toast__body" }, h("div", {}, title, preview), h("div", { class: "wgf-toast__actions" }, open)),
            h("button", { type: "button", class: "wgf-close wgf-close--small", "aria-label": "Dismiss", title: "Dismiss", onclick: dismiss }, icon(closeIcon)));
        // A click anywhere on the toast opens the chat too, except on its buttons.
        entry.toast.addEventListener("click", event => {
            if (event.target.closest("button")) return;
            dismiss();
            openChat(url);
        });
        entry.update(chat);
        shown.set(chat.key, entry);
        const box = container();
        box.append(entry.toast);
        while (box.children.length > 3) box.firstElementChild.remove();
    }

    /* ---------- Starting and stopping ---------- */

    function stop() {
        generation++;
        starting = null;
        account = null;
        unreadAt = "";
        if (trigger) trigger.hidden = true;
        clearTimeout(checkTimer);
        stopPoll();
        clearTimeout(retryTimer);
        clearTimeout(hiddenTimer);
        clearTimeout(globalTimer);
        globalTimer = 0;
        disconnect();
        for (const { toast } of shown.values()) toast.remove();
        shown.clear();
    }

    function start() {
        if (account) return Promise.resolve(account);
        const ticket = generation;
        starting ??= (async () => {
            if (outerPageListens()) return null;
            let id;
            try { id = (await query("session"))?.user?.id; }
            catch { return null; }
            if (!id || account || ticket !== generation) return account;
            account = { id };
            if (trigger) trigger.hidden = false;
            updateUnread(0, "");
            // Don't wait for a stream that some networks buffer or never open.
            connect();
            if (source) schedule(1000);
            else {
                check();
                fallbackPoll();
            }
            return account;
        })().finally(() => { if (ticket === generation) starting = null; });
        return starting;
    }

    WebGFA.messageToasts = { start, stop, check };
    if (script?.hasAttribute("data-autostart")) {
        attachInbox();
        if (frame) {
            document.addEventListener("webgfa:toolbar-ready", attachInbox, { once: true });
            window.addEventListener("webgfa:chat-unread", ({ detail }) => {
                if (account && detail?.id === account.id) updateUnread(detail.count, detail.at);
            });
            // Signing in or out in the page frame doesn't reload its toolbar.
            let username;
            let visit = 0;
            const refresh = async () => {
                markCurrentPage();
                const ticket = ++visit;
                // WebGFA revalidates its HTML and embeds the current user. Messages and some
                // games serve their own documents, so check the session directly for those.
                const pageUser = frame.contentDocument?.querySelector('meta[name="webgfa-user"]')?.content;
                const name = pageUser || (WebGFA.getUser ? await WebGFA.getUser(true) :
                    await fetch(href("/api/get-user"), { cache: "no-store" })
                        .then(response => response.ok ? response.json() : null).then(data => data?.user).catch(() => null));
                if (ticket !== visit || !name) return;
                if (name !== username) stop();
                username = name;
                if (name !== "guest") start();
            };
            frame.addEventListener("load", refresh);
            refresh();
            return;
        }
        if (trigger) {
            start();
            return;
        }
        // Game pages come first: wait until the page has loaded and gone idle.
        const idle = () => ("requestIdleCallback" in window ? requestIdleCallback(() => start(), { timeout: 4000 }) : setTimeout(() => start(), 1500));
        if (document.readyState === "complete") idle();
        else addEventListener("load", idle, { once: true });
    }
})();
