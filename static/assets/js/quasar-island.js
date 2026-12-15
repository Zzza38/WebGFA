// Shared by the launcher and the direct toolbar. Only static markup goes into innerHTML.
const logo = `<svg class="q" viewBox="0 0 64 64" aria-hidden="true">
    <g fill="none" stroke="currentColor" stroke-width="8"><circle cx="29" cy="29" r="21"/>
    <path d="M44 44L56 56" stroke-linecap="round"/></g>
    <path d="M29 13Q30 28 45 29Q30 30 29 45Q28 30 13 29Q28 28 29 13" fill="currentColor"/>
</svg>`;
const glyphs = {
    plus: "M12 4v16M4 12h16",
    close: "M6 6l12 12M6 18 18 6",
    check: "M5 12l5 5 9-10",
    edit: "M4 20l1-5L17 3l4 4L9 19zm10-14 4 4",
};
const icon = (name) => `<svg aria-hidden="true" class="i" viewBox="0 0 24 24"><path d="${glyphs[name]}"/></svg>`;

function createPanel() {
    const el = document.createElement("div");
    el.id = "quasar-island";
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-label", "Quasar");
    el.inert = true;
    el.innerHTML = `
        <div class="panel">
            <div class="cap">
                <div class="name">${logo}Quasar</div>
                <button id="quasar-close" class="round" aria-label="Close Quasar" title="Close (Esc)">${icon("close")}</button>
            </div>
            <div class="state">
                <p class="notice" role="status">Loading Quasar…</p>
                <button id="quasar-action" hidden></button>
            </div>
            <div class="blocks" hidden>
                <section class="schedule" aria-label="Class schedule">
                    <div class="now">
                        <div><div class="eyebrow"></div><h2></h2><span class="when"></span></div>
                        <div class="clock"><span class="time"></span><small></small></div>
                    </div>
                    <div class="nextline"><small>Next</small><span></span><time></time></div>
                </section>
                <section class="hw">
                    <h3>Homework <span class="count"></span>
                        <button class="round" id="quasar-add" title="New assignment" aria-label="New assignment">${icon("plus")}</button>
                    </h3>
                    <div class="list"></div>
                    <form id="quasar-form" hidden autocomplete="off">
                        <input required name="title" maxlength="300" placeholder="Assignment" aria-label="Assignment">
                        <select name="classId" aria-label="Class"></select>
                        <div class="row">
                            <input type="date" name="due" aria-label="Due date">
                            <input type="time" name="dueTime" aria-label="Due time">
                        </div>
                        <textarea name="notes" rows="2" maxlength="10000" placeholder="Notes" aria-label="Notes"></textarea>
                        <div class="row"><button type="button" class="cancel">Cancel</button>
                            <button class="save" type="submit">Save</button>
                        </div>
                    </form>
                    <p class="notice" role="status" hidden></p>
                </section>
            </div>
        </div>`;
    return el;
}

const clamp = (n) => Math.min(1, Math.max(0, n));
const smooth = (n) => clamp(n) ** 2 * (3 - 2 * clamp(n));
const settle = (n) => 1 - (1 - clamp(n)) ** 3 * (1 + 3 * clamp(n));

