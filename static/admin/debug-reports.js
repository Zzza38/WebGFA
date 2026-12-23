import { openModal } from './main.js';
import { labelRows } from './tables.js';

const api = "/api/admin/debug-reports";
const body = document.getElementById("debug-reports-body");
const modal = document.getElementById("debug-report-modal");
const title = document.getElementById("debug-report-title");
const status = document.getElementById("debug-report-status");
const area = document.getElementById("debug-report-text");
let activeList;
let activeView;

function el(tag, props = {}, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
}

function showStatus(message) {
    body.replaceChildren(el("tr", {}, el("td", { colSpan: 4, className: "in-empty", textContent: message })));
}

async function view(id) {
    activeView?.abort();
    const controller = activeView = new AbortController();
    area.hidden = true;
    area.value = "";
    title.textContent = "Debug report " + id;
    status.hidden = false;
    status.textContent = "Loading…";
    openModal(modal.id);
    try {
        const response = await fetch(`${api}/${id}`, { cache: "no-store", signal: controller.signal });
        if (!response.ok) throw new Error();
        const text = await response.text();
        if (controller.signal.aborted) return;
        area.value = text;
        area.hidden = false;
        status.hidden = true;
        area.focus();
    } catch {
        if (!controller.signal.aborted) status.textContent = "Couldn't load that report.";
    }
}

// The Reports tab opens a game report's debug report here.
window.viewDebugReport = id => /^[a-f0-9]{10}$/.test(id) ? view(id) : undefined;

async function deleteReport(id, button) {
    const confirmed = await window.adminDialog({
        title: "Delete debug report?",
        message: `Report ${id} will be deleted.`,
        confirmLabel: "Delete",
        danger: true,
    });
    if (!confirmed) return;
    button.disabled = true;
    const response = await fetch(`${api}/${id}`, { method: "DELETE" }).catch(() => null);
    if (response?.ok || response?.status === 404) {
        await load();
    } else {
        button.disabled = false;
        await window.adminDialog({ title: "Couldn't delete report", cancel: false });
    }
}

async function load() {
    activeList?.abort();
    const controller = activeList = new AbortController();
    try {
        const response = await fetch(api, { cache: "no-store", signal: controller.signal });
        if (!response.ok) throw new Error();
        const { reports } = await response.json();
        if (controller.signal.aborted) return;
        if (!reports.length) return showStatus("No debug reports yet.");
        body.replaceChildren(...reports.map(report => {
            const viewButton = el("button", { type: "button", className: "small-btn", textContent: "View" });
            viewButton.addEventListener("click", () => view(report.id));
            const download = el("a", {
                className: "small-btn", textContent: "Download", href: `${api}/${report.id}?download=1`,
                download: `webgfa-debug-${report.id}.txt`,
            });
            const remove = el("button", { type: "button", className: "danger-btn", textContent: "Delete" });
            remove.addEventListener("click", () => deleteReport(report.id, remove));
            return el("tr", {},
                el("td", { textContent: report.id }),
                el("td", { textContent: new Date(report.created_at).toLocaleString() }),
                el("td", { textContent: report.username + (report.game_report_id ? ` · game report #${report.game_report_id}` : "") }),
                el("td", {}, el("div", { className: "row-actions" }, viewButton, download, remove)),
            );
        }));
        labelRows(body);
    } catch {
        if (!controller.signal.aborted) showStatus("Couldn't load reports. Use Refresh to try again.");
    }
}

modal.addEventListener("modal-close", () => {
    activeView?.abort();
    area.value = "";
});
document.getElementById("debug-reports-refresh").addEventListener("click", load);
document.querySelector('[data-tab="debug-reports"]').addEventListener("click", load);
