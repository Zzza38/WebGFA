import { backupItemCount, captureGameData, readGameBackup, restoreGameBackup, saveGameBackup } from "/assets/js/save-storage.js";

const localSummary = document.getElementById("local-summary");
const backupSummary = document.getElementById("backup-summary");
const backupDetail = document.getElementById("backup-detail");
const backupButton = document.getElementById("back-up");
const restoreButton = document.getElementById("restore");
const loginLink = document.getElementById("backup-login");
const retryButton = document.getElementById("backup-retry");
const status = document.getElementById("backup-status");
const dialog = document.getElementById("backup-confirmation");

const formatDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
let snapshot = readGameBackup(null);
let account;
let busy = false;
let pendingAction;

function describe(count) {
    return count === 1 ? "1 save entry" : `${count} save entries`;
}

function showStatus(message, isError = false) {
    status.textContent = message;
    status.classList.toggle("backup-error", isError);
}

let localCount = null;
let scanId = 0;
async function refreshLocalCount() {
    const id = ++scanId;
    let count = null;
    try {
        count = backupItemCount(await captureGameData());
    } catch (error) {
        if (id === scanId) showStatus(error.message || "Couldn’t read browser storage.", true);
    }
    if (id === scanId) {
        localCount = count;
        render();
    }
}

function render() {
    const backupCount = backupItemCount(snapshot);
    localSummary.textContent = localCount === null ? "Storage unavailable" :
        localCount ? describe(localCount) : "No saves found";
    backupSummary.textContent = account === "guest" ? "Log in to use backups" :
        !account ? (busy ? "Checking for a backup…" : "Backup unavailable") :
        backupCount ? describe(backupCount) : "No backup yet";

    const savedAt = Date.parse(snapshot.savedAt);
    backupDetail.textContent = Number.isFinite(savedAt)
        ? `Last backed up ${formatDate.format(savedAt)}.`
        : "Restore copies the account backup into this browser.";

    const canUseBackup = !busy && Boolean(account) && account !== "guest";
    backupButton.disabled = !canUseBackup || !localCount;
    restoreButton.disabled = !canUseBackup || !backupCount || localCount === null;
    loginLink.hidden = account !== "guest";
}

async function loadBackup() {
    busy = true;
    account = undefined;
    retryButton.hidden = true;
    showStatus("");
    render();

    try {
        const session = await fetch("/api/get-user");
        if (!session.ok) throw new Error();
        const { user } = await session.json();
        if (typeof user !== "string" || !user) throw new Error();
        if (user === "guest") {
            account = user;
            showStatus("Guest saves stay in this browser. Log in to back them up.");
            return;
        }

        const response = await fetch("/api/get-save");
        if (!response.ok) throw new Error();
        const { data } = await response.json();
        snapshot = readGameBackup(data);
        account = user;
    } catch {
        retryButton.hidden = false;
        showStatus("Couldn’t check your account backup. Try again.", true);
    } finally {
        busy = false;
        render();
    }
}

async function backUp() {
    busy = true;
    showStatus("Backing up…");
    render();
    try {
        const data = await captureGameData();
        localCount = backupItemCount(data);
        if (!backupItemCount(data)) {
            showStatus("There are no saves to back up.");
            return;
        }
        snapshot = await saveGameBackup(data);
        showStatus("Your game saves are backed up.");
    } catch (error) {
        showStatus(error.message || "Couldn’t save your backup. Try again.", true);
    } finally {
        busy = false;
        render();
    }
}

async function restore() {
    busy = true;
    render();
    try {
        await restoreGameBackup(snapshot);
        showStatus("Backup restored. Reopen any running games to load their restored saves.");
    } catch (error) {
        showStatus(error.message || "Couldn’t restore the backup.", true);
    } finally {
        await refreshLocalCount();
        busy = false;
        render();
    }
}

function confirmAction(title, detail, label, action) {
    document.getElementById("confirmation-title").textContent = title;
    document.getElementById("confirmation-detail").textContent = detail;
    document.getElementById("confirmation-action").textContent = label;
    pendingAction = action;
    dialog.returnValue = "";
    dialog.showModal();
}

backupButton.addEventListener("click", () => {
    if (!backupItemCount(snapshot)) {
        backUp();
        return;
    }
    confirmAction("Replace your account backup?", "The saves in this browser will replace the backup stored in your account.",
        "Replace backup", backUp);
});
restoreButton.addEventListener("click", () => {
    confirmAction("Restore your account backup?", "Matching saves on this device will be overwritten. Other saves in this browser stay as they are.",
        "Restore backup", restore);
});
dialog.addEventListener("close", () => {
    const action = pendingAction;
    pendingAction = undefined;
    if (dialog.returnValue === "confirm") action?.();
});
retryButton.addEventListener("click", loadBackup);
window.addEventListener("storage", refreshLocalCount);
window.addEventListener("focus", refreshLocalCount);
refreshLocalCount();
loadBackup();
