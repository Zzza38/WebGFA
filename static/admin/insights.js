// Admin analytics: dashboard, game stats, and player/game detail panels.
// All numbers come from /api/admin-insights-*; charts are plain SVG so they work offline and in the cloak.

import { bindPoint, showTip, hideTip } from "./chart-tip.js";
import { labelRows, mobileSort } from "./tables.js";
import { loadCovers } from "./covers.js";

// Every boundary and label uses the viewer's zone; the server cuts days at local midnight in it.
const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const zoneFormat = new Intl.DateTimeFormat(undefined, { timeZone: tz, timeZoneName: "short" });
const zoneName = (t = Date.now()) => zoneFormat.formatToParts(t).find(part => part.type === "timeZoneName")?.value ?? tz;
const state = { days: 30 };
const colors = { accounts: "#3d8bff", guests: "#3fb3a0" };
const svgNS = "http://www.w3.org/2000/svg";

// ---------- small helpers ----------

function h(tag, props = {}, ...kids) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(props ?? {})) {
        if (value === undefined || value === null || value === false) continue;
        if (key === "class") el.className = value;
        else if (key === "dataset") Object.assign(el.dataset, value);
        else if (key === "style") el.style.cssText = value;
        else if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
        else if (key in el && key !== "list") el[key] = value;
        else el.setAttribute(key, value === true ? "" : value);
    }
    for (const kid of kids.flat(Infinity)) if (kid !== null && kid !== undefined && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
    if (tag === "table" && el.tBodies[0]?.rows.length) labelRows(el.tBodies[0]);
    return el;
}

function s(tag, attrs = {}) {
    const el = document.createElementNS(svgNS, tag);
    for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
    return el;
}

const plain = name => String(name ?? "").replaceAll("**", "");
const score = v => v > 0 && v < 0.005 ? "<1" : String(Math.round(v * 100));
const count = (n, word) => fmt.n(n) + " " + (n === 1 ? word : word + "s");
const fmt = {
    n: v => v === null || v === undefined ? "—" : Number(v).toLocaleString(),
    dur(ms) {
        if (ms === null || ms === undefined) return "—";
        const sec = Math.round(Math.max(0, ms) / 1000);
        if (sec < 60) return sec + "s";
        const min = Math.round(sec / 60);
        if (min < 60) return min + "m";
        return Math.floor(min / 60) + "h " + (min % 60) + "m";
    },
    axisDur(ms, max) { return max >= 2 * 3600000 ? +(ms / 3600000).toFixed(1) + "h" : Math.round(ms / 60000) + "m"; },
    day: t => new Date(t).toLocaleDateString(undefined, { timeZone: tz, month: "short", day: "numeric" }),
    weekday: t => new Date(t).toLocaleDateString(undefined, { timeZone: tz, weekday: "short", month: "short", day: "numeric" }),
    fullDay: t => new Date(t).toLocaleDateString(undefined, { timeZone: tz, weekday: "short", year: "numeric", month: "short", day: "numeric" }),
    date: t => t ? new Date(t).toLocaleDateString(undefined, { timeZone: tz, year: "numeric", month: "short", day: "numeric" }) : "—",
    time: t => new Date(t).toLocaleTimeString(undefined, { timeZone: tz, hour: "numeric", minute: "2-digit", timeZoneName: "short" }),
    dateTime: t => t ? new Date(t).toLocaleString(undefined, { timeZone: tz, month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }) : "—",
    ago(t) {
        if (!t) return "—";
        const diff = Date.now() - t;
        if (diff < 60000) return "just now";
        if (diff < 3600000) return Math.floor(diff / 60000) + "m ago";
        if (diff < 86400000) return Math.floor(diff / 3600000) + "h ago";
        if (diff < 30 * 86400000) return Math.floor(diff / 86400000) + "d ago";
        return fmt.date(t);
    },
    pct: v => Math.round(v * 100) + "%",
};

async function api(route, params = {}) {
    const response = await fetch("/api/admin-insights-" + route + "?" + new URLSearchParams({ tz, ...params }));
    if (response.status === 404) return null;
    if (!response.ok) throw new Error("Request failed (" + response.status + ")");
    return response.json();
}

function cover(name, map) {
    const src = map?.get(name);
    if (!src) return h("span", { class: "in-cover in-cover-empty", "aria-hidden": "true" });
    const img = h("img", { class: "in-cover", alt: "", loading: "lazy", src });
    img.addEventListener("error", () => img.replaceWith(h("span", { class: "in-cover in-cover-empty", "aria-hidden": "true" })), { once: true });
    return img;
}

function playerButton(row) {
    const isGuest = row.kind === "guest" || String(row.player ?? row.key).startsWith("guest:");
    const key = row.player ?? row.key;
    return h("button", { type: "button", class: "in-link", dataset: { player: key, exact: "" }, title: isGuest ? "Guest " + key.slice(6, 18) : undefined },
        isGuest ? h("span", { class: "in-tag in-tag-guest" }, "Guest") : null,
        isGuest ? h("span", { class: "in-mono" }, key.slice(6, 12)) : (row.name ?? key.slice(8)),
        row.admin ? h("span", { class: "in-tag" }, "Admin") : null,
        row.test ? h("span", { class: "in-tag in-tag-muted", title: "Test account: hidden from analytics" }, "Test") : null,
        row.exists === false ? h("span", { class: "in-tag in-tag-muted" }, "Deleted") : null);
}

function gameButton(name) {
    return h("button", { type: "button", class: "in-link", dataset: { game: name } }, plain(name));
}

// ---------- charts ----------

const renderers = new WeakMap();
const resize = new ResizeObserver(entries => { for (const entry of entries) renderers.get(entry.target)?.(); });
function mount(el, render) {
    renderers.set(el, render);
    resize.observe(el);
    render();
}

