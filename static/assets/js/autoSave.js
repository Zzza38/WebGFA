import { backupItemCount, captureGameData, saveGameBackup } from "./save-storage.js";

async function fetchUsername() {
    try {
        const response = await fetch("/api/get-user");
        if (!response.ok) return null;
        const data = await response.json();
        return data.user;
    } catch (error) {
        console.error("Error fetching username:", error);
        return null;
    }
}

(async () => {
    // Leave the account backup alone while the manager is open for a restore.
    if (document.getElementById("backup-manager")) return;

    const username = await fetchUsername();
    if (username === "guest") {
        console.warn("Cannot save data for guest user");
        return;
    }
    if (!username) return;

    let saving = false;
    setInterval(async () => {
        if (saving) return;
        saving = true;
        try {
            const data = await captureGameData();
            if (backupItemCount(data)) await saveGameBackup(data);
        } catch (error) {
            console.error("Failed to save data:", error);
        } finally {
            saving = false;
        }
    }, 60_000);
})();
