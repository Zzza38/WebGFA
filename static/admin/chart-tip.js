// Shared chart tooltip for the admin charts (styles: insights.css .in-tip).
// rows: [{ value, label, color? }]. Pointer events place it at the cursor; focus events place it above the element.

const tip = document.createElement("div");
tip.className = "in-tip";
tip.setAttribute("role", "status");
tip.hidden = true;
document.body.append(tip);

function line(className, text) {
    const el = document.createElement("div");
    el.className = className;
    el.textContent = text;
    return el;
}

export function showTip(event, title, rows, note) {
    tip.replaceChildren(line("in-tip-title", title), ...rows.map(row => {
        const el = document.createElement("div");
        el.className = "in-tip-row";
        if (row.color) {
            const swatch = document.createElement("i");
            swatch.style.background = row.color;
            el.append(swatch);
        }
        const value = document.createElement("strong");
        value.textContent = row.value;
        const label = document.createElement("span");
        label.textContent = row.label;
        el.append(value, label);
        return el;
    }), ...(note ? [line("in-tip-note", note)] : []));
    tip.hidden = false;
    const rect = event.currentTarget?.getBoundingClientRect?.();
    const pointer = typeof event.clientX === "number" && (event.clientX || event.clientY);
    const x = pointer ? event.clientX : rect ? rect.left + rect.width / 2 : 0;
    const y = pointer ? event.clientY : rect ? rect.top : 0;
    const { width, height } = tip.getBoundingClientRect();
    tip.style.left = Math.max(8, Math.min(innerWidth - width - 8, x - width / 2)) + "px";
    tip.style.top = (y - height - 14 < 8 ? y + 18 : y - height - 14) + "px";
}

// Touch pointers leave the target as soon as the finger lifts. Keep that
// reading visible until the next tap or scroll, without blocking a swipe.
let clearTouchPoint;
export function bindPoint(target, show, clear) {
    target.addEventListener("pointermove", event => {
        if (event.pointerType !== "touch") show(event);
    });
    target.addEventListener("pointerup", event => {
        if (event.pointerType === "touch") {
            clearTouchPoint = clear;
            show(event);
        }
    });
    target.addEventListener("pointerleave", event => {
        if (event.pointerType !== "touch") {
            clear?.();
            hideTip();
        }
    });
}

export function hideTip() {
    clearTouchPoint?.();
    clearTouchPoint = null;
    tip.hidden = true;
}

addEventListener("pointerdown", hideTip, { passive: true, capture: true });
addEventListener("scroll", hideTip, { passive: true, capture: true });