function niceMax(value) {
    if (value <= 0) return 1;
    if (value <= 4) return Math.ceil(value) % 2 && value > 1 ? Math.ceil(value) + 1 : Math.ceil(value);
    const power = 10 ** Math.floor(Math.log10(value));
    for (const step of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (step * power >= value) return step * power;
    return 10 * power;
}

function niceDurMax(ms) {
    const hourMs = 3600000;
    if (ms <= 0) return hourMs;
    if (ms < 2 * hourMs) return Math.ceil(ms / (10 * 60000)) * 10 * 60000;
    return niceMax(ms / hourMs) * hourMs;
}

/**
 * Column chart over daily slots. series: [{key,label,color}], stacked when more than one.
 * kind "line" draws a single series as a line with a soft area and a crosshair.
 */
function timeChart(el, { slots, series, kind = "bar", duration = false, height = 190, label }) {
    el.classList.add("in-chart");
    el.setAttribute("role", "img");
    el.setAttribute("aria-label", label);
    mount(el, () => {
        const W = el.clientWidth;
        if (!W) return;
        const pad = { l: 40, r: 6, t: 10, b: 24 };
        const plotW = W - pad.l - pad.r;
        const plotH = height - pad.t - pad.b;
        const total = slot => series.reduce((sum, ser) => sum + (slot[ser.key] ?? 0), 0);
        const raw = Math.max(0, ...slots.map(slot => kind === "line" ? slot[series[0].key] ?? 0 : total(slot)));
        const max = duration ? niceDurMax(raw) : niceMax(raw);
        const y = v => pad.t + plotH - (v / max) * plotH;
        const bw = plotW / Math.max(1, slots.length);
        const svg = s("svg", { width: W, height, viewBox: `0 0 ${W} ${height}`, class: "in-svg" });
        const defs = s("defs");
        const hatchId = "hatch-" + Math.random().toString(36).slice(2, 8);
        const hatch = s("pattern", { id: hatchId, width: 6, height: 6, patternUnits: "userSpaceOnUse", patternTransform: "rotate(45)" });
        hatch.append(s("rect", { width: 6, height: 6, fill: "transparent" }), s("line", { x1: 0, y1: 0, x2: 0, y2: 6, class: "in-hatch" }));
        defs.append(hatch);
        svg.append(defs);
        // Counts never get a fractional middle tick (no "0.5 accounts").
        for (const step of duration || Number.isInteger(max / 2) ? [0, 0.5, 1] : [0, 1]) {
            const v = max * step;
            svg.append(s("line", { x1: pad.l, x2: W - pad.r, y1: y(v), y2: y(v), class: step ? "in-gridline" : "in-base" }));
            const text = s("text", { x: pad.l - 6, y: y(v) + 3.5, class: "in-axis", "text-anchor": "end" });
            text.textContent = duration ? fmt.axisDur(v, max) : v.toLocaleString();
            svg.append(text);
        }
        const firstAvailable = slots.findIndex(slot => slot.available);
        if (firstAvailable !== 0) {
            const end = firstAvailable === -1 ? slots.length : firstAvailable;
            svg.append(s("rect", { x: pad.l, y: pad.t, width: end * bw, height: plotH, fill: `url(#${hatchId})`, class: "in-unavailable" }));
            if (end * bw > 70) {
                const text = s("text", { x: pad.l + end * bw / 2, y: pad.t + plotH / 2, class: "in-axis in-axis-note", "text-anchor": "middle" });
                text.textContent = "Not tracked yet";
                svg.append(text);
            }
        }
        if (kind === "line") {
            const key = series[0].key;
            const points = slots.map((slot, i) => slot.available ? [pad.l + i * bw + bw / 2, y(slot[key] ?? 0)] : null).filter(Boolean);
            if (points.length) {
                const line = points.map((p, i) => (i ? "L" : "M") + p[0].toFixed(1) + " " + p[1].toFixed(1)).join("");
                svg.append(s("path", { d: line + `L${points.at(-1)[0]} ${y(0)}L${points[0][0]} ${y(0)}Z`, fill: series[0].color, opacity: 0.14 }));
                svg.append(s("path", { d: line, fill: "none", stroke: series[0].color, "stroke-width": 2, "stroke-linejoin": "round", "stroke-linecap": "round" }));
            }
        } else {
            const gap = bw > 8 ? 2 : bw > 4 ? 1 : 0;
            const barW = Math.max(1, Math.min(48, bw - gap));
            slots.forEach((slot, i) => {
                if (!slot.available) return;
                let base = 0;
                const x = pad.l + i * bw + (bw - barW) / 2;
                series.forEach((ser, index) => {
                    const v = slot[ser.key] ?? 0;
                    if (!v) return;
                    const top = y(base + v);
                    const bottom = y(base) - (base ? 1 : 0);
                    const hgt = Math.max(1, bottom - top);
                    const r = index === series.length - 1 || series.slice(index + 1).every(next => !slot[next.key]) ? Math.min(4, barW / 2, hgt) : 0;
                    svg.append(s("path", { d: roundedTop(x, top, barW, hgt, r), fill: ser.color, class: "in-bar" }));
                    base += v;
                });
            });
        }
        const marker = s("line", { y1: pad.t, y2: pad.t + plotH, class: "in-cross", visibility: "hidden" });
        const dot = s("circle", { r: 4, fill: series[0].color, class: "in-dot", visibility: "hidden" });
        svg.append(marker, dot);
        const valueOf = v => duration ? fmt.dur(v) : fmt.n(v);
        const sum = slot => kind === "line" ? slot[series[0].key] ?? 0 : total(slot);
        const change = i => {
            const before = slots[i - 1];
            if (!before?.available) return null;
            const diff = sum(slots[i]) - sum(before);
            if (!diff) return "Same as the day before";
            const amount = duration ? fmt.dur(Math.abs(diff)) : fmt.n(Math.abs(diff));
            const pct = sum(before) ? " (" + (diff > 0 ? "+" : "−") + fmt.pct(Math.abs(diff) / sum(before)) + ")" : "";
            return (diff > 0 ? "▲ " : "▼ ") + amount + pct + " vs the day before";
        };
        const ticks = Math.max(2, Math.min(6, Math.floor(plotW / 70)));
        const every = Math.ceil(slots.length / ticks);
        slots.forEach((slot, i) => {
            if (i % every === 0 || i === slots.length - 1 && (slots.length - 1) % every > every / 2) {
                const text = s("text", { x: pad.l + i * bw + bw / 2, y: height - 6, class: "in-axis", "text-anchor": "middle" });
                text.textContent = fmt.day(slot.start);
                svg.append(text);
            }
            const hit = s("rect", { x: pad.l + i * bw, y: pad.t, width: bw, height: plotH, fill: "transparent", class: "in-hit" });
            bindPoint(hit, event => {
                const cx = pad.l + i * bw + bw / 2;
                marker.setAttribute("x1", cx);
                marker.setAttribute("x2", cx);
                marker.setAttribute("visibility", "visible");
                if (kind === "line" && slot.available) {
                    dot.setAttribute("cx", cx);
                    dot.setAttribute("cy", y(slot[series[0].key] ?? 0));
                    dot.setAttribute("visibility", "visible");
                }
                const rows = slot.available
                    ? series.map(ser => ({ label: ser.label, value: valueOf(slot[ser.key] ?? 0), color: series.length > 1 ? ser.color : null }))
                    : [{ label: "Daily history wasn't recorded yet", value: "—" }];
                if (slot.available && series.length > 1) rows.push({ label: "total", value: valueOf(total(slot)) });
                showTip(event, fmt.fullDay(slot.start), rows, slot.available ? change(i) : null);
            }, () => {
                marker.setAttribute("visibility", "hidden");
                dot.setAttribute("visibility", "hidden");
            });
            svg.append(hit);
        });
        el.replaceChildren(svg);
    });
}

function roundedTop(x, y, w, hgt, r) {
    if (r <= 0.5) return `M${x} ${y + hgt}V${y}H${x + w}V${y + hgt}Z`;
    return `M${x} ${y + hgt}V${y + r}Q${x} ${y} ${x + r} ${y}H${x + w - r}Q${x + w} ${y} ${x + w} ${y + r}V${y + hgt}Z`;
}

function legend(items) {
    return h("div", { class: "in-legend" }, items.map(item => h("span", {}, h("i", { style: "background:" + item.color }), item.label)));
}

/** Horizontal bar list. rows: [{name, value, note?, attrs}] */
function barList(rows, { format = fmt.n, empty = "Nothing yet.", color } = {}) {
    if (!rows.length) return h("p", { class: "in-empty" }, empty);
    const max = Math.max(...rows.map(r => r.value), 1);
    return h("ol", { class: "in-bars" }, rows.map(row => h("li", {},
        h("div", { class: "in-bars-label" }, row.label ?? gameButton(row.name), h("span", { class: "in-bars-value" }, format(row.value))),
        h("div", { class: "in-bars-track" }, h("i", { style: `width:${Math.max(1.5, 100 * row.value / max)}%;${color ? "background:" + color : ""}` })),
        row.note ? h("div", { class: "in-bars-note" }, row.note) : null)));
}

const weekOrder = [1, 2, 3, 4, 5, 6, 0];
function heatmap(cells, label) {
    const max = Math.max(1, ...cells.flat());
    const names = [...Array(7)].map((_, d) => new Date(2023, 0, 1 + d).toLocaleDateString(undefined, { weekday: "short" }));
    const grid = h("div", { class: "in-heat", role: "img", "aria-label": label });
    grid.append(h("span"));
    for (let hr = 0; hr < 24; hr++) grid.append(h("span", { class: "in-heat-hour" }, hr % 6 === 0 ? new Date(2023, 0, 1, hr).toLocaleTimeString(undefined, { hour: "numeric" }) : ""));
    for (const d of weekOrder) {
        grid.append(h("span", { class: "in-heat-day" }, names[d]));
        for (let hr = 0; hr < 24; hr++) {
            const v = cells[d][hr];
            const cell = h("span", { class: "in-heat-cell", style: v ? `--v:${(0.15 + 0.85 * v / max).toFixed(3)}` : "" });
            bindPoint(cell, event => showTip(event, names[d] + " " + new Date(2023, 0, 1, hr).toLocaleTimeString(undefined, { hour: "numeric" }),
                [{ label: "played", value: fmt.dur(v) }]));
            grid.append(cell);
        }
    }
    return grid;
}

function sparkline(values, slots) {
    const W = 96, H = 26;
    const svg = s("svg", { width: W, height: H, viewBox: `0 0 ${W} ${H}`, class: "in-spark", "aria-hidden": "true" });
    const max = Math.max(1, ...values);
    const bw = W / values.length;
    values.forEach((v, i) => {
        const off = slots && !slots[i].available;
        const hgt = off ? 2 : v ? Math.max(1.5, (v / max) * (H - 2)) : 1;
        const bar = s("rect", { x: i * bw, y: H - hgt, width: Math.max(0.6, bw - (off ? 0.6 : bw > 2 ? 0.8 : 0.2)), height: hgt, class: off ? "in-spark-off" : v ? "in-spark-on" : "in-spark-zero" });
        svg.append(bar);
        if (!slots?.[i]) return;
        // Full-height strip so thin days are still easy to hover.
        const hit = s("rect", { x: i * bw, y: 0, width: bw, height: H, fill: "transparent", class: "in-spark-hit" });
        bindPoint(hit, event => {
            bar.classList.add("in-spark-hover");
            showTip(event, fmt.fullDay(slots[i].start), off
                ? [{ label: "Daily history wasn't recorded yet", value: "—" }]
                : [{ label: "played", value: fmt.dur(v) }]);
        }, () => bar.classList.remove("in-spark-hover"));
        svg.append(hit);
    });
    return svg;
}

function card(title, body, extra, wide) {
    return h("section", { class: "in-card" + (wide ? " in-wide" : "") }, h("div", { class: "in-card-head" }, h("h3", {}, title), extra), body);
}

function stat(label, value, delta, hint) {
    return h("div", { class: "in-stat" }, h("div", { class: "in-stat-label" }, label), h("strong", {}, value),
        delta ?? null, hint ? h("div", { class: "in-stat-hint" }, hint) : null);
}

function deltaTag(now, before) {
    if (before === null || before === undefined) return null;
    if (!before) return now ? h("span", { class: "in-delta up" }, "new") : null;
    const change = (now - before) / before;
    if (Math.abs(change) < 0.005) return h("span", { class: "in-delta" }, "no change");
    return h("span", { class: "in-delta " + (change > 0 ? "up" : "down") }, (change > 0 ? "▲ " : "▼ ") + Math.abs(Math.round(change * 100)) + "% vs prior");
}

// ---------- tables ----------

/**
 * Sortable, searchable, paginated table. source is either an array (client-side) or
 * async ({page, sort, dir, q}) => {rows, total} for server-side paging.
 */
function dataTable({ columns, source, pageSize = 25, sort, dir = "desc", searchText, placeholder = "Search…", empty = "No rows.", toolbar, rowAttrs }) {
    const st = { page: 0, sort, dir, q: "", rows: [], total: 0, request: 0 };
    const search = h("input", { type: "search", class: "in-search", placeholder, "aria-label": placeholder });
    const info = h("span", { class: "in-page-info" });
    const prev = h("button", { type: "button", class: "small-btn", "aria-label": "Previous page" }, "‹ Prev");
    const next = h("button", { type: "button", class: "small-btn", "aria-label": "Next page" }, "Next ›");
    const head = h("tr");
    const body = h("tbody");
    const table = h("table", { class: "in-table" }, h("thead", {}, head), body);
    for (const col of columns) {
        const th = h("th", { class: col.align === "right" ? "num" : "", scope: "col" });
        if (col.sort !== false) {
            th.append(h("button", { type: "button", class: "in-sort", onclick: () => {
                if (st.sort === col.key) st.dir = st.dir === "asc" ? "desc" : "asc";
                else { st.sort = col.key; st.dir = col.firstDir ?? (col.align === "right" ? "desc" : "asc"); }
                st.page = 0;
                refresh();
            } }, col.label, h("span", { class: "in-sort-mark", "aria-hidden": "true" })));
        } else th.textContent = col.label;
        head.append(th);
    }
    const wrap = h("div", { class: "in-table-block" },
        h("div", { class: "in-table-tools" }, search, toolbar ?? null),
        h("div", { class: "stats-table-container in-table-scroll" }, table),
        h("div", { class: "in-pager" }, info, h("div", {}, prev, next)));
    const syncSort = mobileSort(table);
    let timer;
    search.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(() => { st.q = search.value.trim().toLowerCase(); st.page = 0; refresh(); }, 160); });
    // One page at a time: holding Enter on a button must not run past the last page.
    async function turn(step) {
        if (st.loading) return;
        const from = st.page;
        st.page = Math.max(0, from + step);
        if (await refresh() === false) st.page = from;
    }
    prev.onclick = () => turn(-1);
    next.onclick = () => turn(1);

    async function refresh() {
        const request = ++st.request;
        let rows, total;
        if (typeof source === "function") {
            st.loading = true;
            wrap.classList.add("in-loading");
            try {
                ({ rows, total } = await source({ page: st.page, sort: st.sort, dir: st.dir, q: st.q }));
            } catch (error) {
                if (request !== st.request) return;
                body.replaceChildren(h("tr", {}, h("td", { colSpan: columns.length, class: "in-empty" }, "Couldn't load: " + error.message)));
                return false;
            } finally {
                if (request === st.request) {
                    st.loading = false;
                    wrap.classList.remove("in-loading");
                }
            }
            if (request !== st.request) return;
        } else {
            const col = columns.find(c => c.key === st.sort);
            let list = st.q ? source.filter(r => (searchText ? searchText(r, st.q) : "").toLowerCase().includes(st.q)) : source.slice();
            if (col) {
                const value = col.value ?? (r => r[col.key]);
                list.sort((a, b) => {
                    const x = value(a), y = value(b);
                    const order = typeof x === "string" || typeof y === "string" ? String(x ?? "").localeCompare(String(y ?? "")) : (x ?? -Infinity) - (y ?? -Infinity);
                    return st.dir === "asc" ? order : -order;
                });
            }
            total = list.length;
            rows = list.slice(st.page * pageSize, (st.page + 1) * pageSize);
        }
        for (const [i, th] of [...head.children].entries()) th.setAttribute("aria-sort", columns[i].key === st.sort ? (st.dir === "asc" ? "ascending" : "descending") : "none");
        body.replaceChildren(...(rows.length ? rows.map(row => h("tr", rowAttrs?.(row) ?? {}, columns.map(col => {
            const content = col.render ? col.render(row) : row[col.key];
            return h("td", { class: (col.align === "right" ? "num " : "") + (col.className ?? "") }, content ?? "—");
        }))) : [h("tr", {}, h("td", { colSpan: columns.length, class: "in-empty" }, st.q ? "No matches." : empty))]));
        labelRows(body);
        syncSort();
        const pages = Math.max(1, Math.ceil(total / pageSize));
        info.textContent = total ? `${(st.page * pageSize + 1).toLocaleString()}–${Math.min(total, (st.page + 1) * pageSize).toLocaleString()} of ${total.toLocaleString()}` : "";
        prev.disabled = st.page <= 0;
        next.disabled = st.page >= pages - 1;
    }
    refresh();
    return { el: wrap, refresh: () => { st.page = 0; return refresh(); }, setSource(next) { source = next; st.page = 0; refresh(); } };
}

