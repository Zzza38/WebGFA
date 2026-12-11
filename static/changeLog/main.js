const historyContainer = document.getElementById("releases");
const formatDate = new Intl.DateTimeFormat(undefined, {
    year: "numeric", month: "short", day: "numeric", timeZone: "UTC"
});

async function displayReleases() {
    const releasesUrl = document.querySelector('meta[name="webgfa-releases"]')?.content || "releases.json";
    const response = await fetch(releasesUrl);
    if (!response.ok) throw new Error("Could not load release history");
    const releases = await response.json();
    const fragment = document.createDocumentFragment();

    for (const release of releases) {
        const entry = document.createElement("section");
        entry.className = "release";
        const header = document.createElement("header");
        const title = document.createElement("h2");
        title.textContent = "v" + release.version;
        header.append(title);

        // Everything listed here is already live, so every entry shows its date. The date links to the commit when
        // the entry has one (entries are written in the same commit, which can't contain its own hash).
        const date = document.createElement("time");
        date.dateTime = release.date;
        date.textContent = formatDate.format(new Date(release.date + "T00:00:00Z"));
        if (release.commit) {
            const link = document.createElement("a");
            link.href = "https://github.com/Zzza38/WebGFA/commit/" + release.commit;
            link.append(date);
            header.append(link);
        } else {
            header.append(date);
        }

        entry.append(header);
        for (const text of release.notes ?? [release.note]) {
            const note = document.createElement("p");
            note.textContent = text;
            entry.append(note);
        }
        fragment.append(entry);
    }

    historyContainer.replaceChildren(fragment);
}

displayReleases().catch(() => {
    historyContainer.querySelector("p").textContent = "Release history couldn't load. Refresh the page to try again.";
}).finally(() => historyContainer.setAttribute("aria-busy", "false"));
