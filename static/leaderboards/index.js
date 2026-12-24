// /leaderboards/: featured (adapter) boards and every game ranked by time played.
(() => {
    const { api, escapeHtml, format, artUrl, openSignup, duration } = window.LB;
    const featured = document.getElementById("lb-featured");
    const grid = document.getElementById("lb-games");
    const empty = document.getElementById("lb-games-empty");
    const filter = document.getElementById("lb-filter");
    const you = document.getElementById("lb-you");
    let games = [];

    const medal = ["gold", "silver", "bronze"];

    function topList(entry) {
        if (!entry.top.length) return `<p class="lb-card-empty">No one ranked yet. Be first.</p>`;
        return `<ol class="lb-mini">${entry.top.map((row, index) => {
            const rank = row.rank ?? index + 1; // A list the browser kept from before has no ranks.
            return `<li class="is-${medal[rank - 1]}"><span class="lb-mini-rank">${rank}</span>
            <span class="lb-mini-name">${escapeHtml(row.name)}</span><b>${escapeHtml(format(row.value, entry.stat))}</b></li>`;
        }).join("")}</ol>`;
    }

    function featuredCard(entry) {
        return `<a class="lb-feature wg-rise" href="/leaderboards/${entry.slug}/">
            <div class="lb-feature-art"><img src="${escapeHtml(artUrl(entry.art))}" alt="" loading="lazy"></div>
            <div class="lb-feature-body">
                <div class="lb-feature-title"><h3>${escapeHtml(entry.title)}</h3><span class="lb-chip">${entry.players} player${entry.players === 1 ? "" : "s"}</span></div>
                <p>${escapeHtml(entry.summary)}</p>
                <div class="lb-feature-stat">${escapeHtml(entry.stat.label)}</div>
                ${topList(entry)}
            </div>
        </a>`;
    }

    function gameCard(entry) {
        const leader = entry.top[0];
        return `<a class="lb-game" href="/leaderboards/${entry.slug}/">
            <img src="${escapeHtml(artUrl(entry.art))}" alt="" loading="lazy">
            <span class="lb-game-text"><strong>${escapeHtml(entry.title)}</strong>
            <small>${leader ? `👑 ${escapeHtml(leader.name)} · ${escapeHtml(format(leader.value, entry.stat))}` : "No one ranked yet"}</small></span>
            <span class="lb-game-count" title="Players">${entry.players}</span>
        </a>`;
    }

    function renderGames() {
        const query = filter.value.trim().toLowerCase();
        const shown = games.filter(entry => !query || entry.title.toLowerCase().includes(query));
        grid.innerHTML = shown.map(gameCard).join("");
        empty.hidden = shown.length > 0;
    }

    async function loadBoards() {
        try {
            const data = await api("/api/leaderboards/public/index");
            featured.innerHTML = data.featured.length ? data.featured.map(featuredCard).join("") : `<p class="lb-empty">No featured boards yet.</p>`;
            games = data.games;
            renderGames();
        } catch {
            featured.innerHTML = `<p class="lb-empty">Leaderboards couldn't load. Try again in a bit.</p>`;
        }
    }

    async function loadYou() {
        try {
            const me = await api("/api/leaderboards/me");
            if (!me.guest) return;
            const summary = me.summary;
            const played = summary?.games ?? 0;
            you.hidden = false;
            you.innerHTML = `<div class="lb-you-text">
                <span class="lb-you-badge">Guest</span>
                <h2>${played ? `You've played ${played} game${played === 1 ? "" : "s"} as a guest` : "Want your name up here?"}</h2>
                <p>${played ? `That's ${summary.plays} play${summary.plays === 1 ? "" : "s"} and ${escapeHtml(duration(summary.playtime))} of playtime, saved in this browser. ` : ""}Guests are never ranked. Make a free account and everything you've played so far moves onto it${summary?.boards?.length ? `, including your ${summary.boards.map(board => escapeHtml(board.title)).join(" and ")} stats` : ""}.</p>
            </div>
            <div class="lb-you-actions"><button type="button" class="wg-btn" data-signup>Make an account</button>
            <a class="wg-btn wg-btn--ghost" href="/login/">Log in</a></div>`;
            you.querySelector("[data-signup]").addEventListener("click", openSignup);
        } catch { /* the card is optional */ }
    }

    filter.addEventListener("input", renderGames);
    loadBoards();
    loadYou();
})();