// ---------- range control ----------

const ranges = new Set();
function rangeControl(onChange) {
    const group = h("div", { class: "in-range", role: "radiogroup", "aria-label": "Date range" });
    for (const days of [7, 30, 90]) {
        const button = h("button", { type: "button", role: "radio", dataset: { days }, onclick: () => {
            if (state.days === days) return;
            state.days = days;
            dashboardLoaded = gamesLoaded = false;
            for (const control of ranges) control.sync();
            onChange();
        } }, days + " days");
        group.append(button);
    }
    const control = { sync() {
        if (!group.isConnected && control.mounted) { ranges.delete(control); return; }
        for (const b of group.children) b.setAttribute("aria-checked", String(Number(b.dataset.days) === state.days));
    } };
    queueMicrotask(() => { control.mounted = true; });
    control.sync();
    ranges.add(control);
    return group;
}

function historyNote(since, sessionsSince) {
    const parts = [`Days run midnight to midnight in ${tz} (${zoneName()}).`, `Daily charts start ${fmt.date(since)}; earlier days show as "not tracked".`];
    if (sessionsSince) parts.push(`Per-visit history starts ${fmt.date(sessionsSince)}.`);
    parts.push("All-time totals include older play that has no dates.");
    return h("p", { class: "in-note" }, parts.join(" "));
}

