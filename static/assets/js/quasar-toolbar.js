// Quasar owns enrollment, school time and reminder preferences. Only the toolbar's
// signed-in workspace can send a write. Never store a schedule or a draft on disk.
const endpoint = "/tools/quasar/api/toolbar";
const catchUp = 5 * 60_000;
const seenHere = new Set();

// A pupil may have several different games open. Serialize the dedupe check between
// those tabs. Store only opaque task ids and reminder timestamps, pruning on the next claim.
async function claimReminder(accountId, task, now, current) {
    const key = "webgfa-quasar-reminders:" + accountId;
    const mark = task.id + ":" + task.reminderAt;
    const claim = () => {
        if (!current() || seenHere.has(key + mark)) return false;
        let seen = {};
        try { seen = JSON.parse(localStorage.getItem(key) || "{}") || {}; } catch { /* private browsing */ }
        if (Object.hasOwn(seen, mark)) return false;
        const recent = Object.entries(seen).filter(([, time]) => time >= now - catchUp);
        recent.push([mark, Date.parse(task.reminderAt)]);
        try { localStorage.setItem(key, JSON.stringify(Object.fromEntries(recent))); }
        catch { seenHere.add(key + mark); }
        return true;
    };
    try { return navigator.locks ? await navigator.locks.request(key, claim) : claim(); }
    catch { return claim(); }
}

