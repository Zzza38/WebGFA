// Mobile rows use the same labels and sort handlers as the desktop columns.
export function labelRows(body) {
    const headers = Array.from(body.closest("table").tHead.rows[0].cells, th => th.textContent.trim());
    for (const row of body.rows) {
        for (const cell of row.cells) {
            if (cell.colSpan === 1 && cell.cellIndex > 0) cell.dataset.label = headers[cell.cellIndex];
        }
    }
}

export function mobileSort(table) {
    const buttons = [...table.tHead.querySelectorAll(".in-sort")];
    if (!buttons.length) return () => {};

    const controls = document.createElement("div");
    controls.className = "mobile-sort";
    controls.hidden = true;
    const field = document.createElement("select");
    field.setAttribute("aria-label", "Sort by");
    for (const button of buttons) field.add(new Option(button.closest("th").dataset.sortLabel || button.textContent.trim()));
    const direction = document.createElement("button");
    direction.type = "button";
    direction.className = "small-btn";
    controls.append(field, direction);
    table.parentElement.before(controls);

    const sort = () => buttons[field.selectedIndex].click();
    field.addEventListener("change", sort);
    direction.addEventListener("click", sort);
    return () => {
        const index = buttons.findIndex(button => button.closest('th[aria-sort="ascending"], th[aria-sort="descending"]'));
        if (index < 0) return;
        controls.hidden = false;
        field.selectedIndex = index;
        const order = buttons[index].closest("th").getAttribute("aria-sort");
        direction.textContent = order === "ascending" ? "Sort ↑" : "Sort ↓";
        direction.setAttribute("aria-label", `Sorted ${order}. Reverse order`);
    };
}
