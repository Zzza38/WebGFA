import { labelRows } from "./tables.js";

// Leaderboards tab: boards on/off, flagged (implausible) entries, and per-player remove / restore / reset.
const body = document.getElementById("lb-admin-body");
const count = document.getElementById("leaderboards-count");
let selectedBoard = "";

function el(tag, props = {}, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children.filter(child => child != null));
    return node;
}

const ago = time => {
    if (!time) return "";
    const minutes = Math.round((Date.now() - time) / 60000);
    if (minutes < 60) return Math.max(1, minutes) + "m ago";
    const hours = Math.round(minutes / 60);
    if (hours < 48) return hours + "h ago";
    return new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric" });
};

function show(value, format) {
    if (value === null || value === undefined) return "—";
    if (format === "big") return "1e" + value.toFixed(2);
    if (format === "percent") return Math.round(value * 100) + "%";
    if (format === "duration") return (value / 1000).toFixed(1) + "s";
    return Number.isInteger(value) ? value.toLocaleString() : value.toFixed(1);
}

async function act(payload, button) {
    if (button) button.disabled = true;
    const response = await fetch("/api/leaderboards/admin", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
    }).catch(() => null);
    if (!response?.ok) {
        const message = (await response?.json().catch(() => null))?.error ?? "The server didn't answer. Try again.";
        window.adminDialog({ title: "That didn't work", message, cancel: false });
        if (button) button.disabled = false;
        return;
    }
    load();
}

// A danger button asks first, in the admin page's own dialog.
function button(label, payload, className = "small-btn", confirmText) {
    const node = el("button", { type: "button", className, textContent: label });
    node.addEventListener("click", async () => {
        if (confirmText && !await window.adminDialog({ title: confirmText, confirmLabel: label, danger: true })) return;
        act(payload, node);
    });
    return node;
}

// Names stay as they are. site.js swaps letters in words like "game" everywhere else.
function exact(name) {
    const node = el("span", { textContent: name });
    node.dataset.exact = "";
    return node;
}

const actions = (...nodes) => el("div", { className: "row-actions" }, ...nodes);

function boardsSection(data) {
    const table = el("table", {},
        el("thead", {}, el("tr", {}, ...["Board", "Catalog entries", "Source", "Players", "Guests", "Public", ""].map(text => el("th", { textContent: text })))),
        el("tbody", {}, ...data.custom.map(board => el("tr", {},
            el("td", {}, el("a", { href: `/leaderboards/${board.slug}/`, target: "_blank", rel: "noopener", textContent: board.title })),
            el("td", { textContent: board.games.join(", ") }),
            el("td", { textContent: board.source === "server" ? "Server (proxy)" : "Saves" }),
            el("td", { textContent: board.players }),
            el("td", { textContent: board.guests }),
            el("td", { textContent: board.enabled ? "On" : "Off" }),
            el("td", {}, actions(
                button(board.enabled ? "Turn off" : "Turn on", { action: "toggle", board: board.board, enabled: !board.enabled }),
                (() => {
                    const view = el("button", { type: "button", className: "small-btn", textContent: selectedBoard === board.board ? "Hide entries" : "Entries" });
                    view.addEventListener("click", () => { selectedBoard = selectedBoard === board.board ? "" : board.board; load(); });
                    return view;
                })())),
        ))),
    );
    return el("section", { className: "lb-admin-block" }, el("h3", { className: "in-section", textContent: "Boards with their own stats" }),
        el("div", { className: "stats-table-container" }, table),
        el("p", { className: "in-note", textContent: "The controls below work on any of these boards, by board or game name." }));
}

function flagsSection(data) {
    const flagged = data.flags;
    count.hidden = !flagged.filter(flag => flag.status === "flagged").length;
    count.textContent = flagged.filter(flag => flag.status === "flagged").length;
    const format = flag => data.custom.find(board => board.board === flag.board)?.stats.find(stat => stat.id === flag.stat)?.format;
    const block = el("section", { className: "lb-admin-block" }, el("h3", { className: "in-section", textContent: "Flagged and removed" }));
    if (!flagged.length) {
        block.append(el("p", { className: "in-empty", textContent: "Nothing flagged. Every entry is within its game's sanity limits." }));
        return block;
    }
    block.append(el("div", { className: "stats-table-container" }, el("table", {},
        el("thead", {}, el("tr", {}, ...["Player", "Board", "Stat", "Status", "Why", "Value", "When", ""].map(text => el("th", { textContent: text })))),
        el("tbody", {}, ...flagged.map(flag => el("tr", {},
            el("td", {}, exact(flag.name)),
            el("td", {}, flag.slug ? el("a", { href: `/leaderboards/${flag.slug}/`, target: "_blank", rel: "noopener", textContent: flag.title }) : flag.title),
            el("td", { textContent: flag.stat === "*" ? "Whole entry" : flag.stat }),
            el("td", { textContent: flag.status === "flagged" ? "Flagged (hidden)" : "Removed" }),
            el("td", { textContent: flag.reason }),
            el("td", { textContent: flag.value === null ? "" : show(flag.value, format(flag)) }),
            el("td", { textContent: ago(flag.at) + (flag.by ? ` by ${flag.by}` : "") }),
            el("td", {}, actions(
                button(flag.status === "flagged" ? "Approve" : "Restore", { action: "restore", board: flag.board, name: flag.name, stat: flag.stat }),
                flag.status === "flagged" ? button("Remove entry", { action: "remove", board: flag.board, name: flag.name }, "danger-btn", `Take ${flag.name} off the ${flag.title} board?`) : null)),
        ))),
    )));
    return block;
}

