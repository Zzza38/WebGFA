import { captureGameDatabases, databaseItemCount, readGameDatabases, restoreGameDatabases } from "./game-idb.js";

const siteKeys = new Set([
    "username", "hasEmail", "premCount", "loggedIn", "nameAB", "icoAB", "webgfa-recent-openings",
]);

function isGameStorageKey(key) {
    return !siteKeys.has(key) && !/^webgpt-|^webgfa-/i.test(key) && !key.startsWith("gameLinks-") && !key.startsWith("cus-");
}

function isGameCookie(key, value) {
    return key !== "uid" && /^[!#$%&'*+\-.^_`|~\w]+$/.test(key) && !/[;\r\n]/.test(value);
}

export function readGameBackup(value) {
    if (typeof value === "string") {
        try {
            value = JSON.parse(value);
        } catch {
            value = null;
        }
    }
    const stringEntries = data => data && typeof data === "object" && !Array.isArray(data)
        ? Object.entries(data).filter(([, entry]) => typeof entry === "string")
        : [];
    return {
        cookies: Object.fromEntries(stringEntries(value?.cookies).filter(([key, entry]) => isGameCookie(key, entry))),
        localStorage: Object.fromEntries(stringEntries(value?.localStorage).filter(([key]) => isGameStorageKey(key))),
        databases: readGameDatabases(value?.databases),
        savedAt: typeof value?.savedAt === "string" ? value.savedAt : null,
    };
}

export async function captureGameData() {
    const cookies = document.cookie.split(/;\s*/).flatMap(cookie => {
        const separator = cookie.indexOf("=");
        return separator < 1 ? [] : [[cookie.slice(0, separator), cookie.slice(separator + 1)]];
    });
    return readGameBackup({
        databases: await captureGameDatabases(),
        cookies: Object.fromEntries(cookies),
        localStorage: Object.fromEntries(Object.keys(localStorage).filter(isGameStorageKey).map(key => [key, localStorage.getItem(key)])),
    });
}

export function backupItemCount(backup) {
    return Object.keys(backup.localStorage).length + Object.keys(backup.cookies).length + databaseItemCount(backup.databases);
}

export async function saveGameBackup(backup) {
    const data = { ...backup, savedAt: new Date().toISOString() };
    const response = await fetch("/api/save-data", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ data }),
    });
    if (response.status === 413) throw new Error("This backup is too large to upload.");
    if (!response.ok) throw new Error("Couldn’t save your backup. Try again.");
    return data;
}

export async function restoreGameBackup(backup) {
    const entries = Object.entries(backup.localStorage);
    const previous = [];
    try {
        for (const [key, value] of entries) {
            const before = localStorage.getItem(key);
            localStorage.setItem(key, value);
            previous.push([key, before]);
        }
        await restoreGameDatabases(backup.databases);
    } catch (error) {
        for (const [key, value] of previous.reverse()) {
            if (value === null) localStorage.removeItem(key);
            else localStorage.setItem(key, value);
        }
        throw error;
    }
    for (const [key, value] of Object.entries(backup.cookies)) {
        document.cookie = `${key}=${value}; path=/`;
    }
}
