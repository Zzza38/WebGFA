// Shared by the leaderboard pages: number formatting and small hand-drawn SVG charts (no libraries, so
// school filters and the S3 launcher have nothing external to load). Exposes window.LB.
(() => {
    const SVG = "http://www.w3.org/2000/svg";
    // Categorical series colors, validated as a set on the dark surface (adjacent CVD ΔE ≥ 10).
    const SERIES = ["#338ced", "#e76624", "#00a888", "#d28e05", "#e24d8b"];

    const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));

    // ---------- Numbers ----------

    const BIG_NAMES = ["", "thousand", "million", "billion", "trillion", "quadrillion", "quintillion", "sextillion", "septillion",
        "octillion", "nonillion", "decillion", "undecillion", "duodecillion", "tredecillion", "quattuordecillion", "quindecillion",
        "sexdecillion", "septendecillion", "octodecillion", "novemdecillion", "vigintillion"];
    const SHORT_NAMES = ["", "K", "M", "B", "T", "Qa", "Qi", "Sx", "Sp", "Oc", "No", "Dc"];

    /** A number stored as log10 (format "big"), e.g. 15.08 -> "1.2 quadrillion", 1234.6 -> "4.0e1234". */
    function big(log, short = false) {
        if (!Number.isFinite(log)) return "0";
        if (log < 3) return Math.round(10 ** log).toLocaleString("en-US");
        let group = Math.floor(log / 3);
        // Rounding can reach the next name: 999,600 is "1 million", not "1000 thousand".
        if (Math.round(10 ** (log - group * 3)) >= 1000) group++;
        const names = short ? SHORT_NAMES : BIG_NAMES;
        if (group < names.length) {
            const lead = 10 ** (log - group * 3);
            const digits = lead >= 100 ? 0 : lead >= 10 ? 1 : 2;
            return `${lead.toFixed(digits).replace(/\.0+$/, "")}${short ? "" : " "}${names[group]}`;
        }
        let exponent = Math.floor(log);
        const digits = short ? 1 : 2;
        if (Number((10 ** (log - exponent)).toFixed(digits)) >= 10) exponent++;
        return `${(10 ** (log - exponent)).toFixed(digits)}e${exponent}`;
    }

    function duration(ms, precise) {
        const value = Math.max(0, Number(ms) || 0);
        if (precise) {
            const minutes = Math.floor(value / 60000);
            const seconds = (value % 60000) / 1000;
            return minutes ? `${minutes}:${seconds.toFixed(3).padStart(6, "0")}` : `${seconds.toFixed(3)}s`;
        }
        const minutes = Math.round(value / 60000);
        if (value < 60000) return `${Math.round(value / 1000)}s`;
        if (minutes < 60) return `${minutes}m`;
        const hours = Math.floor(minutes / 60);
        return hours < 100 ? `${hours}h ${minutes % 60}m` : `${hours.toLocaleString("en-US")}h`;
    }

    /** Formats a stat value. `stat` is the { format, type, sort } the API sends. */
    function format(value, stat, short = false) {
        if (value === null || value === undefined || Number.isNaN(value)) return "–";
        switch (stat?.format) {
        case "big": return big(value, short);
        case "percent": return `${(value * 100).toFixed(value < 0.1 && value > 0 ? 1 : 0)}%`;
        case "duration": return duration(value, stat.sort === "asc");
        case "decimal":
            if (short && Math.abs(value) >= 1000) return compact(value);
            if (short && Number.isInteger(value)) return value.toLocaleString("en-US");
            return value.toLocaleString("en-US", { maximumFractionDigits: 1, minimumFractionDigits: 1 });
        default: return short && Math.abs(value) >= 10000 ? compact(value) : Math.round(value).toLocaleString("en-US");
        }
    }

    function compact(value) {
        return new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(value);
    }

    const dateShort = time => new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric" });
    const dateLong = time => new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });

    function ago(time) {
        const minutes = Math.round((Date.now() - time) / 60000);
        if (minutes < 1) return "just now";
        if (minutes < 60) return `${minutes}m ago`;
        const hours = Math.round(minutes / 60);
        if (hours < 24) return `${hours}h ago`;
        const days = Math.round(hours / 24);
        return days < 30 ? `${days}d ago` : dateLong(time);
    }

    // ---------- SVG helpers ----------

    function el(name, attrs = {}, parent) {
        const node = document.createElementNS(SVG, name);
        for (const [key, value] of Object.entries(attrs)) if (value !== undefined && value !== null) node.setAttribute(key, value);
        if (parent) parent.append(node);
        return node;
    }

    function niceTicks(min, max, count = 4) {
        // Values this close count as equal. A step between them would be too small to ever get past `max`.
        const size = Math.max(Math.abs(min), Math.abs(max));
        if (max - min <= 1e-12 * size) { min -= Math.max(1, size * 1e-9); max += Math.max(1, size * 1e-9); }
        const raw = (max - min) / count;
        const magnitude = 10 ** Math.floor(Math.log10(raw));
        const step = [1, 2, 2.5, 5, 10].map(m => m * magnitude).find(m => m >= raw) ?? raw;
        const start = Math.floor(min / step) * step;
        const ticks = [];
        for (let value = start; value <= max + step * 0.001 && ticks.length < 50; value += step) ticks.push(+value.toPrecision(12));
        if (ticks[ticks.length - 1] < max) ticks.push(+(ticks[ticks.length - 1] + step).toPrecision(12));
        return ticks;
    }

    // Fewer, wider steps until no two axis labels read the same ("5,160" twice, or "3m" twice).
    function distinctTicks(min, max, stat, count = 4) {
        let ticks = niceTicks(min, max, count);
        for (let fewer = count - 1; fewer >= 1; fewer--) {
            const labels = ticks.map(tick => format(tick, stat, true));
            if (new Set(labels).size === labels.length) break;
            ticks = niceTicks(min, max, fewer);
        }
        return ticks;
    }

    function tooltip(host) {
        let tip = host.querySelector(".lb-tip");
        if (!tip) {
            tip = document.createElement("div");
            tip.className = "lb-tip";
            tip.hidden = true;
            host.append(tip);
        }
        return {
            show(html, x, y) {
                tip.innerHTML = html;
                tip.hidden = false;
                const box = host.getBoundingClientRect();
                const width = tip.offsetWidth;
                const left = Math.min(Math.max(4, x - width / 2), box.width - width - 4);
                tip.style.left = `${left}px`;
                tip.style.top = `${Math.max(4, y - tip.offsetHeight - 12)}px`;
            },
            hide() { tip.hidden = true; },
        };
    }

    // ---------- Line chart (progression over time) ----------

    /**
     * series: [{ name, points: [[time, value], ...] }]. Colors follow the order given (rank at load time).
     * opts: { stat, height, ownName }
     */
    function lineChart(host, series, opts = {}) {
        host.classList.add("lb-chart");
        host.replaceChildren();
        const drawn = series.filter(entry => entry.points.length);
        if (!drawn.length) {
            host.innerHTML = `<p class="lb-empty">${escapeHtml(opts.empty ?? "No history yet.")}</p>`;
            return;
        }
        const width = Math.max(260, host.clientWidth || 600);
        const height = opts.height ?? 240;
        const pad = { top: 14, right: drawn.length > 1 && width > 420 ? 92 : 14, bottom: 26, left: 48 };
        const all = drawn.flatMap(entry => entry.points);
        let t0 = Math.min(...all.map(point => point[0]));
        let t1 = Math.max(...all.map(point => point[0]));
        if (t0 === t1) { t0 -= 86_400_000; t1 += 86_400_000; }
        let v0 = Math.min(...all.map(point => point[1]));
        let v1 = Math.max(...all.map(point => point[1]));
        if (opts.stat?.format === "percent") { v0 = Math.min(v0, 0); v1 = Math.max(v1, 1); }
        else if (opts.zero !== false && v0 > 0 && opts.stat?.format !== "big" && v0 < v1 * 0.6) v0 = 0;
        const ticks = distinctTicks(v0, v1, opts.stat);
        v0 = ticks[0];
        v1 = ticks[ticks.length - 1];
        const x = time => pad.left + (time - t0) / (t1 - t0) * (width - pad.left - pad.right);
        const y = value => pad.top + (1 - (value - v0) / (v1 - v0 || 1)) * (height - pad.top - pad.bottom);
        const svg = el("svg", { viewBox: `0 0 ${width} ${height}`, width, height, role: "img", "aria-label": opts.label ?? "Progress over time" }, host);
        const grid = el("g", { class: "lb-grid" }, svg);
        for (const tick of ticks) {
            el("line", { x1: pad.left, x2: width - pad.right, y1: y(tick), y2: y(tick) }, grid);
            el("text", { x: pad.left - 8, y: y(tick) + 4, "text-anchor": "end", class: "lb-axis" }, grid).textContent = format(tick, opts.stat, true);
        }
        const dayCount = (t1 - t0) / 86_400_000;
        const timeLabel = time => dayCount < 2 ? new Date(time).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) : dateShort(time);
        // Fewer date labels when a short range would print the same day twice.
        let timeTicks = Math.min(5, Math.max(2, Math.floor((width - pad.left - pad.right) / 110)));
        let times;
        for (; ; timeTicks--) {
            times = Array.from({ length: timeTicks }, (_, i) => t0 + (t1 - t0) * i / (timeTicks - 1));
            if (timeTicks <= 2 || new Set(times.map(timeLabel)).size === timeTicks) break;
        }
        times.forEach((time, i) => {
            el("text", { x: x(time), y: height - 6, "text-anchor": i === 0 ? "start" : i === timeTicks - 1 ? "end" : "middle", class: "lb-axis" }, svg).textContent = timeLabel(time);
        });
        const lines = el("g", {}, svg);
        drawn.forEach((entry, index) => {
            const color = entry.color ?? SERIES[index % SERIES.length];
            const pts = entry.points.map(([time, value]) => [x(time), y(value)]);
            // Step after: a best only changes when a new snapshot lands.
            let d = `M${pts[0][0].toFixed(1)} ${pts[0][1].toFixed(1)}`;
            for (let i = 1; i < pts.length; i++) {
                d += opts.step ? `H${pts[i][0].toFixed(1)}V${pts[i][1].toFixed(1)}` : `L${pts[i][0].toFixed(1)} ${pts[i][1].toFixed(1)}`;
            }
            if (opts.step) d += `H${(width - pad.right).toFixed(1)}`;
            const own = opts.ownName && entry.name === opts.ownName;
            el("path", { d, class: "lb-line" + (own ? " is-own" : ""), stroke: color }, lines);
            const last = pts[pts.length - 1];
            if (pts.length <= 12) for (const [px, py] of pts) el("circle", { cx: px, cy: py, r: 2.5, fill: color, class: "lb-dot" }, lines);
            el("circle", { cx: opts.step ? width - pad.right : last[0], cy: last[1], r: 4, fill: color, class: "lb-end" }, lines);
            if (pad.right > 20) {
                el("text", { x: width - pad.right + 8, y: last[1] + 4, class: "lb-endlabel" }, lines).textContent = entry.name.length > 11 ? entry.name.slice(0, 10) + "…" : entry.name;
            }
        });
        if (pad.right > 20) spreadLabels(svg, pad.top, height - pad.bottom);
        if (drawn.length > 1) {
            const legend = document.createElement("div");
            legend.className = "lb-legend";
            legend.innerHTML = drawn.map((entry, index) => `<span><i style="background:${entry.color ?? SERIES[index % SERIES.length]}"></i>${escapeHtml(entry.name)}</span>`).join("");
            host.append(legend);
        }
        // Crosshair: the nearest time, with every series' value at that moment.
        const cross = el("line", { class: "lb-cross", y1: pad.top, y2: height - pad.bottom, visibility: "hidden" }, svg);
        const tip = tooltip(host);
        const valueAt = (points, time) => {
            let found = null;
            for (const point of points) { if (point[0] <= time) found = point; else break; }
            return found;
        };
        const move = event => {
            const box = svg.getBoundingClientRect();
            const px = (event.clientX - box.left) * (width / box.width);
            if (px < pad.left - 6 || px > width - pad.right + 6) return leave();
            const time = t0 + (Math.min(Math.max(px, pad.left), width - pad.right) - pad.left) / (width - pad.left - pad.right) * (t1 - t0);
            const nearest = all.reduce((best, point) => Math.abs(point[0] - time) < Math.abs(best - time) ? point[0] : best, all[0][0]);
            cross.setAttribute("x1", x(nearest));
            cross.setAttribute("x2", x(nearest));
            cross.setAttribute("visibility", "visible");
            const rows = drawn.map((entry, index) => {
                const point = valueAt(entry.points, nearest);
                return point ? `<div><i style="background:${entry.color ?? SERIES[index % SERIES.length]}"></i>${escapeHtml(entry.name)} <b>${escapeHtml(format(point[1], opts.stat))}</b></div>` : "";
            }).join("");
            tip.show(`<div class="lb-tip-head">${escapeHtml(dayCount < 2 ? new Date(nearest).toLocaleString() : dateLong(nearest))}</div>${rows}`,
                x(nearest) * box.width / width, (event.clientY - box.top));
        };
        const leave = () => { cross.setAttribute("visibility", "hidden"); tip.hide(); };
        svg.addEventListener("pointermove", move);
        svg.addEventListener("pointerdown", move);
        svg.addEventListener("pointerleave", leave);
    }

    // End labels that would overlap get nudged apart, then the whole stack is kept inside the plot.
    function spreadLabels(svg, top, bottom) {
        const gap = 14;
        const labels = [...svg.querySelectorAll(".lb-endlabel")].sort((a, b) => a.getAttribute("y") - b.getAttribute("y"));
        if (!labels.length) return;
        const ys = labels.map(label => Number(label.getAttribute("y")));
        for (let i = 1; i < ys.length; i++) ys[i] = Math.max(ys[i], ys[i - 1] + gap);
        // Text baselines: the first sits one line below the top, the last at the plot's bottom edge.
        const overflow = ys[ys.length - 1] - bottom;
        if (overflow > 0) for (let i = 0; i < ys.length; i++) ys[i] -= overflow;
        const underflow = top + 9 - ys[0];
        if (underflow > 0) for (let i = 0; i < ys.length; i++) ys[i] += underflow;
        labels.forEach((label, i) => label.setAttribute("y", ys[i]));
    }

    // ---------- Histogram ----------

    function histogram(host, bins, opts = {}) {
        host.classList.add("lb-chart");
        host.replaceChildren();
        if (!bins?.length) {
            host.innerHTML = `<p class="lb-empty">Nobody on this board yet.</p>`;
            return;
        }
        const width = Math.max(240, host.clientWidth || 400);
        const height = opts.height ?? 200;
        const pad = { top: 12, right: 8, bottom: 30, left: 32 };
        const top = Math.max(...bins.map(bin => bin.count), 1);
        // Counts get whole-number steps (1, 2, 5, 10, …), and the axis always reaches past the tallest bar.
        const rawStep = Math.max(1, top / 3);
        const magnitude = 10 ** Math.floor(Math.log10(rawStep));
        const step = [1, 2, 5, 10].map(m => Math.max(1, Math.round(m * magnitude))).find(m => m >= rawStep) ?? Math.ceil(rawStep);
        const ticks = [];
        for (let value = 0; ; value += step) { ticks.push(value); if (value >= top) break; }
        const yMax = Math.max(ticks[ticks.length - 1], top, 1);
        const band = (width - pad.left - pad.right) / bins.length;
        const svg = el("svg", { viewBox: `0 0 ${width} ${height}`, width, height, role: "img", "aria-label": "How scores are spread" }, host);
        const y = value => pad.top + (1 - value / yMax) * (height - pad.top - pad.bottom);
        for (const tick of ticks) {
            el("line", { x1: pad.left, x2: width - pad.right, y1: y(tick), y2: y(tick), class: "lb-gridline" }, svg);
            el("text", { x: pad.left - 6, y: y(tick) + 4, "text-anchor": "end", class: "lb-axis" }, svg).textContent = tick;
        }
        const tip = tooltip(host);
        bins.forEach((bin, index) => {
            const x = pad.left + index * band;
            const barHeight = y(0) - y(bin.count);
            const mine = opts.mark !== undefined && opts.mark >= bin.from && (opts.mark < bin.to || index === bins.length - 1);
            if (bin.count) {
                const w = Math.max(2, band - 2);
                const h = Math.max(2, barHeight);
                const r = Math.min(4, w / 2, h);
                // Rounded top corners, square at the baseline.
                el("path", {
                    d: `M${x + 1} ${y(0)}V${y(0) - h + r}Q${x + 1} ${y(0) - h} ${x + 1 + r} ${y(0) - h}H${x + 1 + w - r}Q${x + 1 + w} ${y(0) - h} ${x + 1 + w} ${y(0) - h + r}V${y(0)}Z`,
                    class: "lb-bar" + (mine ? " is-own" : ""),
                }, svg);
            }
            const hit = el("rect", { x, y: pad.top, width: band, height: height - pad.top - pad.bottom, class: "lb-hit" }, svg);
            const text = `${format(bin.from, opts.stat, true)} – ${format(bin.to, opts.stat, true)}`;
            hit.addEventListener("pointerenter", () => {
                const box = svg.getBoundingClientRect();
                tip.show(`<div class="lb-tip-head">${escapeHtml(text)}</div><div><b>${bin.count}</b> player${bin.count === 1 ? "" : "s"}${mine ? " (you)" : ""}</div>`,
                    (x + band / 2) * box.width / width, y(bin.count) * box.height / height);
            });
            hit.addEventListener("pointerleave", () => tip.hide());
        });
        el("line", { x1: pad.left, x2: width - pad.right, y1: y(0), y2: y(0), class: "lb-baseline" }, svg);
        const every = Math.ceil(bins.length / Math.max(2, Math.floor((width - pad.left) / 64)));
        bins.forEach((bin, index) => {
            if (index % every) return;
            el("text", { x: pad.left + index * band + 1, y: height - 10, class: "lb-axis" }, svg).textContent = format(bin.from, opts.stat, true);
        });
    }

    // ---------- Sparkline ----------

    function sparkline(points, opts = {}) {
        const width = opts.width ?? 84;
        const height = opts.height ?? 24;
        const svg = el("svg", { viewBox: `0 0 ${width} ${height}`, width, height, class: "lb-spark", "aria-hidden": "true" });
        if (!points?.length) return svg;
        const values = points.map(point => point[1]);
        const lo = Math.min(...values);
        const hi = Math.max(...values);
        const t0 = points[0][0];
        const t1 = points[points.length - 1][0];
        const x = time => t1 === t0 ? width - 3 : 2 + (time - t0) / (t1 - t0) * (width - 5);
        const y = value => hi === lo ? height / 2 : height - 3 - (value - lo) / (hi - lo) * (height - 6);
        if (points.length > 1) el("path", { d: points.map(([t, v], i) => `${i ? "L" : "M"}${x(t).toFixed(1)} ${y(v).toFixed(1)}`).join(""), class: "lb-spark-line" }, svg);
        const last = points[points.length - 1];
        el("circle", { cx: x(last[0]), cy: y(last[1]), r: 2.5, class: "lb-spark-dot" }, svg);
        return svg;
    }

    // ---------- Bars over time (e.g. daily results) ----------

    function columns(host, points, opts = {}) {
        host.classList.add("lb-chart");
        host.replaceChildren();
        if (!points.length) return;
        const width = Math.max(240, host.clientWidth || 400);
        const height = opts.height ?? 160;
        const pad = { top: 10, right: 6, bottom: 24, left: 34 };
        const yMax = opts.max ?? Math.max(...points.map(point => point.value), 1);
        // Counts: whole numbers only, so a small max doesn't get "0.5" steps.
        const ticks = niceTicks(0, yMax, 3).filter(tick => tick <= yMax && Number.isInteger(tick));
        const band = (width - pad.left - pad.right) / Math.max(points.length, 7);
        const y = value => pad.top + (1 - value / yMax) * (height - pad.top - pad.bottom);
        const svg = el("svg", { viewBox: `0 0 ${width} ${height}`, width, height, role: "img", "aria-label": opts.label ?? "Results" }, host);
        for (const tick of ticks) {
            el("line", { x1: pad.left, x2: width - pad.right, y1: y(tick), y2: y(tick), class: "lb-gridline" }, svg);
            el("text", { x: pad.left - 6, y: y(tick) + 4, "text-anchor": "end", class: "lb-axis" }, svg).textContent = tick;
        }
        const tip = tooltip(host);
        points.forEach((point, index) => {
            const x = pad.left + index * band;
            const w = Math.max(2, Math.min(band - 2, 26));
            const h = Math.max(2, y(0) - y(point.value));
            const r = Math.min(3, w / 2, h);
            el("path", {
                d: `M${x + 1} ${y(0)}V${y(0) - h + r}Q${x + 1} ${y(0) - h} ${x + 1 + r} ${y(0) - h}H${x + 1 + w - r}Q${x + 1 + w} ${y(0) - h} ${x + 1 + w} ${y(0) - h + r}V${y(0)}Z`,
                class: "lb-bar",
            }, svg);
            const hit = el("rect", { x, y: pad.top, width: band, height: height - pad.top - pad.bottom, class: "lb-hit" }, svg);
            hit.addEventListener("pointerenter", () => {
                const box = svg.getBoundingClientRect();
                tip.show(`<div class="lb-tip-head">${escapeHtml(point.label)}</div><div><b>${point.value}</b>${opts.max ? ` / ${opts.max}` : ""}</div>`,
                    (x + band / 2) * box.width / width, y(point.value) * box.height / height);
            });
            hit.addEventListener("pointerleave", () => tip.hide());
        });
        el("line", { x1: pad.left, x2: width - pad.right, y1: y(0), y2: y(0), class: "lb-baseline" }, svg);
        const first = points[0];
        const last = points[points.length - 1];
        el("text", { x: pad.left, y: height - 6, class: "lb-axis" }, svg).textContent = first.label;
        if (points.length > 1) el("text", { x: pad.left + (points.length - 1) * band + band, y: height - 6, "text-anchor": "end", class: "lb-axis" }, svg).textContent = last.label;
    }

    // ---------- 100% split bar (e.g. answer tiers) ----------

    function split(host, parts) {
        const total = parts.reduce((sum, part) => sum + part.value, 0) || 1;
        host.classList.add("lb-split");
        host.innerHTML = `<div class="lb-split-bar">${parts.filter(part => part.value).map(part =>
            `<span style="flex:${part.value};background:${part.color ?? "#5a6472"}" title="${escapeHtml(part.label)}: ${part.value}"></span>`).join("")}</div>
            <ul class="lb-split-legend">${parts.map(part => `<li><i style="background:${part.color ?? "#5a6472"}"></i>${escapeHtml(part.label)}
            <b>${part.value}</b><small>${Math.round(part.value / total * 100)}%</small></li>`).join("")}</ul>`;
    }

    // ---------- API ----------

    async function api(path) {
        const response = await fetch(path, { credentials: "same-origin" });
        if (!response.ok) {
            const error = new Error((await response.json().catch(() => null))?.error ?? "Couldn't load that.");
            error.status = response.status;
            throw error;
        }
        return response.json();
    }

    function openSignup() {
        if (window.WebGFA?.openSignup) return window.WebGFA.openSignup();
        location.href = "/account/";
    }

    const artUrl = url => url ?? "/assets/media/images/webgfa-logo.png";

    window.LB = { SERIES, escapeHtml, format, big, duration, ago, dateShort, dateLong, lineChart, histogram, sparkline, columns, split, api, openSignup, artUrl };
})();
