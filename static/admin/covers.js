// Game covers for the admin tables: a Map of game name to image URL, from the artwork bundle the catalog also uses.
let covers;

export function loadCovers() {
    covers ??= (async () => {
        const map = new Map();
        const url = document.querySelector('meta[name="webgfa-artwork"]')?.content || "/api/artwork";
        const response = await fetch(url).catch(() => null);
        const data = response?.ok ? await response.json().catch(() => null) : null;
        for (const [name, src] of Object.entries(data?.game ?? {})) {
            map.set(name, /^(?:https?:|\/)/i.test(src) ? src : (data.cdnPrefix ?? "") + src);
        }
        // Without covers the tables still work. Try again the next time one opens.
        if (!data) covers = undefined;
        return map;
    })();
    return covers;
}