// Use the same curve in viewport coordinates for the shell and panel coordinates for the clip.
function draw(t, box, wave, pill, panel) {
    const { anchor, center, origin, left, width, height } = box;
    const drop = smooth(t / 0.38),
        flare = settle((t - 0.24) / 0.76),
        rise = settle((t - 0.305) / 0.695),
        large = smooth((t - 0.23) / 0.34);
    const cx = anchor,
        cy = center,
        rad = 15.75;
    const top = cy + (origin - cy) * drop,
        waist = cy + (top - cy) * 0.62;
    const l = cx - 15.75 + (left - (cx - 15.75)) * flare,
        r = cx + 15.75 + (left + width - cx - 15.75) * flare;
    const h = rad + drop * 17 + (height - 32.75) * rise,
        b = top + h;
    const radius = Math.min((r - l) / 2, h / 2, 16 + 9 * large),
        k = 0.552;
    const neck = rad - drop * 7,
        join = neck + 33 * large;
    const upper = Math.max(0, Math.min(radius, cx - l - neck, r - cx - neck));
    const a = Math.max(l + upper, cx - join),
        z = Math.min(r - upper, cx + join);
    const u = cy - rad,
        v = waist - cy,
        dy = top - waist;
    // prettier-ignore
    const path=[
 'M',cx-rad,cy,
 'C',cx-rad,cy-.552*rad,cx-.552*rad,u,cx,u,
 'C',cx+.552*rad,u,cx+rad,cy-.552*rad,cx+rad,cy,
 'C',cx+rad,cy+.46*v,cx+neck,waist-v*.52,cx+neck,waist,
 'C',cx+neck,waist+dy*.82,cx+neck+(z-cx-neck)*.36,top,z,top,
 'L',r-upper,top,
 'C',r-upper*(1-k),top,r,top+upper*(1-k),r,top+upper,
 'L',r,b-radius,
 'C',r,b-radius*(1-k),r-radius*(1-k),b,r-radius,b,
 'L',l+radius,b,
 'C',l+radius*(1-k),b,l,b-radius*(1-k),l,b-radius,
 'L',l,top+upper,
 'C',l,top+upper*(1-k),l+upper*(1-k),top,l+upper,top,
 'L',a,top,
 'C',a+(cx-neck-a)*.64,top,cx-neck,waist+dy*.82,cx-neck,waist,
 'C',cx-neck,waist-v*.52,cx-rad,cy+.46*v,cx-rad,cy,'Z'];
    wave.setAttribute("d", path.join(" "));
    const grow = smooth(t / 0.18);
    wave.setAttribute(
        "transform",
        "translate(" + cx + " " + cy + ") scale(" + grow + ") translate(" + -cx + " " + -cy + ")",
    );
    let axis = 0;
    const local = path.map((n) => (typeof n === "number" ? n - (axis++ % 2 ? origin : left) : n));
    pill.style.clipPath = t <= 0.18 ? "inset(50%)" : 'path("' + local.join(" ") + '")';
    const reveal = smooth((t - 0.48) / 0.35);

    panel.style.transform = "translateY(" + -7 * (1 - reveal) + "px) scale(" + (0.92 + 0.08 * reveal) + ")";
}

function mountMotion(trigger, island, panel, signal) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const wave = document.createElementNS(svg.namespaceURI, "path");
    svg.id = "quasar-wave";
    svg.setAttribute("aria-hidden", "true");
    wave.setAttribute("fill", "#08080c");
    svg.append(wave);
    trigger.before(svg);
    const bridge = document.createElement("div");
    bridge.id = "quasar-neck";
    bridge.hidden = true;
    document.body.append(bridge);

    const reduce = matchMedia("(prefers-reduced-motion: reduce)");
    let target = 0,
        phase = 0,
        frame = 0,
        last = 0,
        box;

    function paint() {
        draw(phase, box, wave, island, panel);
        island.style.pointerEvents = target ? "auto" : "none";
        svg.style.display = phase ? "block" : "none";
        island.style.visibility = phase || target ? "visible" : "hidden";
    }

    function measure() {
        const rect = trigger.getBoundingClientRect();
        const center = rect.top + rect.height / 2;
        const anchor = rect.left + rect.width / 2;
        const origin = Math.round(trigger.closest("nav").getBoundingClientRect().bottom + 11);
        const width = Math.min(innerWidth - 16, 525);
        const left = Math.max(8, Math.min(innerWidth - width - 8, anchor - width / 2));
        Object.assign(bridge.style, {
            left: anchor - 29 + "px",
            top: rect.bottom + "px",
            height: Math.max(0, origin - rect.bottom + 24) + "px",
        });
        Object.assign(island.style, { top: origin + "px", left: left + "px", width: width + "px" });
        island.style.setProperty("--anchor", anchor - left + "px");
        island.style.setProperty("--available", Math.max(0, innerHeight - origin - 8) + "px");
        box = { anchor, center, origin, width, left, height: panel.offsetHeight };
        paint();
    }

    function step(now) {
        const elapsed = Math.max(0, now - last);
        last = now;
        phase = reduce.matches ? target : clamp(phase + elapsed / (target ? 460 : -(500 / 1.5)));
        paint();
        frame = phase === target ? 0 : requestAnimationFrame(step);
    }

    const observer = new ResizeObserver(measure);
    for (const element of [panel, trigger, trigger.closest("nav"), document.querySelector(".toolbar .search")]) {
        if (element) observer.observe(element);
    }
    window.addEventListener("resize", measure, { signal });
    signal.addEventListener("abort", () => {
        observer.disconnect();
        cancelAnimationFrame(frame);
        bridge.remove();
        svg.remove();
    });
    measure();
    return {
        bridge,
        set(open) {
            target = Number(open);
            bridge.hidden = !open;
            measure();
            if (!frame) {
                last = performance.now();
                frame = requestAnimationFrame(step);
            }
        },
    };
}

