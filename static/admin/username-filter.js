// The username filter's word lists (src/username-filter.ts) and the existing accounts they catch.
const form = document.getElementById("name-filter-form");
const blocked = document.getElementById("name-filter-blocked");
const allowed = document.getElementById("name-filter-allowed");
const status = document.getElementById("name-filter-status");
const matches = document.getElementById("name-filter-matches");
const details = document.getElementById("name-filter");
// Off until the lists have loaded: saving empty boxes would wipe both lists.
const save = form.querySelector('[type="submit"]');
let loads = 0;

const lines = text => text.split("\n").map(line => line.trim()).filter(Boolean);

function render(data) {
    blocked.value = data.blocked.join("\n");
    allowed.value = data.allowed.join("\n");
    matches.replaceChildren(...(data.matches.length ? data.matches.map(match => {
        const item = document.createElement("li");
        item.dataset.exact = "";
        item.textContent = `${match.username} (matches "${match.word}")`;
        return item;
    }) : [Object.assign(document.createElement("li"), { className: "in-empty", textContent: "None." })]));
    status.textContent = data.rejected?.length ? `Left out (couldn't read): ${data.rejected.join(", ")}` : "";
}

async function load() {
    const request = ++loads;
    save.disabled = true;
    const response = await fetch("/api/admin-username-filter", { cache: "no-store" }).catch(() => null);
    const data = response?.ok ? await response.json().catch(() => null) : null;
    if (request !== loads) return;
    if (!Array.isArray(data?.blocked) || !Array.isArray(data.allowed)) { status.textContent = "The filter lists couldn't load."; return; }
    render(data);
    save.disabled = false;
}

details.addEventListener("toggle", () => { if (details.open) load(); });
form.addEventListener("submit", async event => {
    event.preventDefault();
    status.textContent = "Saving…";
    const response = await fetch("/api/admin-username-filter", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ blocked: lines(blocked.value), allowed: lines(allowed.value) }),
    }).catch(() => null);
    const data = await response?.json().catch(() => null);
    if (!response?.ok || !data) { status.textContent = data?.error || "Saving failed."; return; }
    render(data);
    if (!data.rejected?.length) status.textContent = "Saved.";
});
