// The site still uses the account-aware catalog online. This copy contains only public entries.
let publicCatalog;
export async function loadCatalog(kind, endpoint) {
    if (endpoint) {
        try {
            const response = await fetch(endpoint);
            if (response.ok) return await response.json();
        } catch { /* The public catalog can still be available offline. */ }
    }
    publicCatalog ??= fetch(new URL("../json/public-catalog.json", import.meta.url))
        .then(response => {
            if (!response.ok) throw new Error("The public catalog is unavailable");
            return response.json();
        }).catch(error => {
            publicCatalog = undefined;
            throw error;
        });
    return (await publicCatalog)[kind];
}