function byHomeworkPriority(a, b, today) {
    if (a.completed !== b.completed) return a.completed ? 1 : -1;
    if (!a.completed && (a.dueDate === today) !== (b.dueDate === today)) return a.dueDate === today ? -1 : 1;
    if (!a.dueDate || !b.dueDate) return Number(!!b.dueDate) - Number(!!a.dueDate);
    return a.dueDate.localeCompare(b.dueDate) || (a.dueTime || "23:59").localeCompare(b.dueTime || "23:59");
}

function dueLabel(task, today) {
    if (task.completed) return "Done";
    if (!task.dueDate) return "";
    const date = Date.parse(task.dueDate);
    const days = (date - Date.parse(today)) / 86400000;
    if (days === 0) return "Today";
    if (days === 1) return "Tomorrow";
    return new Date(date).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric" });
}

function showSchedule(root, data, now) {
    const periods = data.periods || [];
    const current = periods.find((period) => Date.parse(period.startAt) <= now && Date.parse(period.endAt) > now);
    const next =
        periods.find((period) => Date.parse(period.startAt) > now) ||
        (Date.parse(data.nextPeriod?.startAt) > now ? data.nextPeriod : null);
    const between =
        !current &&
        next &&
        periods.some((p) => Date.parse(p.endAt) <= now) &&
        periods.some((p) => p.startAt === next.startAt);
    const isBreak = ["break", "lunch"].includes(current?.kind) || between || current?.name === "Free period";
    const heading = current?.name || (between ? "Break" : periods.length ? "No class now" : "No classes today");
    const text = (selector, value) => {
        const element = root.querySelector(selector);
        if (element.textContent !== value) element.textContent = value;
    };
    text(".eyebrow", isBreak ? "Break" : current?.kind === "other" ? "Now" : current ? "In class" : "Schedule");
    text("h2", heading);
    const room = current?.room;
    const location = room && !/^room\b/i.test(room) ? "Room " + room : room;
    text(".when", [location, current?.label !== heading && current?.label].filter(Boolean).join(" · "));
    const end = current?.endAt || next?.startAt;
    const seconds = Math.ceil((Date.parse(end) - now) / 1000);
    const timed = seconds > 0 && seconds < 86400;
    root.querySelector(".clock").hidden = !timed;
    if (timed) {
        const parts = [Math.floor(seconds / 60) % 60, seconds % 60];
        if (seconds >= 3600) parts.unshift(Math.floor(seconds / 3600));
        text(".time", parts.map((n) => String(n).padStart(2, "0")).join(":"));
        text(".clock small", current || between ? "remaining" : "until class");
    }
    root.querySelector(".nextline").hidden = !next;
    if (next) {
        text(".nextline span", next.name);
        const time = new Date(next.startAt).toLocaleTimeString("en-US", {
            timeZone: data.timeZone,
            hour: "numeric",
            minute: "2-digit",
            weekday: next.date && next.date !== data.today ? "short" : undefined,
        });
        text(".nextline time", time);
    }
}