// ---------- dashboard ----------

const dashboard = document.getElementById("dashboard-body");
let dashboardLoaded = false;
let dashboardRequest = 0;
async function loadDashboard() {
    const request = ++dashboardRequest;
    const days = state.days;
    dashboardLoaded = true;
    dashboard.classList.add("in-loading");
    let data;
    try {
        data = await api("overview", { days });
        if (request !== dashboardRequest) return;
    } catch (error) {
        if (request !== dashboardRequest) return;
        dashboard.classList.remove("in-loading");
        dashboard.replaceChildren(h("p", { class: "in-empty" }, "Couldn't load the dashboard. " + error.message));
        return;
    }
    dashboard.classList.remove("in-loading");
    const t = data.totals, p = data.previous;
    const playersChart = h("div"), playsChart = h("div"), timeChartEl = h("div"), signupChart = h("div");
    const guestShare = t.players ? t.guests / t.players : 0;
    const playersTable = dataTable({
        columns: [
            { key: "name", label: "Player", render: playerButton, firstDir: "asc" },
            { key: "plays", label: "Plays", align: "right", render: r => fmt.n(r.plays) },
            { key: "ms", label: "Playtime", align: "right", render: r => fmt.dur(r.ms) },
            { key: "games", label: "Games", align: "right", render: r => fmt.n(r.games) },
            { key: "opens", label: "Tool opens", align: "right", render: r => fmt.n(r.opens) },
            { key: "toolMs", label: "Tool time", align: "right", render: r => fmt.dur(r.toolMs) },
            { key: "last", label: "Last active", align: "right", render: r => fmt.ago(r.last) },
        ],
        sort: "ms",
        placeholder: "Search players or guest ids…",
        empty: "No players in this range.",
        toolbar: kindSelect(),
        source: ({ page, sort, dir, q }) => api("players", { days, page, sort, dir, q, kind: kindFilter.value })
            .then(r => ({ rows: r.rows, total: r.total })),
        pageSize: 25,
    });
    kindFilter.onchange = () => playersTable.refresh();
    dashboard.replaceChildren(
        h("div", { class: "in-stats" },
            stat("Active players", fmt.n(t.players), deltaTag(t.players, p?.players)),
            stat("Plays", fmt.n(t.plays), deltaTag(t.plays, p?.plays)),
            stat("Playtime", fmt.dur(t.ms), deltaTag(t.ms, p?.ms)),
            stat("New accounts", fmt.n(t.signups), deltaTag(t.signups, p?.signups), fmt.n(t.totalAccounts) + " accounts total"),
            h("div", { class: "in-stat" }, h("div", { class: "in-stat-label" }, "Guests vs accounts"),
                h("div", { class: "in-split", role: "img", "aria-label": `${t.accounts} accounts, ${t.guests} guests` },
                    h("i", { style: `flex:${t.accounts || 0.0001};background:${colors.accounts}` }), h("i", { style: `flex:${t.guests || 0.0001};background:${colors.guests}` })),
                h("div", { class: "in-split-legend" }, h("span", {}, h("i", { style: "background:" + colors.accounts }), fmt.n(t.accounts) + " accounts"),
                    h("span", {}, h("i", { style: "background:" + colors.guests }), fmt.n(t.guests) + " guests (" + fmt.pct(guestShare) + ")")))),
        h("div", { class: "in-grid" },
            card("Active players per day", h("div", {}, legend([{ label: "Accounts", color: colors.accounts }, { label: "Guests", color: colors.guests }]), playersChart)),
            card("Plays per day", playsChart),
            card("Playtime per day", timeChartEl),
            card("New accounts per day", signupChart),
            card("Top games by plays", barList(data.topByPlays.map(g => ({ name: g.name, value: g.plays, note: count(g.players, "player") })), { empty: "No plays in this range." })),
            card("Top games by playtime", barList(data.topByTime.map(g => ({ name: g.name, value: g.ms, note: count(g.plays, "play") })), { format: fmt.dur, empty: "No playtime in this range." })),
            card("When people play", h("div", {}, heatmap(data.heatmap, "Playtime by weekday and hour"), h("p", { class: "in-note" }, "Active playtime by weekday and hour, " + zoneName() + "."))),
            card("Top players", barList(data.topPlayers.map(r => ({ label: playerButton(r), value: r.ms, note: count(r.plays, "play") + " · " + count(r.games, "game") })), { format: fmt.dur, empty: "No players in this range." }))),
        h("h3", { class: "in-section" }, "Players"),
        playersTable.el,
        historyNote(data.since, data.sessionsSince));
    const slots = data.series;
    timeChart(playersChart, { slots, series: [{ key: "accounts", label: "accounts", color: colors.accounts }, { key: "guests", label: "guests", color: colors.guests }], label: "Active players per day" });
    timeChart(playsChart, { slots, series: [{ key: "plays", label: "plays", color: "var(--accent)" }], label: "Plays per day" });
    timeChart(timeChartEl, { slots, series: [{ key: "ms", label: "played", color: "var(--accent)" }], kind: "line", duration: true, label: "Playtime per day" });
    timeChart(signupChart, { slots: slots.map(x => ({ ...x, available: true })), series: [{ key: "signups", label: "new accounts", color: colors.accounts }], label: "New accounts per day" });
}