async function request(body, summary) {
    const response = await fetch(endpoint + (summary ? "?summary=1" : ""), {
        cache: "no-store", credentials: "same-origin", redirect: "error", signal: AbortSignal.timeout(12000),
        ...(body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
        if (!body && response.status === 403 && ["guest", "setup"].includes(data?.status)) return { status: data.status };
        const message = response.status === 403 ? "Quasar denied access to this account." :
            typeof data?.error === "string" ? data.error : "Quasar returned HTTP " + response.status + ".";
        throw Object.assign(new Error(message), { status: response.status });
    }
    if (!["guest", "setup", "suspended", "ready"].includes(data?.status) ||
        (data.status === "ready" && (!data.accountId || !Array.isArray(data.tasks)))) {
        throw new Error("Invalid Quasar response");
    }
    return data;
}

export function createQuasarController({ frame, openQuasar }) {
    const listeners = new Set();
    const lifetime = new AbortController();
    const options = { signal: lifetime.signal };
    let snapshot = { status: "loading" };
    let username = document.querySelector?.('meta[name="webgfa-user"]')?.content;
    let opened = false;
    let sequence = 0;
    let saving = false;
    let checkAfterSave = false;
    let pending;
    let refreshTimer, reminderTimer;
    let reminder = null;
    let receivedAt = 0;

    const visible = () => !document.hidden && !document.fullscreenElement && !lifetime.signal.aborted;
    function emit() {
        for (const listener of listeners) listener({ ...snapshot, receivedAt, reminder });
    }
    function dismissReminder() {
        clearTimeout(reminderTimer);
        if (!reminder) return;
        reminder = null;
        emit();
        if (visible() && snapshot.status === "ready") showDue(snapshot);
    }

    // Only a fresh snapshot may trigger a reminder. A changed due date, completion,
    // logout or disabled reminder therefore takes effect before a toast can appear.
    async function showDue(data) {
        const now = Date.parse(data.serverTime) + Date.now() - receivedAt;
        const current = () => visible() && data === snapshot && !reminder;
        for (const task of data.tasks) {
            const at = Date.parse(task.reminderAt);
            if (task.completed || !(at <= now && at >= now - catchUp)) continue;
            if (await claimReminder(data.accountId, task, now, current) && current()) {
                reminder = task;
                emit();
                reminderTimer = setTimeout(dismissReminder, 4700);
                return;
            }
        }
    }

    function schedule() {
        clearTimeout(refreshTimer);
        if (!visible() || saving || snapshot.status === "loading") return;
        if (!opened && snapshot.status !== "ready" && snapshot.status !== "error") return;
        let delay = opened ? 30_000 : 120_000;
        if (snapshot.status === "ready") {
            const now = Date.parse(snapshot.serverTime) + Date.now() - receivedAt;
            for (const task of snapshot.tasks) {
                const until = Date.parse(task.reminderAt) - now;
                if (!task.completed && until > 0) delay = Math.min(delay, Math.max(1000, until));
            }
        }
        refreshTimer = setTimeout(refresh, delay);
    }

    function publish(data) {
        if (data.status === "guest") username = "guest";
        else if (data.webgfaUsername) username = data.webgfaUsername;
        if (reminder && (snapshot.accountId !== data.accountId || !data.tasks?.some(task =>
            task.id === reminder.id && task.reminderAt === reminder.reminderAt && !task.completed))) {
            clearTimeout(reminderTimer);
            reminder = null;
        }
        if (snapshot.accountId !== data.accountId) pending = null;
        snapshot = data;
        receivedAt = Date.now();
        emit();
        schedule();
        if (!reminder && data.status === "ready" && visible()) showDue(data);
    }

    async function refresh() {
        if (!visible() || saving) return;
        const ticket = ++sequence;
        clearTimeout(refreshTimer);
        try {
            const data = await request(null, !opened);
            if (ticket === sequence) publish(data);
        } catch (error) {
            if (ticket !== sequence) return;
            if (error.status === 401) publish({ status: "guest" });
            else if (error.status === 403) publish({ status: "error", message: error.message });
            else publish({ status: "error", accountId: snapshot.accountId,
                message: error.status ? error.message : "Couldn't reach Quasar. Try again." });
        }
    }

    // Hide private UI while rechecking. Preserve the unsent form and retry key in memory
    // only for the same account. A confirmed switch invalidates even an in-flight write.
    function revalidate(changed = false) {
        if (changed) {
            saving = false;
            checkAfterSave = false;
        }
        if (saving) checkAfterSave = true;
        else ++sequence;
        publish({ status: "loading", accountId: changed ? undefined : snapshot.accountId });
        refresh();
    }

    async function save(fields) {
        if (!opened || !visible() || snapshot.status !== "ready" || saving) throw new Error("Wait for Quasar to finish loading.");
        const { id, version, completed } = fields;
        const body = { accountId: snapshot.accountId, action: id ? "edit" : "add" };
        if (id) Object.assign(body, { id, version });
        if (id && typeof completed === "boolean") {
            body.action = "complete";
            body.completed = completed;
        } else {
            for (const name of ["title", "classId", "dueDate", "dueTime", "notes"]) {
                if (fields[name] !== undefined) body[name] = fields[name];
            }
        }
        // A response can be lost after Quasar committed the write. A repeated save with
        // the same fields reuses the mutation id, including for a brand new task.
        const key = JSON.stringify(body);
        if (pending?.key !== key) pending = { key, id: crypto.randomUUID() };
        body.mutationId = pending.id;
        const ticket = ++sequence;
        saving = true;
        clearTimeout(refreshTimer);
        try {
            const data = await request(body, false);
            if (ticket !== sequence) return;
            pending = null;
            saving = false;
            if (checkAfterSave) {
                checkAfterSave = false;
                refresh();
            } else publish(data);
        } catch (error) {
            if (ticket !== sequence) return;
            saving = false;
            if (checkAfterSave || [401, 403, 409].includes(error.status)) {
                checkAfterSave = false;
                revalidate(error.status === 401);
            } else schedule();
            throw Object.assign(new Error(error.status ? error.message : "Couldn't confirm the save. Try again."), { status: error.status });
        }
    }

    frame.addEventListener("load", () => {
        const page = frame.contentDocument;
        const user = page?.querySelector('meta[name="webgfa-user"]')?.content;
        // Keep this comparison valid even while a slow recheck has hidden the previous profile.
        if (!user || user !== username) revalidate(Boolean(user));
    }, options);
    window.addEventListener("storage", event => {
        if (event.key === null || event.key === "webgfa-signed-in") revalidate(event.newValue === null);
    }, options);
    document.addEventListener("visibilitychange", () => revalidate(), options);
    document.addEventListener("fullscreenchange", () => revalidate(), options);
    window.addEventListener("pageshow", event => { if (event.persisted) revalidate(); }, options);
    window.addEventListener("online", refresh, options);

    return {
        subscribe(listener) {
            listeners.add(listener);
            listener({ ...snapshot, receivedAt, reminder });
            if (listeners.size === 1) refresh();
            return () => listeners.delete(listener);
        },
        setOpen(value) {
            if (value === opened) return;
            opened = value;
            if (opened && !saving) {
                // Never show a previous account's data or the reduced reminder snapshot.
                revalidate();
            } else schedule();
        },
        save, refresh, dismissReminder, openQuasar,
        destroy() {
            ++sequence;
            lifetime.abort();
            clearTimeout(refreshTimer);
            clearTimeout(reminderTimer);
            listeners.clear();
        },
    };
}
