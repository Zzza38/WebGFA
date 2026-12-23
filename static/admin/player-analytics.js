import { bindPoint, showTip, hideTip } from "./chart-tip.js";
import { labelRows } from "./tables.js";

const el = id => document.getElementById("analytics-" + id);
const unit = el("unit");
const bars = el("bars");
const rows = el("rows");
const history = [null];
let batch = 0;
let report;
let selected;
const covers = new Map();
// Intervals, labels and day/week edges all follow this browser's time zone.
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const zoneLabel = new Intl.DateTimeFormat(undefined, {timeZoneName: "short"}).formatToParts(new Date()).find(part => part.type === "timeZoneName")?.value ?? zone;

function title(time) {
    const options = {month: "short", day: "numeric"};
    if (unit.querySelector("input:checked").value === "hour") Object.assign(options, {hour: "2-digit", minute: "2-digit", hourCycle: "h23"});
    return (unit.querySelector("input:checked").value === "week" ? "Week of " : "") + new Date(time).toLocaleString(undefined, options);
}

// Exact span of one bar, e.g. "Sun, Dec 20, 2026 · 14:00–15:00" or "Mon, Dec 14 – Sun, Dec 20, 2026".
function span(bucket) {
    const kind = unit.querySelector("input:checked").value;
    const day = {weekday: "short", year: "numeric", month: "short", day: "numeric"};
    const clock = {hour: "2-digit", minute: "2-digit", hourCycle: "h23"};
    if (kind === "hour") return new Date(bucket.start).toLocaleDateString(undefined, day) + " · "
        + new Date(bucket.start).toLocaleTimeString(undefined, clock) + "–" + new Date(bucket.end).toLocaleTimeString(undefined, clock) + " " + zoneLabel;
    if (kind === "day") return new Date(bucket.start).toLocaleDateString(undefined, day);
    return new Date(bucket.start).toLocaleDateString(undefined, {weekday: "short", month: "short", day: "numeric"}) + " – "
        + new Date(bucket.end - 1).toLocaleDateString(undefined, day);
}

function bucketTip(event, bucket) {
    const plays = bucket.games.reduce((sum, game) => sum + (game.plays ?? 0), 0);
    const ms = bucket.games.reduce((sum, game) => sum + (game.playtimeMs ?? 0), 0);
    const rows = [
        {value: bucket.players.toLocaleString(), label: bucket.players === 1 ? "unique player" : "unique players"},
        {value: plays.toLocaleString(), label: plays === 1 ? "play" : "plays"},
        {value: duration(ms), label: "played"},
        {value: bucket.games.length.toLocaleString(), label: bucket.games.length === 1 ? "game" : "games"},
    ];
    if (bucket.tools.length) rows.push({value: bucket.tools.length.toLocaleString(), label: bucket.tools.length === 1 ? "tool opened" : "tools opened"});
    const top = bucket.games[0];
    showTip(event, span(bucket), rows, top ? "Top game: " + top.name.replaceAll("**", "") + " (" + top.players + ")" : null);
}

function duration(ms) {
    const seconds = Math.floor(ms / 1000);
    if (seconds < 60) return seconds + "s";
    const minutes = Math.floor(seconds / 60);
    return minutes >= 60 ? Math.floor(minutes / 60) + "h " + minutes % 60 + "m" : minutes + "m";
}

function select(bucket) {
    selected = bucket;
    for (const button of bars.children) button.setAttribute("aria-pressed", String(Number(button.dataset.time) === bucket.start));
    el("games").textContent = title(bucket.start) + " " + zoneLabel;
    el("total").textContent = bucket.players.toLocaleString();
    el("table").hidden = !bucket.games.length;
    el("empty").hidden = Boolean(bucket.games.length);
    rows.replaceChildren();
    el("tools").hidden = !bucket.tools.length;
    el("tools-empty").hidden = Boolean(bucket.tools.length);
    el("tools-empty").textContent = bucket.end <= report.toolHoursSince
        ? "Tool tracking had not started yet." : "No tool activity during this interval.";
    const toolRows = el("tool-rows");
    toolRows.replaceChildren();
    for (const tool of bucket.tools) {
        const row = toolRows.insertRow();
        for (const value of [tool.name, tool.users, tool.opens, duration(tool.ms)]) row.insertCell().textContent = value;
    }
    for (const game of bucket.games) {
        const row = rows.insertRow();
        const cell = row.insertCell();
        // Opens the game panel from insights.js.
        const name = document.createElement("button");
        name.type = "button";
        name.className = "in-link";
        name.dataset.game = game.name;
        name.textContent = game.name.replaceAll("**", "");
        if (covers.has(game.name)) {
            const image = document.createElement("img");
            image.alt = "";
            image.loading = "lazy";
            image.src = covers.get(game.name);
            image.addEventListener("error", () => image.remove(), {once:true});
            cell.append(image);
        }
        cell.append(name);
        for (const value of [game.players, game.plays, duration(game.playtimeMs)]) row.insertCell().textContent = value;
    }
    labelRows(rows);
    labelRows(toolRows);
}