const kindFilter = h("select", { class: "in-select", "aria-label": "Player type" },
    h("option", { value: "" }, "Everyone"), h("option", { value: "account" }, "Accounts"), h("option", { value: "guest" }, "Guests"));
function kindSelect() { return kindFilter; }

function toolNote(since) {
    return h("p", { class: "in-note" }, "Active time counts while a WebGFA tool has focus, starting " +
        fmt.dateTime(since) + ". External links, Cloaker and Web SSH count opens only.");
}

function toolTable(rows, range) {
    return dataTable({
        columns: [
            { key: "name", label: "Tool", firstDir: "asc" },
            ...(range ? [
                { key: "users", label: "Users · " + range, align: "right", render: r => fmt.n(r.users) },
                { key: "windowOpens", label: "Opens · " + range, align: "right", render: r => fmt.n(r.windowOpens) },
            ] : []),
            { key: "ms", label: range ? "Active time · " + range : "Active time", align: "right", render: r => fmt.dur(r.ms) },
            { key: "opens", label: "Total opens", align: "right", render: r => fmt.n(r.opens) },
            { key: "last", label: "Last opened", align: "right", render: r => fmt.dateTime(r.last) },
        ],
        source: rows, sort: range ? "ms" : "last", searchText: row => row.name,
        placeholder: "Search tools…", empty: "No tools found.",
    }).el;
}

// ---------- game stats ----------

const gamesBody = document.getElementById("games-body");
let gamesLoaded = false;
let gamesRequest = 0;
async function loadGames() {
    const request = ++gamesRequest;
    const days = state.days;
    gamesLoaded = true;
    gamesBody.classList.add("in-loading");
    let data, map;
    try {
        [data, map] = await Promise.all([api("games", { days }), loadCovers()]);
        if (request !== gamesRequest) return;
    } catch (error) {
        if (request !== gamesRequest) return;
        gamesBody.classList.remove("in-loading");
        gamesBody.replaceChildren(h("p", { class: "in-empty" }, "Couldn't load game stats. " + error.message));
        return;
    }
    gamesBody.classList.remove("in-loading");
    const list = data.games;
    const active = list.filter(g => g.windowPlays || g.windowMs);
    const plays = active.reduce((a, g) => a + g.windowPlays, 0);
    const ms = active.reduce((a, g) => a + g.windowMs, 0);
    const withSessions = list.filter(g => g.sessions);
    const avg = withSessions.length ? withSessions.reduce((a, g) => a + g.avgMs * g.sessions, 0) / withSessions.reduce((a, g) => a + g.sessions, 0) : null;
    const range = days + "d";
    const table = dataTable({
        columns: [
            { key: "name", label: "Game", firstDir: "asc", className: "in-game-cell", value: g => plain(g.name).toLowerCase(),
                render: g => h("span", { class: "in-game" }, cover(g.name, map), gameButton(g.name), g.inCatalog ? null : h("span", { class: "in-tag in-tag-muted" }, "Not in catalog")) },
            { key: "trend", label: "Trend · " + range, sort: false, render: g => sparkline(g.trendMs, data.slots) },
            { key: "windowPlays", label: "Plays · " + range, align: "right", render: g => fmt.n(g.windowPlays) },
            { key: "windowMs", label: "Playtime · " + range, align: "right", render: g => fmt.dur(g.windowMs) },
            { key: "windowPlayers", label: "Players · " + range, align: "right", render: g => fmt.n(g.windowPlayers) },
            { key: "avgMs", label: "Avg session", align: "right", render: g => fmt.dur(g.avgMs) },
            { key: "allTime", label: "All-time plays", align: "right", render: g => fmt.n(g.allTime) },
            { key: "ms", label: "Total playtime", align: "right", render: g => fmt.dur(g.ms) },
            { key: "players", label: "Unique players", align: "right", render: g => fmt.n(g.players) },
            { key: "last", label: "Last played", align: "right", render: g => fmt.ago(g.last) },
        ],
        source: list,
        sort: "windowMs",
        searchText: g => plain(g.name),
        placeholder: "Search games…",
        empty: "No games match.",
        rowAttrs: g => ({ class: "in-row-link", dataset: { game: g.name } }),
    });
    const byAvg = withSessions.filter(g => g.sessions >= 3).sort((a, b) => b.avgMs - a.avgMs).slice(0, 10);
    gamesBody.replaceChildren(
        h("div", { class: "in-stats" },
            stat("Games played · " + range, fmt.n(active.length), null, fmt.n(list.length) + " games with any history"),
            stat("Plays · " + range, fmt.n(plays)),
            stat("Playtime · " + range, fmt.dur(ms)),
            stat("Average session", fmt.dur(avg), null, "time at the controls per visit")),
        h("div", { class: "in-grid in-grid-3" },
            card("Most played · " + range, barList([...active].sort((a, b) => b.windowPlays - a.windowPlays).slice(0, 10)
                .map(g => ({ name: g.name, value: g.windowPlays, note: count(g.windowPlayers, "player") })), { empty: "No plays in this range." })),
            card("Most playtime · " + range, barList([...active].sort((a, b) => b.windowMs - a.windowMs).slice(0, 10)
                .map(g => ({ name: g.name, value: g.windowMs, note: fmt.dur(g.windowMs / Math.max(1, g.windowPlayers)) + " per player" })), { format: fmt.dur, empty: "No playtime in this range." })),
            card("Longest sessions", barList(byAvg.map(g => ({ name: g.name, value: g.avgMs, note: count(g.sessions, "session") })),
                { format: fmt.dur, empty: "Needs at least 3 sessions per game." }))),
        h("h3", { class: "in-section" }, "All games"),
        table.el,
        h("h3", { class: "in-section" }, "Tools"),
        toolTable(data.tools, range),
        toolNote(data.toolHoursSince),
        historyNote(data.since, data.sessionsSince));
}

