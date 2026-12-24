// /leaderboards/<board>/: one board. Stat tabs, category pickers, time range, podium, rankings with
// sparklines, a progression chart, a distribution histogram, and a profile card per player.
(() => {
    const LB = window.LB;
    const { api, escapeHtml, format, artUrl } = LB;
    const slug = decodeURIComponent(location.pathname.split("/")[2] || "");
    const $ = id => document.getElementById(id);
    const params = new URLSearchParams(location.search);
    const state = { stat: params.get("stat") || "", period: params.get("period") || "all", cat: params.get("cat") || "" };
    let me = null;
    let board = null;
    let loadToken = 0;
    let refocusDim = null;
    let failed = false; // The last load failed, so clicking a choice that is already selected tries again.
    const dims = $("lb-dims");

    function setUrl() {
        const next = new URLSearchParams();
        if (state.stat && state.stat !== board?.primary) next.set("stat", state.stat);
        if (state.period !== "all") next.set("period", state.period);
        if (state.cat) next.set("cat", state.cat);
        const query = next.toString();
        history.replaceState(null, "", location.pathname + (query ? `?${query}` : "") + location.hash);
    }

    // ---------- Board ----------

    async function load() {
        const token = ++loadToken;
        const query = new URLSearchParams({ board: slug, period: state.period });
        if (state.stat) query.set("stat", state.stat);
        if (state.cat) query.set("cat", state.cat);
        document.body.classList.add("lb-loading");
        try {
            const data = await api(`/api/leaderboards/public/board?${query}`);
            if (token !== loadToken) return;
            board = data;
            state.stat = data.stat.id;
            state.period = data.period;
            state.cat = data.selection.length ? JSON.stringify(data.selection) : "";
            render();
            setUrl();
        } catch (error) {
            if (token !== loadToken) return;
            if (error.status === 404) {
                $("lb-title").textContent = "No leaderboard";
                $("lb-missing").hidden = false;
                $("lb-content").hidden = true;
            } else if (!board) {
                // The rest of the page stays hidden until a board has loaded once.
                $("lb-title").textContent = "Leaderboard unavailable";
                $("lb-summary").textContent = "The board couldn't load. Try again in a bit.";
            } else {
                $("lb-rows-empty").hidden = false;
                $("lb-rows-empty").textContent = "The board couldn't load. Try again in a bit.";
                // The old board stays up, so go back to its choices.
                failed = true;
                state.stat = board.stat.id;
                state.period = board.period;
                state.cat = board.selection.length ? JSON.stringify(board.selection) : "";
                refocusDim = null;
            }
        } finally {
            document.body.classList.remove("lb-loading");
        }
    }

    function renderHero() {
        document.title = `${board.title} leaderboard`;
        $("lb-title").textContent = board.title;
        $("lb-summary").textContent = board.summary;
        $("lb-art").src = artUrl(board.art);
        // One Play button, never one per version: it opens the version picked in the filter, else the first one.
        const playable = board.games.filter(game => game.url);
        const picked = board.dims?.find(dim => dim.id === "version")?.selected;
        const game = playable.find(entry => entry.version === picked) ?? playable[0];
        $("lb-play").innerHTML = game ? `<a class="wg-btn wg-btn--sm" href="${escapeHtml(game.url)}">Play</a>` : "";
    }

    function renderControls() {
        const tabs = $("lb-tabs");
        const onTab = tabs.contains(document.activeElement);
        tabs.innerHTML = board.stats.map(stat => `<button type="button" role="tab" data-stat="${escapeHtml(stat.id)}"
            aria-selected="${stat.id === board.stat.id}">${escapeHtml(stat.label)}</button>`).join("");
        // The new tabs replaced the one that was just used, so put focus back.
        if (onTab) tabs.querySelector('[aria-selected="true"]')?.focus({ preventScroll: true });
        for (const button of $("lb-periods").querySelectorAll("button")) {
            button.setAttribute("aria-pressed", String(button.dataset.period === board.period));
            button.disabled = !board.stat.periods && button.dataset.period !== "all";
        }
        $("lb-periods").title = board.stat.periods ? "" : "This stat is all-time only";
        // Category pickers (version, map, track…): the site's own dropdown, not the browser's <select>.
        dims.innerHTML = board.dims.map((dim, index) => {
            // Nothing in this category yet: no empty picker (the index stays, so data-dim still matches the selection).
            if (!dim.options.length) return "";
            const options = [
                ...(dim.all ? [{ value: "*", label: `All ${dim.label.toLowerCase()}s` }] : []),
                ...dim.options.map(option => ({ value: option.value, label: option.value + (option.players ? ` (${option.players})` : "") })),
            ];
            const current = options.find(option => option.value === dim.selected) ?? options[0];
            return `<div class="lb-dim"><span id="lb-dim-label-${index}">${escapeHtml(dim.label)}</span>
                <div class="wg-select wg-select--sm" data-dim="${index}">
                    <button type="button" class="wg-select__trigger" aria-haspopup="listbox" aria-expanded="false"
                        aria-controls="lb-dim-options-${index}" aria-labelledby="lb-dim-label-${index} lb-dim-value-${index}">
                        <span class="wg-select__value" id="lb-dim-value-${index}">${escapeHtml(current?.label ?? "")}</span></button>
                    <div class="wg-select__options" id="lb-dim-options-${index}" role="listbox" aria-labelledby="lb-dim-label-${index}">
                        ${options.map(option => `<div class="wg-select__option" role="option" tabindex="-1" data-value="${escapeHtml(option.value)}"
                            aria-selected="${option === current}">${escapeHtml(option.label)}</div>`).join("")}
                    </div>
                </div></div>`;
        }).join("");
        // A keyboard choice re-renders the pickers, so put focus back on the one that was used.
        if (refocusDim !== null) {
            dims.querySelector(`.wg-select[data-dim="${refocusDim}"] .wg-select__trigger`)?.focus();
            refocusDim = null;
        }
        const qualify = board.stat.qualify ? ` Ranked after ${board.stat.qualify.min} ${board.stats.find(stat => stat.id === board.stat.qualify.stat)?.label.toLowerCase() ?? "games"}.` : "";
        const since = board.periodStart ? ` Since ${LB.dateLong(board.periodStart)}.` : "";
        $("lb-stat-note").textContent = (board.stat.description || "") + (board.stat.description?.includes("Needs") ? "" : qualify) + since;
        $("lb-value-head").textContent = board.stat.label;
    }

    const medals = ["gold", "silver", "bronze"];

    function renderPodium() {
        const top = board.rows.slice(0, 3);
        const podium = $("lb-podium");
        podium.hidden = !top.length;
        // Order on screen: 2nd, 1st, 3rd.
        const order = [1, 0, 2].filter(index => top[index]);
        podium.innerHTML = order.map(index => {
            const row = top[index];
            return `<button type="button" class="lb-step is-${medals[row.rank - 1] ?? "bronze"}${me?.name === row.name ? " is-own" : ""}" data-player="${escapeHtml(row.name)}">
                <span class="lb-step-medal">${row.rank}</span>
                <span class="lb-step-avatar" aria-hidden="true">${escapeHtml(row.name.slice(0, 1).toUpperCase())}</span>
                <span class="lb-step-name">${escapeHtml(row.name)}</span>
                <span class="lb-step-value">${escapeHtml(format(row.value, board.stat))}</span>
                <span class="lb-step-block"></span>
            </button>`;
        }).join("");
    }

    function renderTable() {
        const body = $("lb-rows");
        body.replaceChildren();
        $("lb-count").textContent = board.total ? `${board.total} ranked${board.total > board.rows.length ? `, top ${board.rows.length} shown` : ""}` : "";
        $("lb-rows-empty").hidden = board.rows.length > 0;
        $("lb-rows-empty").textContent = board.period === "all" ? "Nobody's ranked here yet. Play and sign in to be first." : "Nobody's played this one in this time range yet.";
        for (const row of board.rows) {
            const tr = document.createElement("tr");
            if (me?.name === row.name) tr.className = "is-own";
            tr.innerHTML = `<td class="lb-col-rank"><span class="lb-rank${row.rank <= 3 ? ` is-${medals[row.rank - 1]}` : ""}">${row.rank}</span></td>
                <td class="lb-col-player"><button type="button" class="lb-player" data-player="${escapeHtml(row.name)}">${escapeHtml(row.name)}</button></td>
                <td class="lb-col-trend"></td>
                <td class="lb-col-value">${escapeHtml(format(row.value, board.stat))}</td>`;
            tr.querySelector(".lb-col-trend").append(LB.sparkline(row.spark));
            body.append(tr);
        }
    }

    function renderCharts() {
        const stat = board.stat;
        LB.lineChart($("lb-progression"), board.progression, {
            stat, step: Boolean(stat.step), ownName: me?.name, label: `Top players' ${stat.label.toLowerCase()} over time`,
            empty: "Charts fill in as players play.",
        });
        // The rows stop at 100. Further down, the viewer's own card has the same number on a plain all-time board.
        const mine = me?.name ? board.rows.find(row => row.name === me.name)?.value
            ?? (board.period === "all" && !board.dims.length ? me.stats?.find(entry => entry.id === stat.id && entry.rank)?.value : undefined) : undefined;
        LB.histogram($("lb-histogram"), board.histogram, { stat, mark: mine });
        $("lb-dist-note").textContent = board.total ? `${board.total} player${board.total === 1 ? "" : "s"}` : "";
    }

    function render() {
        failed = false;
        $("lb-content").hidden = false;
        $("lb-missing").hidden = true;
        renderHero();
        renderControls();
        renderPodium();
        renderTable();
        renderCharts();
        renderYou();
    }

    // ---------- The viewer's own card ----------

    // A stat like a track's best time is ranked in one category, so name it.
    const rankText = stat => `#${stat.rank} of ${stat.of}${stat.scope ? ` · ${stat.scope}` : ""}`;

    function renderYou() {
        const box = $("lb-you");
        if (!me || !board) return;
        const stats = (me.stats ?? []).slice(0, 4);
        const tiles = stats.map(stat => `<div class="lb-tile"><span>${escapeHtml(stat.label)}</span><b>${escapeHtml(format(stat.value, stat))}</b>
            ${stat.rank ? `<small>${escapeHtml(rankText(stat))}</small>` : ""}</div>`).join("");
        if (me.guest) {
            box.hidden = false;
            box.innerHTML = `<div class="lb-you-text"><span class="lb-you-badge">Your guest stats</span>
                <h2>${stats.length ? "Saved in this browser, not ranked yet" : `Get on the ${escapeHtml(board.title)} board`}</h2>
                <p>${stats.length ? "Guests never show up on boards. Make a free account and these move onto it, so you keep every bit." : "Guests aren't ranked. Make a free account and your scores show up here."}</p></div>
                ${tiles ? `<div class="lb-tiles">${tiles}</div>` : ""}
                <div class="lb-you-actions"><button type="button" class="wg-btn" data-signup>Make an account to get ranked</button>
                <a class="wg-btn wg-btn--ghost" href="/login/">Log in</a></div>`;
            box.querySelector("[data-signup]").addEventListener("click", LB.openSignup);
            return;
        }
        if (!stats.length) {
            box.hidden = true;
            return;
        }
        box.hidden = false;
        const note = me.testAccount ? "Test accounts are never shown on public boards."
            : me.removed ? "An admin took your entry off this board."
            : me.flagged?.length ? "Some of your numbers are waiting for an admin to check them." : "";
        box.innerHTML = `<div class="lb-you-text"><span class="lb-you-badge">You</span><h2>${escapeHtml(me.name)}</h2>
            ${note ? `<p>${escapeHtml(note)}</p>` : ""}</div><div class="lb-tiles">${tiles}</div>
            ${me.testAccount || me.removed ? "" : `<div class="lb-you-actions"><button type="button" class="wg-btn wg-btn--ghost" data-player="${escapeHtml(me.name)}">Your profile</button></div>`}`;
    }

    async function loadMe() {
        try {
            me = await api(`/api/leaderboards/me?board=${encodeURIComponent(slug)}`);
            if (board) {
                renderYou();
                // Only a signed-in player has a row and a bar to mark.
                if (me.name) {
                    renderPodium();
                    renderTable();
                    renderCharts();
                }
            }
        } catch { /* optional */ }
    }

    // ---------- Profile card ----------

    const dialog = $("lb-profile");
    const profileBody = $("lb-profile-body");

    let profileToken = 0;

    async function openProfile(name, push = true) {
        if (!name) return;
        const token = ++profileToken;
        if (push) history.replaceState(null, "", location.pathname + location.search + `#player=${encodeURIComponent(name)}`);
        profileBody.innerHTML = `<p class="lb-empty">Loading ${escapeHtml(name)}…</p>`;
        if (!dialog.open) dialog.showModal();
        try {
            const data = await api(`/api/leaderboards/public/player?board=${encodeURIComponent(slug)}&name=${encodeURIComponent(name)}`);
            if (token === profileToken) renderProfile(data);
        } catch (error) {
            if (token !== profileToken) return;
            profileBody.innerHTML = `<h2 class="lb-profile-name">${escapeHtml(name)}</h2><p class="lb-empty">${error.status === 404 ? "This player isn't on this board." : "Their card couldn't load."}</p>`;
        }
    }

    function breakdownList(stat) {
        if (!stat.breakdown?.length || stat.breakdown.length < 2 && !stat.categories) return "";
        return `<details class="lb-breakdown"><summary>${escapeHtml(stat.label)} by ${stat.breakdown[0].cat.length > 1 ? "category" : "version"}</summary><ul>${stat.breakdown.map(entry =>
            `<li><span>${escapeHtml(entry.cat.join(" · "))}</span><b>${escapeHtml(format(entry.value, stat))}</b></li>`).join("")}</ul></details>`;
    }

    function renderProfile(data) {
        const lastPlayed = data.lastPlayed ? `Last played ${LB.ago(data.lastPlayed)}` : "";
        profileBody.innerHTML = `<header class="lb-profile-head">
                <span class="lb-profile-avatar" aria-hidden="true">${escapeHtml(data.name.slice(0, 1).toUpperCase())}</span>
                <div><h2 class="lb-profile-name" id="lb-profile-name">${escapeHtml(data.name)}</h2>
                <p class="lb-muted">${escapeHtml(data.title)}${lastPlayed ? ` · ${escapeHtml(lastPlayed)}` : ""}</p></div>
            </header>
            <div class="lb-tiles lb-profile-tiles">${data.stats.map(stat => `<div class="lb-tile"><span>${escapeHtml(stat.label)}</span>
                <b>${escapeHtml(format(stat.value, stat))}</b>${stat.rank ? `<small>${escapeHtml(rankText(stat))}</small>` : "<small>unranked</small>"}</div>`).join("")}</div>
            <div class="lb-profile-charts"></div>
            <div class="lb-profile-extras"></div>
            ${data.stats.map(breakdownList).join("")}`;
        const charts = profileBody.querySelector(".lb-profile-charts");
        data.charts.forEach((chart, index) => {
            const section = document.createElement("section");
            section.className = "lb-profile-chart" + (index === 0 ? " is-main" : "");
            const scope = chart.selection?.filter(value => value !== "*").join(" · ");
            section.innerHTML = `<h3>${escapeHtml(chart.label)} over time${scope ? ` <small>${escapeHtml(scope)}</small>` : ""}</h3><div></div>`;
            charts.append(section);
            const step = Boolean(chart.step);
            requestAnimationFrame(() => LB.lineChart(section.querySelector("div"), [{ name: data.name, points: chart.points, color: LB.SERIES[index % LB.SERIES.length] }],
                { stat: chart, step, height: index === 0 ? 220 : 150, zero: chart.type !== "rating", label: `${chart.label} over time` }));
        });
        const extras = profileBody.querySelector(".lb-profile-extras");
        for (const extra of data.extras) {
            const section = document.createElement("section");
            section.className = "lb-profile-chart";
            section.innerHTML = `<h3>${escapeHtml(extra.title)}${extra.note ? ` <small>${escapeHtml(extra.note)}</small>` : ""}</h3><div></div>`;
            extras.append(section);
            const host = section.querySelector("div");
            if (extra.kind === "bars") requestAnimationFrame(() => LB.columns(host, extra.points, { max: extra.max, label: extra.title }));
            else if (extra.kind === "split") LB.split(host, extra.parts);
        }
    }

    function closeProfile() {
        dialog.close();
    }

    dialog.addEventListener("close", () => {
        profileToken++;
        if (location.hash.startsWith("#player=")) history.replaceState(null, "", location.pathname + location.search);
    });
    dialog.addEventListener("click", event => { if (event.target === dialog) closeProfile(); });
    dialog.querySelector(".lb-profile-close").addEventListener("click", closeProfile);

    // ---------- Events ----------

    document.addEventListener("click", event => {
        const player = event.target.closest("[data-player]");
        if (player) return openProfile(player.dataset.player);
        const tab = event.target.closest("[data-stat]");
        if (tab && (failed || tab.dataset.stat !== state.stat)) {
            if (tab.dataset.stat !== state.stat) state.cat = "";
            state.stat = tab.dataset.stat;
            load();
            return;
        }
        const period = event.target.closest("[data-period]");
        if (period && !period.disabled && (failed || period.dataset.period !== state.period)) {
            state.period = period.dataset.period;
            load();
        }
    });

    // ---------- Category dropdowns ----------

    const optionsOf = picker => [...picker.querySelectorAll(".wg-select__option")];

    function closePicker(picker, refocus = false) {
        if (!picker?.classList.contains("is-open")) return;
        picker.classList.remove("is-open");
        const trigger = picker.querySelector(".wg-select__trigger");
        trigger.setAttribute("aria-expanded", "false");
        if (refocus) trigger.focus();
    }

    function openPicker(picker, which = "selected") {
        for (const other of dims.querySelectorAll(".wg-select.is-open")) if (other !== picker) closePicker(other);
        picker.classList.add("is-open");
        picker.querySelector(".wg-select__trigger").setAttribute("aria-expanded", "true");
        const options = optionsOf(picker);
        (which === "last" ? options.at(-1) : picker.querySelector('[aria-selected="true"]') ?? options[0])?.focus();
    }

    function choosePicker(picker, option) {
        closePicker(picker, true);
        const same = option.getAttribute("aria-selected") === "true";
        if (!board || (same && !failed)) return;
        const index = Number(picker.dataset.dim);
        refocusDim = index;
        if (!same) {
            // Later pickers depend on earlier ones, so reset them.
            const selection = board.selection.slice(0, index);
            selection.push(option.dataset.value);
            state.cat = JSON.stringify(selection);
        }
        load();
    }

    dims.addEventListener("click", event => {
        const picker = event.target.closest(".wg-select");
        if (!picker) return;
        const option = event.target.closest(".wg-select__option");
        if (option) return choosePicker(picker, option);
        if (event.target.closest(".wg-select__trigger")) {
            if (picker.classList.contains("is-open")) closePicker(picker, true);
            else openPicker(picker);
        }
    });

    dims.addEventListener("keydown", event => {
        const picker = event.target.closest(".wg-select");
        if (!picker) return;
        if (event.target.closest(".wg-select__trigger")) {
            if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
            event.preventDefault();
            openPicker(picker, event.key === "ArrowUp" ? "last" : "selected");
            return;
        }
        const options = optionsOf(picker);
        const index = options.indexOf(event.target);
        switch (event.key) {
        case "ArrowDown": options[Math.min(index + 1, options.length - 1)].focus(); break;
        case "ArrowUp": options[Math.max(index - 1, 0)].focus(); break;
        case "Home": options[0].focus(); break;
        case "End": options.at(-1).focus(); break;
        case "Enter":
        case " ": choosePicker(picker, event.target); break;
        case "Escape": closePicker(picker, true); break;
        case "Tab": setTimeout(() => closePicker(picker), 0); return;
        default: return;
        }
        event.preventDefault();
    });

    dims.addEventListener("focusout", event => {
        const picker = event.target.closest(".wg-select");
        if (picker && !picker.contains(event.relatedTarget)) closePicker(picker);
    });

    document.addEventListener("click", event => {
        for (const picker of dims.querySelectorAll(".wg-select.is-open")) if (!picker.contains(event.target)) closePicker(picker);
    });

    let resizeTimer;
    window.addEventListener("resize", () => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => { if (board) renderCharts(); }, 150);
    });

    load();
    loadMe();
    const openFromHash = () => {
        const hashPlayer = /^#player=(.+)$/.exec(location.hash);
        if (hashPlayer) openProfile(decodeURIComponent(hashPlayer[1]), false);
    };
    window.addEventListener("hashchange", openFromHash);
    openFromHash();
})();
