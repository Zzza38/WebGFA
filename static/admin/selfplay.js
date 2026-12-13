// Admin "Self-play" tab: Rookery chess self-play run in visitors' browsers (see src/selfplay-stats.ts).
const $ = id => document.getElementById("sp-" + id);
const tab = document.getElementById("selfplay-tab");
let report;
let timer;
let loading = false;

const whole = n => Math.round(n).toLocaleString();
function short(n) {
    if (n >= 1e9) return (n / 1e9).toFixed(n >= 1e10 ? 0 : 1) + "B";
    if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + "M";
    if (n >= 1e4) return (n / 1e3).toFixed(n >= 1e5 ? 0 : 1) + "k";
    return whole(n);
}
const plural = (n, word) => `${whole(n)} ${word}${n === 1 ? "" : "s"}`;
const rate = n => n >= 100 ? whole(n) : n.toFixed(n >= 10 ? 1 : 2);
const percent = n => (n * 100).toFixed(n && n < 0.01 ? 2 : 1) + "%";
const hourLabel = t => new Date(t).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
function bytes(n) {
    const units = ["B", "KB", "MB", "GB", "TB"];
    let i = 0;
    while (n >= 1000 && i < units.length - 1) { n /= 1000; i++; }
    return (i ? n.toFixed(1) : n) + " " + units[i];
}

function tiles(host, items) {
    host.replaceChildren(...items.map(([label, value, note]) => {
        // Same stat tile as the Dashboard (insights.css .in-stat).
        const tile = document.createElement("div");
        tile.className = "in-stat";
        const caption = document.createElement("div");
        caption.className = "in-stat-label";
        caption.textContent = label;
        const strong = document.createElement("strong");
        strong.textContent = value;
        tile.append(caption, strong);
        if (note) {
            const small = document.createElement("div");
            small.className = "in-stat-hint";
            small.textContent = note;
            tile.append(small);
        }
        return tile;
    }));
}

function chart(hourly) {
    const bars = $("bars");
    const peak = Math.max(0, ...hourly.map(h => h.positions));
    $("axis").firstElementChild.textContent = peak ? short(peak) : "";
    bars.classList.toggle("quiet", !peak);
    bars.setAttribute("aria-label", `Positions per hour over the last 48 hours, peak ${whole(peak)}`);
    bars.replaceChildren(...hourly.map((h, index) => {
        const column = document.createElement("div");
        column.className = "sp-col";
        column.tabIndex = 0;
        const text = `${hourLabel(h.start)} · ${whole(h.positions)} positions · ${whole(h.games)} games · ${h.runners} runner${h.runners === 1 ? "" : "s"}`;
        column.title = text;
        const track = document.createElement("span");
        track.className = "analytics-track";
        const bar = document.createElement("i");
        bar.style.setProperty("--height", (peak ? Math.max(h.positions ? 2 : 0, 100 * h.positions / peak) : 0) + "%");
        track.append(bar);
        const tick = document.createElement("span");
        tick.className = "analytics-tick";
        if (index % 12 === 0) tick.textContent = new Date(h.start).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
        column.append(track, tick);
        const show = () => { $("tip").textContent = text; };
        column.addEventListener("mouseenter", show);
        column.addEventListener("focus", show);
        return column;
    }));
}

function contributors() {
    const list = report?.topAccounts?.[tab.querySelector('input[name="sp-range"]:checked').value] ?? [];
    const rows = $("rows");
    rows.replaceChildren();
    if (!list.length) {
        const cell = rows.insertRow().insertCell();
        cell.colSpan = 5;
        cell.className = "in-empty";
        cell.textContent = "No uploads in this range yet.";
        return;
    }
    for (const a of list) {
        const row = rows.insertRow();
        row.insertCell().textContent = a.account === "guest" ? "Guests (not signed in)" : a.account;
        for (const value of [a.positions, a.games, a.rejected]) row.insertCell().textContent = whole(value);
        const action = row.insertCell();
        if (a.account !== "guest") {
            const out = optOuts.some(o => o.username === a.account);
            const button = document.createElement("button");
            button.type = "button";
            button.className = "small-btn";
            button.textContent = out ? "Allow again" : "Opt out";
            button.addEventListener("click", () => setOptOut(a.account, !out));
            action.append(button);
        }
    }
}

// ---------- Opt-outs (src/selfplay-optout.ts) ----------
let optOuts = [];

function renderOptOuts() {
    const rows = $("optouts");
    rows.replaceChildren();
    if (!optOuts.length) {
        const cell = rows.insertRow().insertCell();
        cell.colSpan = 4;
        cell.className = "in-empty";
        cell.textContent = "Nobody is opted out.";
    }
    for (const o of optOuts) {
        const row = rows.insertRow();
        row.insertCell().textContent = o.username;
        row.insertCell().textContent = new Date(o.at).toLocaleString();
        row.insertCell().textContent = o.by;
        const button = document.createElement("button");
        button.type = "button";
        button.className = "small-btn";
        button.textContent = "Allow again";
        button.addEventListener("click", () => setOptOut(o.username, false));
        row.insertCell().append(button);
    }
    if (report) contributors();
}

