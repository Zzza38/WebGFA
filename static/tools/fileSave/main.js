import * as engine from "/assets/js/save-engine.js";
const { exactTime, gameLabel, timeAgo } = engine;

const $ = id => document.getElementById(id);
const grid = $("games");
const statusLine = $("status");
const details = $("details");
const confirmDialog = $("confirm");
const importDialog = $("import");
const searchInput = $("search");
const filterSelect = $("filter");
const selectAll = $("select-all");

let model = null;
let catalog = {};
let art = new Map();
const selected = new Set();
let busy = false;
let openGame = null;

// ---------- Small helpers ----------

function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
        if (value === undefined || value === null || value === false) continue;
        if (key === "class") node.className = value;
        else if (key === "text") node.textContent = value;
        else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
        else if (key in node && typeof value !== "string") node[key] = value;
        else node.setAttribute(key, value === true ? "" : value);
    }
    node.append(...children.flat().filter(child => child !== null && child !== undefined && child !== false));
    return node;
}

function formatSize(bytes) {
    if (!bytes) return "empty";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function say(message, isError = false) {
    // An open game's dialog covers the page's status line and has one of its own.
    for (const line of [statusLine, details.querySelector(".sm-status")]) {
        if (!line) continue;
        line.textContent = message;
        line.classList.toggle("sm-error", isError);
    }
}

function plural(n, word) {
    return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function sourceText(source, fallback = "") {
    if (!source?.site) return fallback;
    return source.device ? `${source.site}, ${source.device}` : source.site;
}

function ask({ title, detail, action = "Continue", danger = false, input = null }) {
    $("confirm-title").textContent = title;
    $("confirm-detail").textContent = detail ?? "";
    $("confirm-detail").hidden = !detail;
    const actionButton = $("confirm-action");
    actionButton.textContent = action;
    actionButton.classList.toggle("wg-btn--danger", danger);
    const field = $("confirm-field");
    const text = $("confirm-input");
    field.hidden = !input;
    if (input) {
        $("confirm-input-label").textContent = input.label;
        text.value = input.value ?? "";
        text.placeholder = input.placeholder ?? "";
    }
    confirmDialog.returnValue = "";
    confirmDialog.showModal();
    if (input) text.select();
    return new Promise(resolve => {
        confirmDialog.addEventListener("close", () => {
            if (confirmDialog.returnValue !== "confirm") resolve(null);
            else resolve(input ? (text.value.trim() || input.placeholder || input.value || "") : true);
        }, { once: true });
    });
}

// Not a submit button: Enter in the text field presses the form's first one.
$("confirm-cancel").addEventListener("click", () => confirmDialog.close("cancel"));

function downloadFile(name, value) {
    const blob = new Blob([JSON.stringify(value)], { type: "application/json" });
    const link = el("a", { href: URL.createObjectURL(blob), download: name });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
}

function fileSlug(text) {
    return text.toLowerCase().replace(/\*\*/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "saves";
}

// ---------- Building the picture ----------

let openedFor = null;
async function load() {
    const user = await engine.currentUser(true);
    if (user && openedFor && user !== openedFor) {
        // What is on screen, an open dialog included, belongs to the last account.
        location.reload();
        await new Promise(() => {});
    }
    openedFor ??= user;
    let snapshot;
    try {
        snapshot = await engine.snapshotOverview(user);
    } catch (error) {
        // Account unreachable: still show this device.
        snapshot = { ...(await engine.snapshotOverview(null)), accountError: error.message };
    }
    const { state, groups, account, readAt, incomplete } = snapshot;
    const states = await engine.listStates(account ? user : null, account);

    const accountGames = new Map((account?.games ?? []).map(entry => [entry.game, entry]));
    const base = user ? state.synced[user] ?? {} : {};
    const names = new Set([...groups.keys(), ...accountGames.keys(), ...incomplete, ...states.map(entry => entry.game)]);
    const games = [...names].map(game => {
        const data = groups.get(game);
        const local = data ? engine.localInfo(state, data, game) : null;
        const remote = accountGames.get(game) ?? null;
        const verdict = user ? engine.compareGame({ local, account: remote, base: base[game] }) : local ? "guest" : "none";
        const foreign = ["upload", "local-only"].includes(verdict) && engine.mayBeAnothers(state, user, game, data, remote);
        // Newer, but maybe another player's. Without a base the server keeps the account copy it replaces.
        const unsure = foreign && verdict === "upload";
        return {
            game, data, local, remote, foreign, unsure, base: unsure ? "" : base[game] ?? "", incomplete: incomplete.has(game),
            verdict: unsure ? "conflict" : verdict,
            states: states.filter(entry => entry.game === game),
            log: state.log[game] ?? [],
        };
    });
    games.sort((a, b) => {
        if ((a.game === engine.UNSORTED) !== (b.game === engine.UNSORTED)) return a.game === engine.UNSORTED ? 1 : -1;
        const recent = item => Math.max(item.local?.updatedAt ?? 0, item.remote?.updatedAt ?? 0);
        return recent(b) - recent(a) || gameLabel(a.game).localeCompare(gameLabel(b.game));
    });
    model = { user, state, groups, account, readAt, games, accountError: snapshot.accountError, matcher: await engine.loadMatcher() };
    for (const game of [...selected]) if (!names.has(game)) selected.delete(game);
}

function verdictBadge(item) {
    const { verdict, local, remote } = item;
    if (item.incomplete) return ["Couldn't read all of it", "warn"];
    switch (verdict) {
    case "same": return ["Same on both", "ok"];
    case "upload": return ["This device is newer", "info"];
    case "download": return ["Account is newer", "info"];
    case "local-only": return [model.user && !model.accountError ? "Only on this device" : "On this device", "muted"];
    case "account-only": return ["Only in your account", "muted"];
    case "conflict": {
        if (local?.updatedAt && remote?.updatedAt && !item.unsure) {
            return [local.updatedAt > remote.updatedAt ? "Different: this device looks newer" : "Different: account looks newer", "warn"];
        }
        return ["Different copies, pick one", "warn"];
    }
    case "guest": return ["On this device", "muted"];
    default: return ["Save states only", "muted"];
    }
}

function localLine(item, detailed = false) {
    if (!item.local) return "On this device: nothing saved";
    const { updatedAt, source, from } = item.local;
    if (!updatedAt) return "On this device: saved before tracking started";
    const exact = detailed ? ` (${exactTime(updatedAt)})` : "";
    const where = from === "account" ? ` (loaded from your account${source ? `, made on ${source}` : ""})`
        : from === "file" ? " (loaded from a file)"
        : from === "state" ? " (restored from a save state)"
        : source ? ` (on ${source})` : "";
    return `On this device: updated ${timeAgo(updatedAt)}${exact}${where}`;
}

function localTitle(item) {
    return item.local?.updatedAt ? `Changed ${exactTime(item.local.updatedAt)}` : undefined;
}

function accountLine(item, detailed = false) {
    if (!model.user) return null;
    if (model.accountError) return "In your account: couldn't check";
    if (!item.remote) return "In your account: nothing saved";
    const exact = detailed && item.remote.updatedAt ? ` (${exactTime(item.remote.updatedAt)})` : "";
    const where = sourceText(item.remote.source);
    return `In your account: updated ${timeAgo(item.remote.updatedAt)}${exact}${where ? ` (from ${where})` : ""}`;
}

function accountTitle(item) {
    if (!item.remote?.updatedAt) return undefined;
    const parts = [`Changed ${exactTime(item.remote.updatedAt)}`];
    if (item.remote.uploadedAt) parts.push(`Uploaded ${exactTime(item.remote.uploadedAt)}`);
    return parts.join(" · ");
}

function cover(game, className = "sm-cover") {
    const box = el("span", { class: className, "aria-hidden": "true" });
    const face = el("span", { class: "sm-cover__face", text: game === engine.UNSORTED ? "?" : gameLabel(game) });
    box.append(face);
    const src = art.get(game) ?? art.get(game.trim());
    if (src) {
        const img = el("img", { alt: "", loading: "lazy", decoding: "async", referrerpolicy: "no-referrer", src });
        img.addEventListener("load", () => { if (img.naturalWidth) box.classList.add("has-art"); });
        img.addEventListener("error", () => img.remove());
        box.append(img);
    }
    return box;
}

function matchesFilter(item) {
    const query = searchInput.value.trim().toLowerCase();
    if (query && !gameLabel(item.game).toLowerCase().includes(query)) return false;
    switch (filterSelect.value) {
    case "attention": return item.verdict === "conflict" || item.verdict === "download" || item.game === engine.UNSORTED;
    case "device": return Boolean(item.local) && !item.remote;
    case "account": return Boolean(item.remote) && !item.local;
    case "states": return item.states.length > 0;
    default: return true;
    }
}

function render(keepDialog = false) {
    grid.setAttribute("aria-busy", "false");
    renderWhere();
    const visible = model.games.filter(matchesFilter);
    grid.replaceChildren(...visible.map(card));
    const empty = $("empty");
    empty.hidden = visible.length > 0;
    empty.textContent = model.games.length
        ? "No games match."
        : "No game saves yet. Play something and its progress shows up here within a minute.";
    const count = [...selected].length;
    selectAll.checked = visible.length > 0 && visible.every(item => selected.has(item.game));
    selectAll.indeterminate = count > 0 && !selectAll.checked;
    $("select-label").textContent = count ? `${count} selected` : "Select all";
    $("bulk-actions").classList.toggle("is-active", count > 0);
    for (const button of document.querySelectorAll("[data-bulk]")) {
        const kind = button.dataset.bulk;
        button.disabled = busy || !count || (!model.user && ["upload", "download", "delete-account"].includes(kind));
    }
    $("import-button").disabled = busy;
    if (!keepDialog && openGame !== null && details.open) renderDetails(openGame);
}

function renderWhere() {
    const source = engine.currentSource();
    $("device-label").textContent = source.site;
    const local = model.games.filter(item => item.local);
    const localBytes = local.reduce((sum, item) => sum + item.local.size, 0);
    $("device-detail").textContent = `${source.device} · ${local.length ? `${plural(local.length, "game")}, ${formatSize(localBytes)}` : "no saves yet"}`;
    const meter = $("account-meter");
    $("login-link").hidden = Boolean(model.user);
    if (!model.user) {
        $("account-label").textContent = "Not logged in";
        $("account-detail").textContent = "Saves stay on this device. You can still export and import files, and keep save states here.";
        meter.hidden = true;
        return;
    }
    $("account-label").textContent = model.user;
    if (model.accountError) {
        $("account-detail").textContent = "Couldn't reach your account. Showing this device only.";
        meter.hidden = true;
        return;
    }
    const remote = model.games.filter(item => item.remote);
    const { used, limit } = model.account.usage;
    const share = Math.min(1, used / limit);
    meter.hidden = false;
    meter.firstElementChild.style.width = `${Math.max(2, share * 100)}%`;
    meter.classList.toggle("is-near", share > 0.8);
    const near = share > 0.8 ? " Almost full: delete old save states or games you don't play." : "";
    $("account-detail").textContent = `${plural(remote.length, "game")} · ${formatSize(used)} of ${formatSize(limit)} used (saves plus save states).${near}`;
}

function card(item) {
    const [badge, tone] = verdictBadge(item);
    const acctText = accountLine(item);
    const lines = [
        { text: localLine(item), title: localTitle(item) },
        acctText ? { text: acctText, title: accountTitle(item) } : null,
    ].filter(Boolean);
    const size = Math.max(item.local?.size ?? 0, item.remote?.size ?? 0);
    const box = el("input", {
        type: "checkbox", class: "tl-check sm-card__check", checked: selected.has(item.game), value: item.game,
        "aria-label": `Select ${gameLabel(item.game)}`,
        onchange: event => {
            if (event.target.checked) selected.add(item.game);
            else selected.delete(item.game);
            const focused = document.activeElement === event.target;
            render();
            // render() replaced this checkbox with a new one.
            if (focused) [...grid.querySelectorAll(".sm-card__check")].find(input => input.value === item.game)?.focus({ preventScroll: true });
        },
    });
    const open = el("button", { type: "button", class: "sm-card__open", onclick: () => showDetails(item.game) },
        cover(item.game),
        el("span", { class: "sm-card__body" },
            el("span", { class: "sm-card__title", text: gameLabel(item.game) }),
            el("span", { class: `sm-badge sm-badge--${tone}`, text: badge }),
            ...lines.map(line => el("span", { class: "sm-card__line", text: line.text, title: line.title })),
            el("span", { class: "sm-card__meta", text: [formatSize(size), item.states.length ? plural(item.states.length, "save state") : ""].filter(Boolean).join(" · ") }),
        ));
    return el("article", { class: "wg-panel sm-card" + (selected.has(item.game) ? " is-selected" : "") }, box, open);
}

// ---------- One game ----------

function findItem(game) {
    return model.games.find(item => item.game === game);
}

function showDetails(game) {
    openGame = game;
    renderDetails(game);
    if (!details.open) details.showModal();
}

details.addEventListener("close", () => {
    openGame = null;
    softRefresh();
});

function renderDetails(game) {
    const item = findItem(game);
    if (!item) {
        details.close();
        return;
    }
    const [badge, tone] = verdictBadge(item);
    const user = model.user;
    const actions = el("div", { class: "sm-actions" },
        user && el("button", { class: "wg-btn wg-btn--sm", type: "button", disabled: busy || !item.local, onclick: () => uploadGames([game]) }, "Upload to account"),
        user && el("button", { class: "wg-btn wg-btn--sm wg-btn--ghost", type: "button", disabled: busy || !item.remote, onclick: () => downloadGames([game]) }, "Download to this device"),
        el("button", { class: "wg-btn wg-btn--sm wg-btn--ghost", type: "button", disabled: busy || (!item.local && !item.remote), onclick: () => exportGames([game]) }, "Export as a file"),
        el("button", { class: "wg-btn wg-btn--sm wg-btn--ghost", type: "button", disabled: busy, onclick: () => pickImport(game) }, "Import from a file"),
        el("button", { class: "wg-btn wg-btn--sm wg-btn--ghost", type: "button", disabled: busy || !item.local, onclick: () => deleteDevice([game]) }, "Delete from this device"),
        user && el("button", { class: "wg-btn wg-btn--sm wg-btn--ghost", type: "button", disabled: busy || !item.remote, onclick: () => deleteAccount([game]) }, "Delete from account"),
    );

    const stateName = el("input", { class: "wg-input", maxlength: "80", placeholder: engine.defaultStateName(), "aria-label": "Save state name" });
    const states = el("section", { class: "sm-section" },
        el("h3", { text: "Save states" }),
        el("p", { class: "sm-muted", text: user
            ? "Snapshots go to your account unless the save may belong to someone else. Those stay on this device. Restoring a snapshot backs up the current save first."
            : "Snapshots of this game's save, kept on this device. Log in to keep them in your account." }),
        el("form", { class: "sm-state-form", onsubmit: event => { event.preventDefault(); createState(game, stateName.value.trim() || stateName.placeholder); } },
            stateName,
            el("button", { class: "wg-btn wg-btn--sm", type: "submit", disabled: busy || (!item.local && !item.remote) }, "Save a state")),
        item.states.length
            ? el("ul", { class: "sm-states" }, item.states.map(entry => el("li", {},
                el("span", { class: "sm-states__text" },
                    el("b", { text: entry.name }),
                    el("small", {
                        text: [user && entry.local ? "On this device" : null, entry.auto ? "Automatic" : null, timeAgo(entry.createdAt), formatSize(entry.size), sourceText(entry.source)].filter(Boolean).join(" · "),
                        title: entry.createdAt ? exactTime(entry.createdAt) : undefined,
                    })),
                el("span", { class: "sm-states__actions" },
                    el("button", { class: "wg-btn wg-btn--sm", type: "button", disabled: busy, onclick: () => restoreState(game, entry) }, "Restore"),
                    el("button", { class: "wg-btn wg-btn--sm wg-btn--ghost", type: "button", disabled: busy, onclick: () => renameState(entry) }, "Rename"),
                    el("button", { class: "wg-btn wg-btn--sm wg-btn--ghost", type: "button", disabled: busy, onclick: () => deleteState(entry) }, "Delete")),
            )))
            : el("p", { class: "sm-muted", text: "No save states yet." }),
    );

    const units = item.data ? engine.listUnits(item.data).filter(unit => !unit.shared) : [];
    const unsorted = game === engine.UNSORTED;
    const contents = el("section", { class: "sm-section" },
        el("details", { class: "sm-more tl-details", open: unsorted },
            el("summary", { text: unsorted ? "Which game are these from?" : `What's in this save (${plural(units.length, "piece")})` }),
            el("div", {},
                el("p", { class: "sm-muted", text: unsorted
                    ? "WebGFA hasn't seen these change while a game was open, and the names don't match a game. Pick the game each one belongs to. Playing the game also sorts them automatically."
                    : "WebGFA tells games apart by watching what changes while each game is open. If something landed in the wrong game, move it." }),
                units.length
                    ? el("ul", { class: "sm-units" }, units.map(unit => unitRow(game, unit)))
                    : el("p", { class: "sm-muted", text: "Nothing on this device." }))),
    );

    const history = item.log.length
        ? el("section", { class: "sm-section" }, el("h3", { text: "Recent history on this device" }),
            el("ul", { class: "sm-log" }, item.log.map(entry => el("li", {},
                el("span", { text: entry.text }),
                el("small", { text: timeAgo(entry.at), title: entry.at ? exactTime(entry.at) : undefined })))))
        : null;

    const detailedAccount = accountLine(item, true);
    details.replaceChildren(
        el("header", { class: "sm-details__head" },
            cover(game, "sm-cover sm-cover--big"),
            el("div", {},
                el("h2", { id: "details-title", text: gameLabel(game) }),
                el("span", { class: `sm-badge sm-badge--${tone}`, text: badge }),
                el("p", { text: localLine(item, true), title: localTitle(item) }),
                detailedAccount && el("p", { text: detailedAccount, title: accountTitle(item) }),
                catalog[game] && el("a", { class: "wg-btn wg-btn--sm sm-play", href: catalog[game] }, "Play")),
            el("button", { class: "tl-close", type: "button", "aria-label": "Close", onclick: () => details.close() }, "×")),
        actions,
        el("p", { class: statusLine.className, role: "status", text: statusLine.textContent }),
        states,
        contents,
        ...(history ? [history] : []),
    );
}

let gameOptions;
function gameDatalist() {
    if (gameOptions) return gameOptions;
    gameOptions = el("datalist", { id: "sm-game-names" }, Object.keys(catalog).sort().map(name => el("option", { value: name })));
    document.body.append(gameOptions);
    return gameOptions;
}

function unitRow(game, unit) {
    gameDatalist();
    const how = engine.howKnown(model.state, model.matcher, unit);
    const input = el("input", { class: "wg-input", list: "sm-game-names", placeholder: "Type a game name", "aria-label": `Game for ${engine.describeUnit(unit)}` });
    const form = el("form", { class: "sm-unit__move", onsubmit: async event => {
        event.preventDefault();
        // "Run 3 " has a space at the end in the catalog.
        const typed = input.value.trim();
        const target = Object.keys(catalog).find(name => name.trim() === typed);
        if (target === undefined) {
            say("Pick a game from the list.", true);
            return;
        }
        await engine.assignUnits([unit.id], target);
        say(`Moved to ${gameLabel(target)}.`);
        await refresh();
    } }, input, el("button", { class: "wg-btn wg-btn--sm wg-btn--ghost", type: "submit" }, game === engine.UNSORTED ? "Sort" : "Move"));
    const unitAt = model.state.units[unit.id]?.at || 0;
    return el("li", { class: "sm-unit" },
        el("span", { class: "sm-unit__text" },
            el("b", { text: engine.describeUnit(unit) }),
            el("small", {
                text: [formatSize(unit.size), how === "unknown" ? "game unknown" : how, unitAt ? `changed ${timeAgo(unitAt)}` : null].filter(Boolean).join(" · "),
                title: unitAt ? `Changed ${exactTime(unitAt)}` : undefined,
            })),
        form);
}

// ---------- Actions ----------

async function runTask(label, task) {
    if (busy) return;
    busy = true;
    say(label);
    render();
    try {
        const message = await task();
        if (message) say(message);
    } catch (error) {
        console.error(error);
        say(error.message || "Something went wrong.", true);
    } finally {
        busy = false;
        await refresh();
    }
}

// What a task did, as an error when some games were left out.
function report(count, done, problem) {
    if (problem) throw new Error(count ? `${done} ${problem}` : problem);
    return done;
}

function names(list) {
    const labels = list.map(gameLabel);
    return labels.length <= 3 ? labels.join(", ") : `${labels.slice(0, 2).join(", ")} and ${labels.length - 2} more`;
}

// A save this browser could only partly read must not replace or pass for a full one.
function partlyRead(items) {
    const broken = items.filter(item => item.incomplete);
    if (broken.length) say(`This browser couldn't read all of ${names(broken.map(item => item.game))}. Reload the page and try again.`, true);
    return broken.length > 0;
}

async function uploadGames(games) {
    const items = games.map(findItem).filter(item => item?.local);
    if (partlyRead(items)) return;
    if (!items.length) return say("None of those have a save on this device.", true);
    const risky = items.filter(item => item.remote && item.verdict !== "upload" && item.verdict !== "same");
    if (risky.length) {
        const warning = risky.some(item => item.foreign) ? "Someone else may have played on this device. " : "";
        const ok = await ask({
            title: risky.length === 1 ? `Replace the account save for ${gameLabel(risky[0].game)}?` : `Replace account saves for ${risky.length} games?`,
            detail: `${warning}Your account has a different save for ${names(risky.map(item => item.game))}${risky.length === 1 && risky[0].remote ? `, from ${timeAgo(risky[0].remote.updatedAt)}` : ""}. This device's copy will replace it. The account copy is kept as an automatic save state, so you can get it back.`,
            action: "Replace account save",
        });
        if (!ok) return;
    }
    // Replacing one was a question already.
    const foreign = items.filter(item => item.foreign && !item.remote);
    if (foreign.length) {
        const one = foreign.length === 1;
        const ok = await ask({
            title: `Is ${names(foreign.map(item => item.game))} yours?`,
            detail: `Someone else played on this browser, and ${one ? "this save" : "these saves"} may be theirs. Upload ${one ? "it" : "them"} only if you want ${one ? "it" : "them"} in your account.`,
            action: "Upload to my account",
        });
        if (!ok) return;
    }
    await runTask("Uploading…", async () => {
        const results = await engine.uploadGames(items.map(item => ({
            game: item.game, data: item.data, updatedAt: item.local.updatedAt, force: risky.includes(item), baseHash: item.base,
        })), model.user, model.readAt);
        const values = Object.values(results);
        const stale = Object.entries(results).filter(([, result]) => result.status === "stale").map(([game]) => game);
        const conflicts = Object.entries(results).filter(([, result]) => result.status === "conflict").map(([game]) => game);
        const tooBig = Object.entries(results).filter(([, result]) => result.status === "too-large").map(([game]) => game);
        const full = Object.entries(results).filter(([, result]) => result.status === "full").map(([game]) => game);
        // The question before replacing promised to keep the account copy.
        const notKept = full.filter(game => risky.some(item => item.game === game));
        const noRoom = full.filter(game => !notKept.includes(game));
        const done = values.filter(result => result.status === "saved" || result.status === "same").length;
        const problems = [
            stale.length && `${names(stale)} has a newer save in your account. Check it and try again if you still want to replace it.`,
            conflicts.length && `${names(conflicts)} changed in your account a moment ago. Check it and try again.`,
            tooBig.length && `${names(tooBig)} is over 10 MB, too big to upload. Export it as a file instead.`,
            notKept.length && `Your account has no room to keep the old copy of ${names(notKept)}, so nothing was replaced there.`,
            noRoom.length && `Your account has no room for ${names(noRoom)}.`,
            full.length && "Delete some save states or another game's account save first.",
        ].filter(Boolean);
        if (problems.length) throw new Error(`${done ? `Uploaded ${plural(done, "game")}. ` : ""}${problems.join(" ")}`);
        return `Uploaded ${plural(done, "game")} to your account.`;
    });
}

async function downloadGames(games) {
    const items = games.map(findItem).filter(item => item?.remote);
    if (!items.length) return say("None of those have a save in your account.", true);
    const replacing = items.filter(item => item.local && item.local.hash !== item.remote.hash);
    if (replacing.length) {
        const ok = await ask({
            title: replacing.length === 1 ? `Replace this device's save for ${gameLabel(replacing[0].game)}?` : `Replace this device's saves for ${replacing.length} games?`,
            detail: `Your account copy will replace the save on this device for ${names(replacing.map(item => item.game))}. This device's copy is kept as an automatic save state first. Close the game if it's open, or it may save over this.`,
            action: "Replace with account save",
        });
        if (!ok) return;
    }
    await runTask("Downloading…", async () => {
        const { count, text } = await engine.loadCopies(items.map(item => item.game), model.user);
        return report(count, `Loaded ${plural(count, "game")} onto this device. Reopen a game to see its save.`, text);
    });
}

async function exportGames(games) {
    const items = games.map(findItem).filter(item => item && (item.local || item.remote));
    if (partlyRead(items)) return;
    if (!items.length) return say("Nothing to export.", true);
    await runTask("Preparing your file…", async () => {
        const needAccount = items.filter(item => !item.local).map(item => item.game);
        const copies = needAccount.length && model.user ? await engine.downloadAccount(needAccount, model.user) : {};
        const left = needAccount.filter(game => !Object.hasOwn(copies, game));
        const problem = left.length && engine.noProgress(left, "it isn't in the file");
        const entries = items.flatMap(item => {
            if (item.local) return [{ game: item.game, data: item.data, updatedAt: item.local.updatedAt, source: engine.currentSource() }];
            const copy = copies[item.game];
            return copy ? [{ game: item.game, data: copy.data, updatedAt: copy.updatedAt, source: copy.source }] : [];
        });
        if (!entries.length) throw new Error(problem);
        const date = new Date().toISOString().slice(0, 10);
        const name = entries.length === 1 ? `${fileSlug(entries[0].game)}-save-${date}.json` : `webgfa-saves-${date}.json`;
        downloadFile(name, engine.buildExport(entries));
        return report(entries.length, `Exported ${plural(entries.length, "game")}.`, problem);
    });
}

async function deleteDevice(games) {
    const items = games.map(findItem).filter(item => item?.local);
    if (!items.length) return say("None of those have a save on this device.", true);
    const ok = await ask({
        title: items.length === 1 ? `Delete ${gameLabel(items[0].game)} from this device?` : `Delete ${items.length} games from this device?`,
        detail: `This removes the save for ${names(items.map(item => item.game))} from this browser. A copy is kept as an automatic save state. Your account copy isn't touched.`,
        action: "Delete from this device", danger: true,
    });
    if (!ok) return;
    await runTask("Deleting…", async () => {
        const { failed, text } = await engine.eachGame(items.map(item => [item.game]), "delete", game => engine.removeGameFromDevice(game, model.user));
        const count = items.length - failed.length;
        return report(count, `Deleted ${plural(count, "game")} from this device.`, text);
    });
}

async function deleteAccount(games) {
    const items = games.map(findItem).filter(item => item?.remote);
    if (!items.length) return say("None of those have a save in your account.", true);
    const ok = await ask({
        title: items.length === 1 ? `Delete ${gameLabel(items[0].game)} from your account?` : `Delete ${items.length} games from your account?`,
        detail: `This removes the account copy for ${names(items.map(item => item.game))}. A copy is kept as an automatic save state. Saves on your devices aren't touched.`,
        action: "Delete from account", danger: true,
    });
    if (!ok) return;
    await runTask("Deleting…", async () => {
        const { deleted, kept } = await engine.deleteFromAccount(items.map(item => item.game), model.user);
        if (kept.length) throw new Error(`Couldn't delete ${names(kept)}. Your account has no room to keep a copy, so delete some save states first.`);
        if (!deleted.length) return `${items.length === 1 ? "That save was" : "Those saves were"} already gone from your account.`;
        return `Deleted ${plural(deleted.length, "game")} from your account.`;
    });
}

async function createState(game, name) {
    if (!findItem(game)) return;
    await runTask("Saving a state…", async () => {
        // Whose save it is gets checked now, so the save has to be from now as well.
        await load();
        const item = findItem(game);
        if (!item) throw new Error("That save is gone.");
        if (item.incomplete) throw new Error(`This browser couldn't read all of ${gameLabel(game)}. Reload the page and try again.`);
        const { local } = await engine.createState({
            user: model.user, game, name, data: item.data, fromAccount: !item.local && Boolean(item.remote),
        });
        return model.user && local ? `Saved "${name}" in this browser only, because this save may be someone else's.` : `Saved "${name}".`;
    });
}

async function restoreState(game, entry) {
    const ok = await ask({
        title: `Restore "${entry.name}"?`,
        detail: `This replaces the save for ${gameLabel(game)} on this device with the one from ${timeAgo(entry.createdAt)}. The current save is snapshotted first. Close the game if it's open.`,
        action: "Restore",
    });
    if (!ok) return;
    await runTask("Restoring…", async () => {
        const full = await engine.getState(model.user, entry.id);
        if (!full?.data) throw new Error("That save state is gone.");
        await engine.applyGame(game, full.data, { from: "state", source: full.source, label: `restoring "${entry.name}"` },
            // The account can't take the backup while it's unreachable, so that stays on this device too.
            model.accountError ? null : model.user);
        return `Restored "${entry.name}". Reopen the game to see it.`;
    });
}

async function renameState(entry) {
    const name = await ask({ title: "Rename save state", action: "Rename", input: { label: "Name", value: entry.name } });
    if (!name) return;
    await runTask("Renaming…", async () => {
        await engine.renameState(model.user, entry.id, name);
        return `Renamed to "${name}".`;
    });
}

async function deleteState(entry) {
    const ok = await ask({ title: `Delete "${entry.name}"?`, detail: "This save state will be gone for good.", action: "Delete", danger: true });
    if (!ok) return;
    await runTask("Deleting…", async () => {
        await engine.deleteStates(model.user, [entry.id]);
        return `Deleted "${entry.name}".`;
    });
}

// ---------- Import ----------

let importTarget = null;
function pickImport(game = null) {
    importTarget = game;
    $("import-file").value = "";
    $("import-file").click();
}

$("import-button").addEventListener("click", () => pickImport(null));
$("import-file").addEventListener("change", async event => {
    const file = event.target.files?.[0];
    if (!file) return;
    let entries;
    try {
        entries = await engine.readExport(await file.text());
    } catch (error) {
        say(error.message, true);
        return;
    }
    if (importTarget !== null) {
        const target = importTarget;
        let entry = entries.get(target);
        if (!entry && entries.size === 1) {
            const [[other, only]] = entries;
            const ok = await ask({
                title: `Use this file for ${gameLabel(target)}?`,
                detail: `The file has a save for ${gameLabel(other)}, not ${gameLabel(target)}. Load it into ${gameLabel(target)} anyway?`,
                action: "Load it",
            });
            if (!ok) return;
            entry = only;
        }
        if (!entry) return say(`That file has no save for ${gameLabel(target)}.`, true);
        await importEntries([[target, entry]]);
        return;
    }
    const list = $("import-list");
    list.replaceChildren(...[...entries].map(([game, entry]) => el("li", {},
        el("label", {},
            el("input", { type: "checkbox", class: "tl-check", value: game, checked: true }),
            cover(game, "sm-cover sm-cover--tiny"),
            el("span", {}, el("b", { text: gameLabel(game) }),
                el("small", { text: [formatSize(engine.dataSize(entry.data)), entry.updatedAt ? `saved ${timeAgo(entry.updatedAt)}` : null, sourceText(entry.source)].filter(Boolean).join(" · ") }))))));
    $("import-detail").textContent = `${file.name} has saves for ${plural(entries.size, "game")}. Checked games replace their save on this device (the current save is snapshotted first).${model.user ? " They upload to your account afterwards." : ""}`;
    importDialog.returnValue = "";
    importDialog.showModal();
    importDialog.addEventListener("close", async () => {
        if (importDialog.returnValue !== "confirm") return;
        const chosen = [...list.querySelectorAll("input:checked")].map(input => input.value);
        await importEntries(chosen.map(game => [game, entries.get(game)]));
    }, { once: true });
});

async function importEntries(list) {
    if (!list.length) return;
    await runTask("Loading from file…", async () => {
        const { failed, text } = await engine.eachGame(list, "load", (game, entry) =>
            engine.applyGame(game, entry.data, { from: "file", source: entry.source, label: "importing a file" }, model.user));
        const count = list.length - failed.length;
        return report(count, `Loaded ${plural(count, "game")} from the file. Reopen a game to see its save.`, text);
    });
}

// ---------- Wiring ----------

for (const button of document.querySelectorAll("[data-bulk]")) {
    button.addEventListener("click", () => {
        const games = [...selected];
        const action = {
            upload: uploadGames, download: downloadGames, export: exportGames,
            "delete-device": deleteDevice, "delete-account": deleteAccount,
        }[button.dataset.bulk];
        action?.(games);
    });
}

selectAll.addEventListener("change", () => {
    const visible = model.games.filter(matchesFilter);
    if (selectAll.checked) visible.forEach(item => selected.add(item.game));
    else visible.forEach(item => selected.delete(item.game));
    render();
});
searchInput.addEventListener("input", () => render());
filterSelect.addEventListener("change", () => render());

let refreshing = null;
async function refresh(keepDialog = false) {
    // One that is already running may have read the saves before the change this call is about.
    while (refreshing) await refreshing;
    refreshing = (async () => {
        try {
            await load();
            render(keepDialog);
        } catch (error) {
            console.error(error);
            say(error.message || "Couldn't read saves.", true);
        } finally {
            refreshing = null;
        }
    })();
    return refreshing;
}

// Rebuilding the open dialog would drop what someone is typing in it, so a background refresh only updates the saves its
// buttons use. Closing the dialog, or using one of its buttons, redraws it.
let refreshTimer;
const waiting = () => document.hidden || busy || refreshing || confirmDialog.open || importDialog.open;
function softRefresh() {
    if (waiting()) return;
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => { if (!waiting()) refresh(true); }, 600);
}
window.addEventListener("storage", softRefresh);
window.addEventListener("webgfa:saves-changed", softRefresh);
window.addEventListener("focus", softRefresh);
document.addEventListener("visibilitychange", softRefresh);
setInterval(softRefresh, 30_000);

(async () => {
    [catalog, art] = await Promise.all([engine.loadCatalog(), engine.loadArtwork().catch(() => new Map())]);
    await refresh();
    // Tracking info is written by the scan that runs on every page. Make sure the first one finished.
    if (!engine.readState().baselineAt) {
        const { data, unreadable } = await engine.captureAll();
        await engine.recordChanges(data, null, { scope: "full", unreadable });
        await refresh();
    }
})();