// ---------- detail sheet ----------

const sheet = document.getElementById("insight-sheet");
const sheetBody = document.getElementById("sheet-body");
const sheetPanel = sheet.querySelector(".sheet-panel");
let sheetRequest = 0;
let lastFocus;

function openSheet() {
    if (sheet.hidden) lastFocus = document.activeElement;
    sheet.hidden = false;
    document.documentElement.classList.add("in-sheet-open");
}
function closeSheet() {
    sheet.hidden = true;
    hideTip();
    document.documentElement.classList.remove("in-sheet-open");
    if (lastFocus?.isConnected) lastFocus.focus({ preventScroll: true });
    refreshVisible();
}
function clearRoute() {
    if (location.hash) history.pushState(null, "", location.pathname + location.search);
    route();
}

function route() {
    const params = new URLSearchParams(location.hash.slice(1));
    if (params.has("player")) showPlayer(params.get("player"));
    else if (params.has("game")) showGame(params.get("game"));
    else closeSheet();
}

function sheetLoading(title) {
    openSheet();
    sheetPanel.scrollTop = 0;
    sheetBody.replaceChildren(h("div", { class: "in-sheet-head" }, h("h2", { id: "sheet-title", tabIndex: -1 }, title)), h("p", { class: "in-empty" }, "Loading…"));
    sheetBody.querySelector("h2").focus({ preventScroll: true });
}

async function showPlayer(key) {
    const request = ++sheetRequest;
    const guest = key.startsWith("guest:");
    sheetLoading(guest ? "Guest " + key.slice(6, 12) : key.replace(/^account:/, ""));
    let data, map;
    try {
        [data, map] = await Promise.all([api("player", { key }), loadCovers()]);
    } catch (error) {
        if (request === sheetRequest) sheetBody.lastChild.textContent = "Couldn't load this player. " + error.message;
        return;
    }
    if (request !== sheetRequest) return;
    if (!data) {
        sheetBody.lastChild.textContent = "No record of this player.";
        return;
    }
    renderPlayer(data, map);
}

function badge(text, kind = "") { return h("span", { class: "in-tag " + kind }, text); }

function renderPlayer(d, map) {
    const t = d.totals;
    const a = d.account;
    const tags = [];
    if (d.kind === "guest") tags.push(badge("Guest", "in-tag-guest"));
    else tags.push(badge("Account"));
    if (a?.admin) tags.push(badge("Admin"));
    if (a?.test) tags.push(badge("Test account: hidden from analytics", "in-tag-muted"));
    if (a?.pending) tags.push(badge("Email not verified", "in-tag-muted"));
    if (d.deleted) tags.push(badge("Deleted account", "in-tag-muted"));
    const info = [];
    if (d.kind === "guest") info.push(["Guest id", h("span", { class: "in-mono" }, d.key.slice(6, 18) + "…")], ["About guests", "Anonymous visitor tracked by a browser cookie. If they sign up, this history moves to their account."]);
    if (a) info.push(["Email", h("span", { "data-exact": true }, a.email || "—")], ["Joined", fmt.date(a.created)], ["Signed in now", a.signedIn ? "Yes" : "No"], ["Coins", fmt.n(a.coins)]);
    info.push(["First seen", fmt.dateTime(t.firstSeen)], ["Last seen", fmt.dateTime(t.lastSeen)]);

    const dailyEl = h("div");
    const top = d.games.slice(0, 8);
    const sessions = sessionTable(d.key);
    const favTable = dataTable({
        columns: [
            { key: "name", label: "Game", firstDir: "asc", value: g => plain(g.name).toLowerCase(), className: "in-game-cell",
                render: g => h("span", { class: "in-game" }, cover(g.name, map), gameButton(g.name)) },
            { key: "plays", label: "Plays", align: "right", render: g => fmt.n(g.plays) },
            { key: "ms", label: "Playtime", align: "right", render: g => fmt.dur(g.ms) },
            { key: "sessions", label: "Sessions", align: "right", render: g => fmt.n(g.sessions) },
            { key: "last", label: "Last played", align: "right", render: g => fmt.ago(g.last) },
        ],
        source: d.games, sort: "ms", pageSize: 10, searchText: g => plain(g.name), placeholder: "Search their games…", empty: "No games played yet.",
        rowAttrs: g => ({ class: "in-row-link", dataset: { game: g.name } }),
    });
    sheetBody.replaceChildren(
        h("div", { class: "in-sheet-head" },
            h("h2", { id: "sheet-title", tabIndex: -1, "data-exact": true }, d.kind === "guest" ? "Guest " + d.short : d.name),
            h("div", { class: "in-tags" }, tags)),
        h("dl", { class: "in-info" }, info.map(([k, v]) => h("div", {}, h("dt", {}, k), h("dd", {}, v)))),
        h("div", { class: "in-stats" },
            stat("Plays", fmt.n(t.plays)),
            stat("Playtime", fmt.dur(t.ms)),
            stat("Games tried", fmt.n(t.games)),
            stat("Sessions", fmt.n(t.sessions), null, count(t.views - t.sessions, "visit") + " with no play")),
        h("div", { class: "in-grid" },
            card("Playtime per day · last 90 days", dailyEl, null, true),
            card("Playtime by game", barList(top.map(g => ({ name: g.name, value: g.ms, note: count(g.plays, "play") })), { format: fmt.dur, empty: "No playtime yet." })),
            card("When they play", h("div", {}, heatmap(d.heatmap, "Their playtime by weekday and hour"), h("p", { class: "in-note" }, "Weekday and hour, " + zoneName() + ".")))),
        tasteSection(d),
        h("h3", { class: "in-section" }, "Favorite games"),
        favTable.el,
        h("h3", { class: "in-section" }, "Tools opened"),
        toolTable(d.tools),
        toolNote(d.toolHoursSince),
        h("h3", { class: "in-section" }, "What they played, and when"),
        sessions,
        historyNote(d.since, d.sessionsSince));
    timeChart(dailyEl, { slots: d.series, series: [{ key: "ms", label: "played", color: "var(--accent)" }], duration: true, height: 170, label: "Daily playtime, last 90 days" });
    sheetBody.querySelector("h2").focus({ preventScroll: true });
}