async function loadOptOuts() {
    try {
        const response = await fetch("/api/admin-selfplay-optouts", { cache: "no-store" });
        if (!response.ok) throw new Error(`The server answered ${response.status}.`);
        optOuts = (await response.json()).optOuts;
        renderOptOuts();
    } catch (error) {
        $("optout-msg").textContent = "Couldn't load the opt-out list. " + (error?.message ?? "");
    }
}

async function setOptOut(username, optedOut) {
    $("optout-msg").textContent = "";
    try {
        const response = await fetch("/api/admin-selfplay-optout", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ username, optedOut }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || `The server answered ${response.status}.`);
        optOuts = data.optOuts;
        renderOptOuts();
        $("optout-msg").textContent = optedOut
            ? `${username} is opted out. Open tabs stop at the next status check.`
            : `${username} runs self-play again from their next page load.`;
        return true;
    } catch (error) {
        $("optout-msg").textContent = error?.message ?? "That didn't work.";
    }
}

$("optout-form").addEventListener("submit", event => {
    event.preventDefault();
    const name = $("optout-name").value.trim();
    if (!name) return;
    setOptOut(name, true).then(saved => {
        if (saved && $("optout-name").value.trim() === name) $("optout-name").value = "";
    });
});

function render(data) {
    report = data;
    const { current: now, lastHour, lastDay, allTime: all, rookery } = data;
    tiles($("now"), [
        ["Positions per second", rate(now.positionsPerSec)],
        ["Games per minute", rate(now.gamesPerMin)],
        ["Active runners", whole(now.activeRunners), "browsers that uploaded in the last 3 minutes"],
        ["Per runner", rate(now.perRunnerPositionsPerSec) + "/s", "positions per second per browser"],
    ]);
    chart(data.hourly);
    tiles($("webgfa"), [
        ["Positions, last hour", short(lastHour.positions), `${plural(lastHour.games, "game")} · ${plural(lastHour.runners, "runner")}`],
        ["Positions, last 24 hours", short(lastDay.positions), `${plural(lastDay.games, "game")} · ${plural(lastDay.runners, "runner")} · ${plural(lastDay.accounts, "account")}`],
        ["Positions, all time", short(all.positions), `${plural(all.games, "game")} in ${plural(all.batches, "upload")}`],
        ["Average rate", rate(all.averagePositionsPerSec) + "/s", `${short(all.averagePositionsPerDay)} positions per active day`],
        ["Positions per game", rate(all.positionsPerGame)],
        ["Rejected games", percent(all.rejectRate), `${whole(all.rejected)} rejected by the server's checks`],
        ["Best hour", all.peakHour ? short(all.peakHour.positions) : "—", all.peakHour ? hourLabel(all.peakHour.start) : "no uploads yet"],
    ]);
    if (rookery) {
        tiles($("rookery"), [
            ["Positions", short(rookery.positions), whole(rookery.positions)],
            ["Games", short(rookery.games), whole(rookery.games)],
            ["Positions per game", rookery.games ? rate(rookery.positions / rookery.games) : "—"],
            ["Sessions", whole(rookery.sessions)],
            ["Contributors today", whole(rookery.contributorsToday)],
            ["WebGFA's share", rookery.positions ? percent(Math.min(1, all.positions / rookery.positions)) : "—", "of all positions, since WebGFA tracking began"],
            ["Storage", bytes(rookery.storage?.usedBytes ?? 0), `of ${bytes(rookery.storage?.capBytes ?? 0)}${rookery.storage?.full ? " · FULL, uploads are refused" : ""}`],
        ]);
    } else {
        tiles($("rookery"), [["Rookery server", "Offline", "it didn't answer, so visitors' self-play is paused"]]);
    }
    contributors();
    $("since").textContent = `WebGFA has tracked self-play since ${new Date(data.since).toLocaleString()}. Hourly totals are kept for good; per-runner detail for 2 days.`;
    $("updated").textContent = "Updated " + new Date(data.now).toLocaleTimeString();
}

async function load() {
    if (loading) return;
    loading = true;
    try {
        const response = await fetch("/api/admin-selfplay-stats", { cache: "no-store" });
        if (!response.ok) throw new Error(response.status === 403 ? "Admin access required." : `The server answered ${response.status}.`);
        render(await response.json());
        $("error").hidden = true;
    } catch (error) {
        $("error").textContent = "Couldn't load self-play stats. " + (error?.message ?? "");
        $("error").hidden = false;
    } finally {
        loading = false;
    }
}

// Live while the tab is open and the page is visible.
function tick() {
    clearTimeout(timer);
    if (!tab.classList.contains("active") || document.hidden) return;
    Promise.all([load(), loadOptOuts()]).finally(() => { timer = setTimeout(tick, 15_000); });
}
document.querySelector('[data-tab="selfplay"]').addEventListener("click", () => setTimeout(tick));
document.addEventListener("visibilitychange", tick);
$("refresh").addEventListener("click", tick);
$("range").addEventListener("change", contributors);
