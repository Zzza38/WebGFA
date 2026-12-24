// Broken game reports sent from the toolbar's flag button.
const body = document.getElementById("reports-body");
const count = document.getElementById("reports-count");
const showResolved = document.getElementById("reports-resolved");

const ago = time => {
    const minutes = Math.round((Date.now() - time) / 60000);
    if (minutes < 1) return "just now";
    if (minutes < 60) return minutes + "m ago";
    const hours = Math.round(minutes / 60);
    if (hours < 24) return hours + "h ago";
    return new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric" });
};
const reporterName = reporter => reporter.startsWith("guest:") ? "a guest" : reporter;

// Older reports could name a page on another site, so only this site's pages become links.
function onThisSite(url) {
    try { return new URL(url, location.origin).origin === location.origin; } catch { return false; }
}

function el(tag, props = {}, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children.filter(child => child != null));
    return node;
}

async function load() {
    try {
        const response = await fetch("/api/game-reports" + (showResolved.checked ? "?resolved=1" : ""), { cache: "no-store" });
        if (!response.ok) throw new Error();
        const { reports } = await response.json();
        const open = reports.filter(report => !report.resolved_at).length;
        count.hidden = !open;
        count.textContent = open;
        render(reports);
    } catch {
        body.replaceChildren(el("p", { className: "in-empty", textContent: "Couldn't load reports. Use Refresh to try again." }));
    }
}

// The debug report the player's browser sent with this report (src/debug-reports.ts), opened in the same viewer as
// the Debug reports tab.
function debugLink(report) {
    if (!report.debug_report) return el("p", { className: "report-meta", textContent: "No debug report came with this one." });
    const open = el("button", { type: "button", className: "small-btn", textContent: "Open debug report " + report.debug_report });
    open.addEventListener("click", () => window.viewDebugReport?.(report.debug_report));
    return el("p", { className: "report-meta" }, open);
}

function render(reports) {
    if (!reports.length) {
        body.replaceChildren(el("p", { className: "in-empty", textContent: "No broken games reported. Nice." }));
        return;
    }
    const list = el("ul", { className: "report-list" });
    for (const report of reports) {
        const ownPage = onThisSite(report.page_url);
        const fixed = Boolean(report.resolved_at);
        const button = el("button", { type: "button", className: "small-btn", textContent: fixed ? "Reopen" : "Mark fixed" });
        button.addEventListener("click", async () => {
            button.disabled = true;
            const response = await fetch("/api/resolve-game-report", {
                method: "POST", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ id: report.id, resolved: !fixed }),
            }).catch(() => null);
            if (response?.ok) load(); else button.disabled = false;
        });
        list.append(el("li", { className: "report-item" + (fixed ? " is-fixed" : "") },
            el("h3", {}, ownPage ? el("a", { href: report.page_url, target: "_blank", rel: "noopener", textContent: report.page_title }) : report.page_title),
            button,
            el("p", { className: "report-meta" },
                el("span", { className: "report-reason", textContent: report.reason }),
                `${reporterName(report.reporter)} · ${ago(report.created_at)}${fixed ? " · fixed " + ago(report.resolved_at) : ""}`),
            report.note ? el("p", { className: "report-note", textContent: report.note }) : null,
            debugLink(report),
        ));
    }
    body.replaceChildren(list);
}

showResolved.addEventListener("change", load);
document.getElementById("reports-refresh").addEventListener("click", load);
document.querySelector('[data-tab="reports"]').addEventListener("click", load);
load();