const laneNames = {
    linked: "“Because you played…” picks",
    popular: "Popular picks",
    wildcard: "“Try something different”",
    return: "Games they played before",
    favorite: "Their own favorites",
};
const groupNames = { discovery: "Discoveries row", favorite: "Favorites row", grid: "Main grid" };

function tasteSection(d) {
    const taste = d.taste;
    const maxWeight = Math.max(...taste.enjoyed.map(e => e.weight), 1e-9);
    const laneTotal = taste.lanes.reduce((a, l) => a + l.weight, 0);
    const clicked = new Map();
    for (const c of taste.clicks) if (!clicked.has(c.name)) clicked.set(c.name, c);
    const shown = taste.impressions.map(i => ({ ...i, clicked: clicked.get(i.name) }));
    for (const [name, c] of clicked) if (!shown.some(i => i.name === name)) shown.push({ name, shown: null, last: c.at, clicked: c, playedAfter: false });
    shown.sort((a, b) => b.last - a.last);
    const feedbackRows = taste.feedback.map(f => h("li", {},
        h("div", {}, f.action === "similar" ? "Fewer games like " : "Fewer picks from ", gameButton(f.subject)),
        h("div", { class: "in-bars-note" }, fmt.date(f.at) + " · " + (f.returns
            ? `came back and played it ${f.returns}× since, so it now applies at ${fmt.pct(f.strength)}`
            : "fully in effect"))));
    return h("section", { class: "in-taste" },
        h("h3", { class: "in-section" }, "Taste profile"),
        h("p", { class: "in-note in-taste-intro" },
            "WebGFA doesn't tag games by genre. The “For you” feed learns from behavior: which games someone plays for a normal-length session, ",
            "which ones they leave fast, “fewer like this” taps, and which kinds of picks they click. This is what it currently sees for this player."),
        h("div", { class: "in-grid" },
            card("Games they enjoy", barList(taste.enjoyed.slice(0, 10).map(e => ({
                name: e.name, value: e.weight / maxWeight,
                note: `${e.sessions} good session${e.sessions === 1 ? "" : "s"} · ${fmt.dur(e.activeMs / e.sessions)} avg` + (e.typicalMs ? ` (typical ${fmt.dur(e.typicalMs)})` : "") + " · last " + fmt.ago(e.lastAt),
            })), { format: score, empty: "No sessions long enough to count yet." }),
                h("span", { class: "in-hint" }, "pull on the feed, 0–100")),
            card("Recommendations built from", h("div", {},
                barList(taste.anchors.filter(a => a.weight >= 0.005).sort((a, b) => b.weight - a.weight).map(a => ({ name: a.name, value: a.weight / Math.max(...taste.anchors.map(x => x.weight)),
                    note: a.hasLinks ? "drives “Because you played” picks" : "no similar games known yet" })),
                { format: score, empty: "Not enough recent play to anchor recommendations." }),
                taste.related.length ? h("div", { class: "in-related" }, h("div", { class: "in-stat-label" }, "Games the model thinks fit"),
                    h("div", { class: "in-chips" }, taste.related.map(r => h("button", { type: "button", class: "in-chip", dataset: { game: r.name }, title: "Similar to " + plain(r.source) }, plain(r.name))))) : null)),
            card("Asked for fewer", feedbackRows.length ? h("ul", { class: "in-list" }, feedbackRows) : h("p", { class: "in-empty" }, "No “fewer like this” feedback.")),
            card("Left quickly", taste.bailed.length ? h("ul", { class: "in-list" }, taste.bailed.map(b => h("li", {}, gameButton(b.name), h("div", { class: "in-bars-note" }, "switched away within seconds · " + fmt.ago(b.at)))))
                : h("p", { class: "in-empty" }, "No quick exits."), h("span", { class: "in-hint" }, "these get pushed down")),
            card("Picks they click", h("div", {},
                laneTotal ? barList(taste.lanes.filter(l => l.weight > 0.01).sort((a, b) => b.weight - a.weight).map(l => ({ label: h("span", {}, laneNames[l.lane] ?? l.lane), value: l.weight / laneTotal })),
                    { format: fmt.pct }) : h("p", { class: "in-empty" }, "Hasn't clicked a recommendation yet.")),
                h("span", { class: "in-hint" }, "recent clicks weigh more")),
            card("Their feed right now", taste.feed.length ? h("ul", { class: "in-list" }, taste.feed.map(f => h("li", {}, gameButton(f.name), h("div", { class: "in-bars-note" }, f.reason))))
                : h("p", { class: "in-empty" }, "No discoveries to show."))),
        h("h4", { class: "in-subsection" }, "Recent recommendations shown"),
        shown.length ? h("div", { class: "stats-table-container in-table-scroll" }, h("table", { class: "in-table" },
            h("thead", {}, h("tr", {}, h("th", {}, "Game"), h("th", { class: "num" }, "Times shown"), h("th", { class: "num" }, "Last shown"), h("th", {}, "Result"))),
            h("tbody", {}, shown.slice(0, 25).map(r => h("tr", {},
                h("td", {}, gameButton(r.name)),
                h("td", { class: "num" }, r.shown === null ? "—" : fmt.n(r.shown)),
                h("td", { class: "num" }, fmt.ago(r.last)),
                h("td", {}, r.clicked ? h("span", { class: "in-tag in-tag-ok" }, "Clicked · " + (groupNames[r.clicked.group] ?? r.clicked.group))
                    : r.playedAfter ? h("span", { class: "in-tag" }, "Played later") : h("span", { class: "in-muted" }, "Not clicked"))))))) : h("p", { class: "in-empty" }, "No recommendations recorded in the last 30 days."),
        h("p", { class: "in-note" }, "Shown recommendations are kept for 30 days. " + (taste.clickSince
            ? "Clicks are logged since " + fmt.date(taste.clickSince) + "; older clicks only survive as the lane shares above."
            : "Individual clicks start being logged with this update; older clicks only survive as the lane shares above.")));
}

function sessionTable(key) {
    const all = h("input", { type: "checkbox" });
    const toggle = h("label", { class: "in-check" }, all, "Include visits with no play");
    const table = dataTable({
        columns: [
            { key: "started", label: "When", sort: false, render: r => h("span", { class: "in-when" }, h("strong", {}, fmt.weekday(r.started)), " ", fmt.time(r.started)) },
            { key: "name", label: "Game", sort: false, render: r => gameButton(r.name) },
            { key: "ms", label: "Played", sort: false, align: "right", render: r => r.input === null ? h("span", { class: "in-muted" }, "didn't start") : fmt.dur(r.ms) },
            { key: "open", label: "Page open", sort: false, align: "right", render: r => fmt.dur(r.lastAt - r.started) },
            { key: "next", label: "Then", sort: false, render: r => r.switchedTo ? h("span", {}, "→ ", gameButton(r.switchedTo)) : h("span", { class: "in-muted" }, "—") },
        ],
        source: ({ page }) => api("sessions", { key, page, all: all.checked ? "1" : "0" }).then(r => r ?? { rows: [], total: 0 }),
        pageSize: 30,
        empty: "No dated visits recorded.",
        toolbar: toggle,
        placeholder: "",
    });
    table.el.querySelector(".in-search").remove();
    all.onchange = () => table.refresh();
    return table.el;
}