async function load() {
    const request = ++batch;
    const previous = selected?.start;
    report = selected = undefined;
    hideTip();
    bars.replaceChildren();
    el("axis").hidden = true;
    rows.replaceChildren();
    el("games").textContent = "";
    el("total").textContent = "—";
    el("table").hidden = el("empty").hidden = el("tools").hidden = el("tools-empty").hidden = true;
    el("period").textContent = "Loading player counts…";
    el("prev").disabled = el("next").disabled = true;
    try {
        const params = new URLSearchParams({unit:unit.querySelector("input:checked").value, tz:zone});
        if (history.at(-1) !== null) params.set("before", history.at(-1));
        const response = await fetch("/api/admin-player-analytics?" + params);
        if (!response.ok) throw new Error();
        const data = await response.json();
        if (request !== batch) return;
        report = data;
        const peak = Math.max(1,...data.buckets.map(b => b.players));
        bars.classList.toggle("quiet", data.buckets.every(b => !b.players));
        el("axis").hidden = bars.classList.contains("quiet") || !data.buckets.length;
        el("axis").firstElementChild.textContent = peak;
        for (const [index, bucket] of data.buckets.entries()) {
            const b = document.createElement("button");
            b.type = "button";
            b.dataset.time = bucket.start;
            b.setAttribute("aria-label", title(bucket.start) + " " + zoneLabel + " · " + bucket.players + " unique players");
            bindPoint(b, event => bucketTip(event, bucket));
            b.addEventListener("focus", event => bucketTip(event, bucket));
            b.addEventListener("blur", hideTip);
            const bar = document.createElement("i");
            bar.style.setProperty("--height", Math.max(2, 100 * bucket.players / peak) + "%");
            const track = document.createElement("span");
            track.className = "analytics-track";
            track.append(bar);
            const tick = document.createElement("span");
            tick.className = "analytics-tick";
            const shortDate = unit.querySelector("input:checked").value === "hour"
                ? {hour: "2-digit", minute: "2-digit", hourCycle: "h23"} : {month: "short",day: "numeric"};
            if (index === 0 || index === data.buckets.length - 1 || index % Math.ceil(data.buckets.length / 5) === 0)
                tick.textContent = new Date(bucket.start).toLocaleString(undefined,shortDate);
            b.append(track,tick);
            b.addEventListener("click", () => select(bucket));
            bars.append(b);
        }
        const latest = data.buckets.at(-1);
        el("period").textContent = latest ? (data.buckets.length === 1 ? title(latest.start) : title(data.buckets[0].start) + " – " + title(latest.start)) + " " + zoneLabel : "No intervals recorded.";
        el("since").textContent = "Interval tracking began " + new Date(data.since).toLocaleString() + " " + zoneLabel + ". Plays count once per player and game per hour. Tool opens count once per user and tool per minute.";
        el("prev").disabled = !data.hasEarlier;
        if (latest) {
            select(data.buckets.find(b => b.start === previous) ?? latest);
            const active = bars.querySelector('[aria-pressed="true"]');
            bars.scrollLeft = active.getBoundingClientRect().left - bars.getBoundingClientRect().left
                + bars.scrollLeft - (bars.clientWidth - active.offsetWidth) / 2;
        }
    } catch {
        if (request === batch) el("period").textContent = "Couldn't load player counts. Use Refresh to try again.";
    } finally {
        if (request === batch) el("next").disabled = history.length < 2;
    }
}

let artwork;
async function loadCovers() {
    const paths = ["catalog-imports","game-artwork-sources","game-artwork","game-artwork-cdn"];
    const results = await Promise.allSettled(paths.map(async path => {
        const response = await fetch("/assets/json/" + path + ".json");
        if (!response.ok) throw new Error();
        return response.json();
    }));
    for (const result of results) if (result.status === "fulfilled") {
        for (const [name,record] of Object.entries(result.value)) {
            const src = typeof record === "string" ? record : record?.image;
            if (typeof src === "string" && /^(https?:\/\/|\/)/i.test(src)) covers.set(name,src);
        }
    }
    if (selected) select(selected);
}

document.querySelector('[data-tab="analytics"]').addEventListener("click", () => {
    artwork ??= loadCovers();
    load();
});
unit.addEventListener("change", () => { history.splice(1); load(); });
el("refresh").onclick = load;
el("prev").onclick = () => { if (report?.hasEarlier) { history.push(report.buckets[0].start); load(); } };
el("next").onclick = () => { if (history.length > 1) { history.pop(); load(); } };