function entriesSection(data) {
    const entries = data.entries;
    if (!entries) return null;
    const board = data.custom.find(entry => entry.board === entries.board);
    const stats = board?.stats ?? [];
    const block = el("section", { className: "lb-admin-block" }, el("h3", { className: "in-section", textContent: `${entries.title}: ${entries.players.length} players` }));
    if (!entries.players.length) {
        block.append(el("p", { className: "in-empty", textContent: "No one has stats here yet." }));
        return block;
    }
    const valueText = (player, stat) => (player.values[stat.id] ?? [])
        .map(entry => (entry.cat.length ? entry.cat.join("/") + ": " : "") + show(entry.value, stat.format)).join(", ") || "—";
    block.append(el("div", { className: "stats-table-container" }, el("table", {},
        el("thead", {}, el("tr", {}, ...["Player", ...stats.map(stat => stat.label), "Updated", "Flags", ""].map(text => el("th", { textContent: text })))),
        el("tbody", {}, ...entries.players.map(player => {
            const flags = Object.entries(player.flags).filter(([, flag]) => flag.status !== "approved");
            const removed = player.flags["*"]?.status === "removed";
            const statPick = el("select", { className: "lb-admin-stat", ariaLabel: "Stat to reset" },
                ...stats.map(stat => el("option", { value: stat.id, textContent: stat.label })));
            const reset = el("button", { type: "button", className: "small-btn", textContent: board?.source === "server" ? "Reset all" : "Reset" });
            reset.addEventListener("click", async () => {
                const label = board?.source === "server" ? "all of their games" : statPick.selectedOptions[0]?.textContent;
                const sure = await window.adminDialog({ title: `Reset ${player.name}'s ${label} on ${entries.title}?`, message: "This can't be undone.", confirmLabel: reset.textContent, danger: true });
                if (sure) act({ action: "reset", board: entries.board, name: player.name, stat: statPick.value }, reset);
            });
            return el("tr", {},
                el("td", {}, exact(player.name)),
                ...stats.map(stat => el("td", { textContent: valueText(player, stat) })),
                el("td", { textContent: ago(player.updatedAt) }),
                el("td", { textContent: flags.map(([stat, flag]) => `${stat === "*" ? "removed" : stat}: ${flag.reason}`).join("; ") }),
                el("td", {}, actions(
                    removed ? button("Restore", { action: "restore", board: entries.board, name: player.name })
                        : button("Remove", { action: "remove", board: entries.board, name: player.name }, "danger-btn", `Take ${player.name} off ${entries.title}?`),
                    board?.excludeBest ? button("Drop best game", { action: "exclude-best", board: entries.board, name: player.name }, "small-btn",
                        `Drop ${player.name}'s best game from Best on ${entries.title}? Their other stats keep it.`) : null,
                    board?.source === "server" ? null : statPick, reset)));
        })),
    )));
    return block;
}

function anyBoardSection(data) {
    const boardInput = el("input", { type: "text", placeholder: "Board or game (e.g. slope)", ariaLabel: "Board" });
    const playerInput = el("input", { type: "text", placeholder: "Username", ariaLabel: "Username" });
    const run = action => {
        const name = playerInput.value.trim();
        const boardName = boardInput.value.trim();
        if (action === "toggle") {
            if (!boardName) return;
            const plain = text => text.replaceAll("**", "").toLowerCase();
            const board = data.custom.find(entry => [entry.board, entry.slug, entry.title, ...entry.games].some(text => plain(text) === plain(boardName)));
            if (board) act({ action, board: board.board, enabled: !board.enabled });
            else window.adminDialog({ title: "That didn't work", message: `No board matches "${boardName}".`, cancel: false });
            return;
        }
        if (boardName && name) act({ action, board: boardName, name });
    };
    const make = (label, action, className = "small-btn") => {
        const node = el("button", { type: "button", className, textContent: label });
        node.addEventListener("click", () => run(action));
        return node;
    };
    return el("section", { className: "lb-admin-block" },
        el("h3", { className: "in-section", textContent: "Any board" }),
        el("div", { className: "field-row" }, boardInput, playerInput, make("Remove player", "remove", "danger-btn"), make("Restore player", "restore"), make("Turn board on/off", "toggle")),
        el("p", { className: "in-note", textContent: data.disabled.length ? `Switched off: ${data.disabled.join(", ")}` : "No boards are switched off." }));
}

async function load() {
    try {
        const response = await fetch("/api/leaderboards/admin" + (selectedBoard ? `?board=${encodeURIComponent(selectedBoard)}` : ""), { cache: "no-store" });
        if (!response.ok) throw new Error();
        const data = await response.json();
        body.replaceChildren(...[flagsSection(data), boardsSection(data), entriesSection(data), anyBoardSection(data)].filter(Boolean));
        body.querySelectorAll("tbody").forEach(labelRows);
    } catch {
        body.replaceChildren(el("p", { className: "in-empty", textContent: "Couldn't load leaderboards. Use Refresh to try again." }));
    }
}

document.getElementById("lb-admin-refresh").addEventListener("click", load);
document.querySelector('[data-tab="leaderboards"]').addEventListener("click", load);
load();