async function showGame(name) {
    const request = ++sheetRequest;
    sheetLoading(plain(name));
    let data, map;
    try {
        [data, map] = await Promise.all([api("game", { name, days: state.days }), loadCovers()]);
    } catch (error) {
        if (request === sheetRequest) sheetBody.lastChild.textContent = "Couldn't load this game. " + error.message;
        return;
    }
    if (request !== sheetRequest) return;
    if (!data) {
        sheetBody.lastChild.textContent = "No record of this game.";
        return;
    }
    renderGame(data, map);
}

function renderGame(d, map) {
    const t = d.totals;
    const playsEl = h("div"), timeEl = h("div");
    const range = state.days + " days";
    const playersTable = dataTable({
        columns: [
            { key: "name", label: "Player", firstDir: "asc", render: playerButton, value: r => r.name.toLowerCase() },
            { key: "plays", label: "Plays", align: "right", render: r => fmt.n(r.plays) },
            { key: "ms", label: "Playtime", align: "right", render: r => fmt.dur(r.ms) },
            { key: "last", label: "Last played", align: "right", render: r => fmt.ago(r.last) },
        ],
        source: d.topPlayers, sort: "ms", pageSize: 10,
        // The word "guest" only counts when the search starts with it, like in the dashboard's player search.
        searchText: (r, q) => (r.kind !== "guest" || q.startsWith("guest") ? r.name + " " : "") + r.player.replace(/^(?:account|guest):/, ""),
        placeholder: t.players > d.topPlayers.length ? `Search the top ${d.topPlayers.length}…` : "Search players…", empty: "Nobody has played this yet.",
    });
    const rangeEl = rangeControl(() => showGame(d.name));
    sheetBody.replaceChildren(
        h("div", { class: "in-sheet-head in-sheet-game" },
            cover(d.name, map),
            h("div", {}, h("h2", { id: "sheet-title", tabIndex: -1 }, plain(d.name)),
                h("div", { class: "in-tags" }, d.inCatalog ? null : badge("Not in catalog", "in-tag-muted"),
                    d.url ? h("a", { class: "in-open", href: d.url, target: "_blank", rel: "noopener" }, "Open game ↗") : null))),
        h("div", { class: "in-stats" },
            stat("All-time plays", fmt.n(t.allTime), null, fmt.n(t.monthly) + " this month · " + fmt.n(t.weekly) + " this week"),
            stat("Unique players", fmt.n(t.players)),
            stat("Total playtime", fmt.dur(t.ms)),
            stat("Average session", fmt.dur(d.sessions.avgMs), null, d.sessions.count ? "median " + fmt.dur(d.sessions.medianMs) + " · " + fmt.n(d.sessions.count) + " sessions" : "no dated sessions"),
            stat("Last played", fmt.ago(t.last))),
        h("div", { class: "in-filters" }, rangeEl),
        h("div", { class: "in-grid" },
            card("Plays per day · " + range, playsEl),
            card("Playtime per day · " + range, timeEl),
            card("When it gets played", h("div", {}, heatmap(d.heatmap, "Playtime by weekday and hour"), h("p", { class: "in-note" }, "All tracked history, " + zoneName() + "."))),
            card("Its players also play", barList(d.alsoPlayed.map(g => ({ name: g.name, value: g.shared, note: fmt.dur(g.ms) + " total" })),
                { format: v => v + (v === 1 ? " player" : " players"), empty: "No overlap yet." }))),
        h("h3", { class: "in-section" }, "Top players"),
        playersTable.el,
        h("h3", { class: "in-section" }, "Recent sessions"),
        d.recent.length ? h("div", { class: "stats-table-container in-table-scroll" }, h("table", { class: "in-table" },
            h("thead", {}, h("tr", {}, h("th", {}, "When"), h("th", {}, "Player"), h("th", { class: "num" }, "Played"))),
            h("tbody", {}, d.recent.map(r => h("tr", {},
                h("td", {}, h("span", { class: "in-when" }, h("strong", {}, fmt.weekday(r.started)), " ", fmt.time(r.started))),
                h("td", {}, playerButton(r)),
                h("td", { class: "num" }, fmt.dur(r.ms)))))))
            : h("p", { class: "in-empty" }, "No dated sessions yet."),
        historyNote(d.since, d.sessionsSince));
    timeChart(playsEl, { slots: d.series, series: [{ key: "plays", label: "plays", color: "var(--accent)" }], height: 170, label: "Plays per day" });
    timeChart(timeEl, { slots: d.series, series: [{ key: "ms", label: "played", color: "var(--accent)" }], kind: "line", duration: true, height: 170, label: "Playtime per day" });
    sheetBody.querySelector("h2").focus({ preventScroll: true });
}

// ---------- wiring ----------

document.addEventListener("click", event => {
    if (event.pointerType === "touch" && event.target.closest(".in-spark")) return;
    const target = event.target.closest("[data-player],[data-game]");
    if (!target || event.target.closest("a[href]") || event.defaultPrevented) return;
    if (target.tagName === "TR" && event.target.closest("button:not([data-player]):not([data-game]),input,select,a")) return;
    event.preventDefault();
    const params = target.dataset.player ? { player: target.dataset.player } : { game: target.dataset.game };
    const hash = "#" + new URLSearchParams(params);
    if (location.hash === hash) route();
    else location.hash = hash;
});
addEventListener("hashchange", route);
sheet.querySelector(".sheet-close").addEventListener("click", clearRoute);
sheet.querySelector(".sheet-backdrop").addEventListener("click", clearRoute);
document.addEventListener("keydown", event => {
    if (event.key === "Escape" && !sheet.hidden && !document.querySelector(".modal.active")) clearRoute();
});

document.getElementById("dashboard-range").append(rangeControl(refreshVisible));
document.getElementById("games-range").append(rangeControl(refreshVisible));
document.getElementById("dashboard-refresh").addEventListener("click", loadDashboard);
document.getElementById("games-refresh").addEventListener("click", loadGames);

function refreshVisible() {
    if (document.getElementById("dashboard-tab").classList.contains("active") && !dashboardLoaded) loadDashboard();
    if (document.getElementById("stats-tab").classList.contains("active") && !gamesLoaded) loadGames();
}
for (const button of document.querySelectorAll(".tab-btn")) button.addEventListener("click", () => setTimeout(refreshVisible));
refreshVisible();
route();
