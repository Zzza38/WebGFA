const storageKey = "webgfa.taste.visit";
let pageVisit;

export function newVisitId() {
    if (globalThis.crypto.randomUUID) return globalThis.crypto.randomUUID();
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = bytes[6] & 15 | 64;
    bytes[8] = bytes[8] & 63 | 128;
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

export function getTasteVisit() {
    if (pageVisit) return pageVisit;
    try {
        // A cloaked window stays alive as its WebGFA frame navigates. A new popup starts a new visit.
        if (window !== window.top && window.frameElement?.id === "webgfa-page" &&
            (window.parent.location.href === "about:blank" || window.parent.location.pathname === "/toolbar.html")) {
            pageVisit = window.parent.webgfaTasteVisit ??= newVisitId();
            return pageVisit;
        }
        const navType = performance.getEntriesByType("navigation")[0]?.type;
        const internal = document.referrer && new URL(document.referrer).origin === location.origin;
        const previous = sessionStorage.getItem(storageKey);
        pageVisit = previous && (internal || navType === "reload" || navType === "back_forward") ? previous : newVisitId();
        sessionStorage.setItem(storageKey, pageVisit);
    } catch {
        pageVisit = newVisitId();
    }
    return pageVisit;
}