export function mountQuasarIsland({ trigger, controller, onOpen }) {
    const abort = new AbortController();
    const { signal } = abort;
    trigger.innerHTML = logo;
    trigger.setAttribute("aria-controls", "quasar-island");
    trigger.setAttribute("aria-haspopup", "dialog");
    trigger.setAttribute("aria-expanded", "false");
    const island = createPanel();
    const reminder = document.createElement("div");
    reminder.id = "quasar-reminder";
    reminder.hidden = true;
    reminder.setAttribute("role", "status");
    reminder.innerHTML = `${logo}<div><b></b><small></small></div>
        <button class="round" aria-label="Dismiss reminder">${icon("close")}</button>`;
    reminder.querySelector("button").onclick = () => controller.dismissReminder();
    document.body.append(island, reminder);
    const find = (selector) => island.querySelector(selector);
    const panel = find(".panel");
    const fallback = find(".schedule");
    let card, connected, retire;
    function removeCard() {
        clearTimeout(retire);
        card?.remove();
        card = null;
        connected = false;
        fallback.hidden = false;
    }

    function sendBlock() {
        if (!open || !connected || !snapshot.block) return;
        // The frame can take a few seconds to load. Advance the clock from receipt.
        const serverTime = new Date(Date.parse(snapshot.serverTime) + Date.now() - savedAt).toISOString();
        card.contentWindow.postMessage({
            type: "quasar:block-data", block: { ...snapshot.block, serverTime },
        }, location.origin);
    }

    function updateCard() {
        if (!open || !snapshot.block) return removeCard();
        if (!card) {
            card = document.createElement("iframe");
            card.title = "Quasar class schedule";
            card.className = "quasar-block";
            card.src = "/tools/quasar/toolbar-block";
            fallback.after(card);
        } else sendBlock();
    }

    window.addEventListener("message", (event) => {
        if (!open || !card || event.origin !== location.origin || event.source !== card.contentWindow) return;
        const { type, height } = event.data || {};
        if (type === "quasar:block-ready") {
            connected = true;
            sendBlock();
        } else if (type === "quasar:block-height" && connected && Number.isFinite(height) && height > 0) {
            card.style.height = Math.min(4096, Math.ceil(height)) + "px";
            card.classList.add("loaded");
            fallback.hidden = true;
        } else if (type === "quasar:block-close") close(true);
        else if (type === "quasar:block-open") {
            close();
            controller.openQuasar();
        }
    }, { signal });
    signal.addEventListener("abort", removeCard);
    const motion = mountMotion(trigger, island, panel, signal);
    const form = find("form");
    const fields = form.elements;
    const add = find("#quasar-add");
    const list = find(".list");
    const notice = find(".hw .notice");
    const action = find("#quasar-action");
    const closeButton = find("#quasar-close");
    let open = false,
        held = false,
        leaveTimer,
        tickTimer,
        editing = null;
    let snapshot = { status: "loading" },
        savedAt = 0,
        activeSave = null;

    let renderedMinute, renderedDate;
    function tick(redraw = false) {
        if (!open || snapshot.status !== "ready") return;
        const now = (Date.parse(snapshot.serverTime) || savedAt) + Date.now() - savedAt;
        if (!fallback.hidden) showSchedule(island, snapshot, now);
        const minute = Math.floor(now / 60000);
        if (!redraw && renderedMinute === minute) return;
        renderedMinute = minute;
        // Match Quasar's school date and minute even between polls or across midnight.
        const clock = new Intl.DateTimeFormat("en-US", {
            timeZone: snapshot.timeZone, year: "numeric", month: "2-digit", day: "2-digit",
            hour: "2-digit", minute: "2-digit", hourCycle: "h23",
        });
        const parts = Object.fromEntries(clock.formatToParts(now).map(part => [part.type, part.value]));
        const today = [parts.year, parts.month, parts.day].join("-");
        renderList(today, parts.hour + ":" + parts.minute);
        if (renderedDate !== today) list.scrollTop = 0;
        renderedDate = today;
        if (activeSave) setBusy(true);
    }

    function message(value) {
        notice.textContent = value;
        notice.hidden = !value;
    }

    function finishEdit() {
        editing = null;
        form.reset();
        form.hidden = true;
        list.hidden = false;
        add.hidden = false;
        message("");
    }

    function close(restore = false) {
        clearTimeout(leaveTimer);
        if (!open) return;
        held = open = false;
        clearInterval(tickTimer);
        // Keep the card in place through the closing animation.
        retire = setTimeout(removeCard, 380);
        island.inert = true;
        trigger.setAttribute("aria-expanded", "false");
        motion.set(false);
        controller.setOpen(false);
        if (restore === true) trigger.focus({ preventScroll: true });
    }

    function show() {
        clearTimeout(leaveTimer);
        if (open) return;
        removeCard();
        list.scrollTop = panel.scrollTop = 0;
        onOpen?.();
        open = true;
        trigger.setAttribute("aria-expanded", "true");
        island.inert = false;
        controller.setOpen(true);
        tick();
        tickTimer = setInterval(tick, 1000);
        motion.set(true);
    }

    function edit(task = null) {
        if (activeSave) return;
        held = true;
        editing = task;
        fields.title.value = task?.title || "";
        fields.notes.value = task?.notes || "";
        fields.due.value = task?.dueDate || "";
        fields.dueTime.value = task?.dueTime || "";
        fields.classId.replaceChildren(new Option("No class", ""));
        for (const item of snapshot.classes || []) fields.classId.add(new Option(item.name, item.id));
        if (
            task?.classId &&
            !Array.from(fields.classId.options).some((item) => item.value === String(task.classId))
        ) {
            fields.classId.add(new Option(task.className || "Current class", task.classId));
        }
        fields.classId.value = task?.classId || "";
        message("");
        add.hidden = list.hidden = true;
        form.hidden = false;
        fields.title.focus();
    }

    async function save(changes) {
        if (activeSave) return;
        const request = (activeSave = {});
        const focused = document.activeElement;
        const rowId = focused?.closest(".todo")?.dataset.id;
        message("");
        setBusy(true);
        try {
            await controller.save(changes);
            if (activeSave !== request) return;
            if (!form.hidden) {
                finishEdit();
                if (open) {
                    add.disabled = false;
                    add.focus();
                }
            }
            list.scrollTop = 0;
        } catch (error) {
            if (activeSave === request) message(error.message || "Couldn’t save your assignment. Try again.");
        } finally {
            if (activeSave === request) {
                activeSave = null;
                setBusy(false);
                if (open && document.activeElement === document.body) {
                    const row = rowId && Array.from(list.children).find(item => item.dataset.id === rowId);
                    // Checking a task moves it below pending work. Keep keyboard focus visible.
                    const visibleRow = row && row.getBoundingClientRect().bottom <= list.getBoundingClientRect().bottom
                        ? row : list.firstElementChild;
                    const target = rowId ? visibleRow?.querySelector(".check") || add : focused;
                    target?.focus({ preventScroll: true });
                }
            }
        }
    }

    function setBusy(value) {
        for (const item of island.querySelectorAll(".hw button, input, textarea, select")) item.disabled = value;
    }

    function renderList(schoolDate, nowTime) {
        const tasks = [...(snapshot.tasks || [])].sort((a, b) => byHomeworkPriority(a, b, schoolDate));
        const focused = document.activeElement || document.body;
        const row = focused.closest(".todo");
        const focusClass = focused.classList[0];
        find(".count").textContent = tasks.filter((t) => !t.completed).length;
        const rows = tasks.map((task, index) => {
            const item = document.createElement("div");
            item.className = "todo" + (task.completed ? " done" : "");
            item.dataset.id = task.id;
            item.style.setProperty("--subject", index % 2 ? "#9d96ff" : "#b7afff");
            item.innerHTML = `
                <button class="check" aria-pressed="${!!task.completed}">${task.completed ? icon("check") : ""}</button>
                <button class="label"><span></span><small></small></button>
                <span class="due"></span><button class="edit">${icon("edit")}</button>`;
            item.querySelector(".label span").textContent = task.title;
            item.querySelector("small").textContent = task.className || "";
            const due = item.querySelector(".due");
            const today = !task.completed && task.dueDate === schoolDate;
            const overdue = !task.completed && task.dueDate && (task.dueDate < schoolDate ||
                (today && task.dueTime && task.dueTime < nowTime));
            due.textContent = (overdue ? "Overdue\n" : "") + dueLabel(task, schoolDate);
            due.classList.toggle("today", today && !overdue);
            due.classList.toggle("overdue", !!overdue);
            due.title = [task.dueDate, task.dueTime].filter(Boolean).join(" ");
            const check = item.querySelector(".check");
            check.setAttribute("aria-label", "Toggle assignment " + task.title);
            check.onclick = () => save({ id: task.id, version: task.version, completed: !task.completed });
            const pencil = item.querySelector(".edit");
            pencil.setAttribute("aria-label", "Edit " + task.title);
            pencil.onclick = item.querySelector(".label").onclick = () => edit(task);
            return item;
        });
        if (!tasks.length) {
            const empty = document.createElement("p");
            empty.className = "notice";
            empty.textContent = "No upcoming homework.";
            rows.push(empty);
        }
        list.replaceChildren(...rows);
        if (row && ["label", "edit", "check"].includes(focusClass)) {
            rows.find((r) => r.dataset.id === row.dataset.id)
                ?.querySelector("." + focusClass)
                ?.focus({ preventScroll: true });
        }
    }

    form.onsubmit = (event) => {
        event.preventDefault();
        const title = fields.title.value.trim();
        if (!title) {
            message("Enter an assignment name.");
            fields.title.focus();
            return;
        }
        if (fields.dueTime.value && !fields.due.value) {
            message("Choose a due date for that time.");
            fields.due.focus();
            return;
        }
        const changes = {
            title,
            classId: fields.classId.value || null,
            dueDate: fields.due.value || null,
            dueTime: fields.dueTime.value || null,
        };
        if (editing) Object.assign(changes, { id: editing.id, version: editing.version });
        if (fields.notes.value || editing?.notes) changes.notes = fields.notes.value;
        save(changes);
    };
    add.onclick = () => edit();
    find(".cancel").onclick = () => {
        finishEdit();
        add.focus();
    };
    closeButton.onclick = () => close(true);

    const states = {
        loading: ["Loading Quasar…"],
        guest: ["Sign in to WebGFA to use Quasar.", "Sign in"],
        setup: ["Finish setting up your schedule in Quasar.", "Open Quasar"],
        suspended: ["This Quasar account is suspended."],
        error: ["Couldn’t load Quasar.", "Try again"],
    };

    const unsubscribe = controller.subscribe((data) => {
        const ready = data.status === "ready";
        const firstLoad = snapshot.status !== "ready";
        const same =
            !!data.accountId &&
            data.accountId === snapshot.accountId &&
            ["ready", "loading", "error"].includes(data.status);
        const redraw = !same || snapshot.tasks !== data.tasks;
        if (!same) {
            removeCard();
            activeSave = null;
            finishEdit();
            fields.classId.replaceChildren();
            list.replaceChildren();
            setBusy(false);
            for (const child of island.querySelectorAll("h2,.when,.time,.nextline span,.nextline time,.count"))
                child.textContent = "";
        }
        if (!same || data.serverTime !== snapshot.serverTime) savedAt = data.receivedAt || Date.now();
        snapshot = data;
        if (ready) updateCard();
        else removeCard();

        find(".state").hidden = ready;
        find(".blocks").hidden = !ready;
        if (ready) {
            tick(redraw || firstLoad);
            if (firstLoad) list.scrollTop = 0;
        } else {
            const [text, label] = states[data.status] || states.error;
            find(".state .notice").textContent = (data.status === "error" && data.message) || text;
            action.hidden = !label;
            action.textContent = label || "";
            action.onclick = () => {
                if (data.status === "error") controller.refresh();
                else {
                    close();
                    controller.openQuasar();
                }
            };
        }
        const task = ready && data.reminder;
        reminder.hidden = !task;
        reminder.querySelector("b").textContent = task ? "Homework reminder" : "";
        reminder.querySelector("small").textContent = task
            ? [task.className, task.title].filter(Boolean).join(" · ")
            : "";
    });

    for (const element of [trigger, island, motion.bridge]) {
        element.addEventListener(
            "pointerenter",
            (event) => {
                clearTimeout(leaveTimer);
                if (element === trigger && event.pointerType !== "touch") show();
            },
            { signal },
        );
        element.addEventListener(
            "pointerleave",
            (event) => {
                if (event.pointerType === "touch") return;
                clearTimeout(leaveTimer);
                leaveTimer = setTimeout(() => {
                    if (!held && form.hidden) close();
                }, 50);
            },
            { signal },
        );
    }
    trigger.addEventListener(
        "click",
        (event) => {
            if (open && (held || event.detail === 0 || event.pointerType === "touch")) return close(true);
            show();
            held = true;
            if (!event.detail) {
                requestAnimationFrame(() => {
                    if (open && document.activeElement === trigger) closeButton.focus({ preventScroll: true });
                });
            }
        },
        { signal },
    );
    document.addEventListener(
        "keydown",
        (event) => {
            if (!open || event.key !== "Escape") return;
            event.stopImmediatePropagation();
            event.preventDefault();
            if (!form.hidden && !activeSave) {
                finishEdit();
                add.focus();
            } else close(true);
        },
        { signal, capture: true },
    );
    const outside = (event) => {
        if (open && ![island, trigger, motion.bridge, reminder].some((el) => el.contains(event.target))) close();
    };
    document.addEventListener("pointerdown", outside, { signal, capture: true });
    document.addEventListener("focusin", outside, { signal });
    window.addEventListener(
        "blur",
        () => {
            setTimeout(() => {
                if (!signal.aborted && document.activeElement?.tagName === "IFRAME" && document.activeElement !== card) close();
            }, 0);
        },
        { signal },
    );
    return {
        close,
        destroy() {
            close();
            unsubscribe();
            abort.abort();
            island.remove();
            reminder.remove();
        },
    };
}
