// Post and end the site-wide announcement banners.
const form = document.getElementById("announce-form");
const message = document.getElementById("announce-message");
const tone = document.getElementById("announce-tone");
const hours = document.getElementById("announce-hours");
const link = document.getElementById("announce-link");
const left = document.getElementById("announce-left");
const status = document.getElementById("announce-status");
const body = document.getElementById("announcements-body");
const count = document.getElementById("announcements-count");

const when = time => new Date(time).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function el(tag, props = {}, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children.filter(child => child != null));
    return node;
}

function isLive(item, now = Date.now()) {
    return !item.ended_at && (!item.ends_at || item.ends_at > now);
}

function render(list) {
    const live = list.filter(item => isLive(item));
    count.hidden = !live.length;
    count.textContent = live.length;
    if (!list.length) {
        body.replaceChildren(el("p", { className: "in-empty", textContent: "No announcements yet." }));
        return;
    }
    body.replaceChildren(el("ul", { className: "report-list" }, ...list.map(item => {
        const on = isLive(item);
        const end = on ? el("button", { type: "button", className: "small-btn", textContent: "End now" }) : null;
        end?.addEventListener("click", async () => {
            end.disabled = true;
            const response = await fetch("/api/end-announcement", {
                method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: item.id }),
            }).catch(() => null);
            const data = await response?.json().catch(() => null);
            if (response?.ok && data) return render(data.announcements);
            window.adminDialog({ title: "That didn't work", message: data?.error ?? "The server didn't answer. Try again.", cancel: false });
            end.disabled = false;
            if (response?.status === 404) load();
        });
        const state = on
            ? (item.ends_at ? `live until ${when(item.ends_at)}` : "live until ended")
            : `ended ${when(item.ended_at ?? item.ends_at)}`;
        // The tone shows as a colored tag, the same way the banner itself is colored, not as a side stripe.
        return el("li", { className: "report-item announce-item" + (on ? "" : " is-fixed") },
            el("h3", { textContent: item.message }),
            end,
            el("p", { className: "report-meta" },
                el("span", { className: "report-reason " + (item.tone === "warning" ? "tone-warning" : "tone-info"), textContent: item.tone === "warning" ? "Warning" : "Info" }),
                ` ${item.author} · ${when(item.created_at)} · ${state}`),
            item.link ? el("p", { className: "report-note" }, el("a", { href: item.link, target: "_blank", rel: "noopener", textContent: item.link })) : null);
    })));
}

async function load() {
    try {
        const response = await fetch("/api/admin-announcements", { cache: "no-store" });
        if (!response.ok) throw new Error();
        render((await response.json()).announcements);
    } catch {
        body.replaceChildren(el("p", { className: "in-empty", textContent: "Couldn't load announcements. Reload the page to try again." }));
    }
}

message.addEventListener("input", () => { left.textContent = `${280 - message.value.length} left`; });

form.addEventListener("submit", async event => {
    event.preventDefault();
    const button = form.querySelector("button[type=submit]");
    button.disabled = true;
    status.className = "announce-status";
    status.textContent = "Posting…";
    try {
        const response = await fetch("/api/post-announcement", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ message: message.value, tone: tone.value, hours: hours.value, link: link.value }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || "Couldn't post that.");
        form.reset();
        left.textContent = "280 left";
        status.className = "announce-status is-done";
        status.textContent = "Posted. Players see it within a minute or so.";
        render(data.announcements);
    } catch (error) {
        status.className = "announce-status is-error";
        status.textContent = error.message;
    } finally {
        button.disabled = false;
    }
});

// Site-wide switches: reload every open page, self-play (the system, and who gets it by default), and file sharing between players.
const reloadAll = document.getElementById("reload-all");
const selfplayGlobal = document.getElementById("selfplay-global");
const selfplayDefault = document.getElementById("selfplay-default");
const p2pGlobal = document.getElementById("p2p-global");
const controlsStatus = document.getElementById("site-controls-status");
// Off until their state has loaded: unchecked would say a switch is off.
const switches = [selfplayGlobal, selfplayDefault, p2pGlobal];
let controlsLoaded = false;
let changes = 0;
let saving = 0;

async function siteControls(body) {
    // An answer from before the latest change must not undo it.
    const change = body ? ++changes : changes;
    if (body) saving++;
    const response = await fetch("/api/admin-site-controls", body
        ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
        : { cache: "no-store" }).finally(() => { if (body) saving--; });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "That didn't work.");
    if (change !== changes) return data;
    selfplayGlobal.checked = data.selfplayEnabled;
    selfplayDefault.checked = data.selfplayDefaultOn;
    p2pGlobal.checked = data.p2pEnabled;
    if (!controlsLoaded) for (const input of switches) input.disabled = false;
    controlsLoaded = true;
    return data;
}

function showControlsStatus(text, error = false) {
    controlsStatus.className = "announce-status " + (error ? "is-error" : "is-done");
    controlsStatus.textContent = text;
}

reloadAll.addEventListener("click", async () => {
    if (!await window.adminDialog({
        title: "Reload every open WebGFA page?",
        message: "Anyone mid-game loses progress that hasn't saved yet.",
        confirmLabel: "Reload",
        danger: true,
    })) return;
    reloadAll.disabled = true;
    try {
        await siteControls({ reload: true });
        showControlsStatus("Sent. Open pages reload within about a minute and a half.");
    } catch (error) {
        showControlsStatus(error.message, true);
    } finally {
        reloadAll.disabled = false;
    }
});

selfplayGlobal.addEventListener("change", async () => {
    const enabled = selfplayGlobal.checked;
    selfplayGlobal.disabled = true;
    try {
        await siteControls({ selfplayEnabled: enabled });
        showControlsStatus(enabled
            ? (selfplayDefault.checked ? "Self-play is on. Accounts you turned off stay off." : "Self-play is on, only for the accounts you turned on in Users.")
            : "Self-play is off for everyone. Open pages stop within 30 seconds.");
    } catch (error) {
        selfplayGlobal.checked = !enabled;
        showControlsStatus(error.message, true);
    } finally {
        selfplayGlobal.disabled = false;
    }
});

selfplayDefault.addEventListener("change", async () => {
    const on = selfplayDefault.checked;
    selfplayDefault.disabled = true;
    try {
        await siteControls({ selfplayDefaultOn: on });
        showControlsStatus(on
            ? "Every account and guest self-plays unless you turned it off in Users."
            : "Only accounts you turn on in Users self-play. Guests never do. Open pages stop within 30 seconds.");
    } catch (error) {
        selfplayDefault.checked = !on;
        showControlsStatus(error.message, true);
    } finally {
        selfplayDefault.disabled = false;
    }
});

p2pGlobal.addEventListener("change", async () => {
    const enabled = p2pGlobal.checked;
    p2pGlobal.disabled = true;
    try {
        await siteControls({ p2pEnabled: enabled });
        showControlsStatus(enabled
            ? "File sharing between players is on. Open pages join within about five minutes."
            : "File sharing between players is off. Open pages stop within a minute, and every file comes from WebGFA or the CDN.");
    } catch (error) {
        p2pGlobal.checked = !enabled;
        showControlsStatus(error.message, true);
    } finally {
        p2pGlobal.disabled = false;
    }
});

function loadControls() {
    if (saving) return;
    const before = changes;
    // The status line belongs to a change made since.
    const show = (...status) => { if (before === changes) showControlsStatus(...status); };
    siteControls().then(() => {
        if (controlsStatus.classList.contains("is-error")) show("");
    }, () => show("Couldn't load the switches. Open this tab again to retry.", true));
}

document.querySelector('[data-tab="announcements"]').addEventListener("click", () => { load(); loadControls(); });
load();
loadControls();
