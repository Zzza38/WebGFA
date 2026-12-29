const byId = id => document.getElementById(id);
const write = byId("write");
const newPost = byId("new-post");
const anonymous = byId("anonymous");
const composer = byId("composer");
const message = byId("message");
const reveal = byId("reveal");
const custom = byId("custom");
const aliasInput = byId("alias");
const aliasField = byId("alias-field");
const publish = byId("publish");
const picker = byId("files");
const previews = byId("previews");
const photo = byId("photo");
const draft = [];
const posts = byId("posts");
const more = byId("more");
const compactFilter = byId("compact-filter");
const notice = byId("notice");
const dialog = byId("manage");
const review = byId("review");
const status = byId("status");
const date = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
let username, admin, activeFilter = "", before, selected;

async function request(path, body) {
    const upload = body instanceof FormData;
    const response = await fetch("/api/board" + path, {
        cache: "no-store", signal: AbortSignal.timeout(upload ? 120000 : 15000),
        ...(body && {
            method: "POST",
            headers: upload ? { "X-WebGFA-Board": "1" } : { "Content-Type": "application/json" },
            body: upload ? body : JSON.stringify(body),
        }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Couldn't reach the board. Try again.");
    return data;
}

let identity = anonymous, alias = null;
function setIdentity(button) {
    identity = button;
    for (const option of [anonymous, reveal, custom]) option.setAttribute("aria-pressed", option === button);
    aliasField.hidden = button !== custom || !!alias;
    byId("post-error").textContent = "";
}
newPost.onclick = () => {
    // Keep an unfinished draft in this tab, but never carry permission to show a name across opens.
    setIdentity(anonymous);
    write.showModal();
};
write.querySelector(".wg-close").onclick = () => write.close();
write.oncancel = event => { if (publish.disabled) event.preventDefault(); };
for (const button of [anonymous, reveal, custom]) {
    button.onclick = () => {
        setIdentity(button);
        if (!aliasField.hidden) aliasInput.focus();
    };
}
function updateCount() {
    byId("count").textContent = message.value.length + " / " + message.maxLength;
}
message.oninput = updateCount;
aliasInput.oninput = () => { byId("post-error").textContent = ""; };

function fileSize(size) {
    return size < 1000 ? size + " B" : size < 1_000_000 ? Math.ceil(size / 1000) + " KB" : (size / 1_000_000).toFixed(1) + " MB";
}

function addFiles(files) {
    if (publish.disabled) return;
    const error = byId("post-error");
    if (files.length + draft.length > 4) return error.textContent = "Attach up to four files per post.";
    if (files.some(file => file.size >= 10_000_000)) return error.textContent = "Each file must be under 10 MB.";
    if (files.some(file => !file.size)) return error.textContent = "Choose a file that isn't empty.";
    error.textContent = "";
    for (const file of files) {
        const extension = file.name.match(/\.([a-z0-9]{1,16})$/i)?.[1] || "bin";
        const tile = document.createElement("div");
        tile.title = file.name;
        const item = { file, extension };
        draft.push(item);
        const label = document.createElement("span");
        label.textContent = extension.toUpperCase() + " · " + fileSize(file.size);
        tile.append(label);
        if (file.type.startsWith("image/")) {
            const img = new Image();
            img.alt = file.name;
            img.onerror = () => img.remove();
            img.src = item.url = URL.createObjectURL(file);
            tile.append(img);
        }
        const remove = write.querySelector(".signup-modal__close").cloneNode(true);
        remove.classList.remove("signup-modal__close");
        remove.title = "Remove";
        remove.setAttribute("aria-label", "Remove " + file.name);
        remove.onclick = () => {
            if (item.url) URL.revokeObjectURL(item.url);
            draft.splice(draft.indexOf(item), 1);
            tile.remove();
            error.textContent = "";
            byId("attach").focus();
        };
        tile.append(remove);
        previews.append(tile);
    }
}

function resetDraft() {
    for (const item of draft) if (item.url) URL.revokeObjectURL(item.url);
    draft.length = 0;
    previews.replaceChildren();
    composer.reset();
    updateCount();
    setIdentity(anonymous);
}

byId("attach").onclick = () => picker.click();
picker.onchange = () => {
    addFiles([...picker.files]);
    picker.value = "";
};
write.onpaste = event => {
    if (!event.clipboardData.files.length) return;
    event.preventDefault();
    addFiles([...event.clipboardData.files]);
};
write.ondragover = event => {
    if (event.dataTransfer.types.includes("Files")) event.preventDefault();
};
write.ondrop = event => {
    if (!event.dataTransfer.files.length) return;
    event.preventDefault();
    addFiles([...event.dataTransfer.files]);
};

function postBody() {
    const fields = { message: message.value };
    if (identity === reveal) fields.showAs = username;
    if (identity === custom) {
        fields.alias = alias || aliasInput.value.trim();
        fields.account = username;
    }
    if (!draft.length) return { action: "post", ...fields };
    const body = new FormData();
    for (const [key, value] of Object.entries(fields)) body.set(key, value);
    for (const { file, extension } of draft) body.append("file", file, "attachment." + extension);
    return body;
}

composer.onsubmit = async event => {
    event.preventDefault();
    if (publish.disabled) return;
    byId("post-error").textContent = "";
    if (!aliasField.hidden && !aliasInput.value.trim()) {
        byId("post-error").textContent = "Choose a custom username first.";
        aliasInput.focus();
        return;
    }
    if (!message.value.trim() && !draft.length) {
        byId("post-error").textContent = "Write a message or attach a file.";
        return;
    }
    const controls = [newPost, ...composer.elements, write.querySelector(".wg-close")];
    controls.forEach(control => control.disabled = true);
    if (draft.length) publish.setAttribute("aria-busy", "true");
    try {
        await request("", postBody());
        write.close();
        resetDraft();
        await load();
    } catch (error) {
        byId("post-error").textContent = error.message;
    } finally {
        publish.removeAttribute("aria-busy");
        controls.forEach(control => control.disabled = false);
    }
};

photo.onclick = event => {
    if (event.target === photo || event.target.closest(".wg-close")) photo.close();
};
photo.onclose = () => photo.querySelector("img").removeAttribute("src");

function showFiles(container, post) {
    container.replaceChildren();
    for (const file of post.attachments) {
        const link = document.createElement("a");
        link.href = "/api/board/files/" + post.id + "/" + file.slot;
        if (file.image) {
            link.className = "picture";
            const img = new Image();
            img.loading = "lazy";
            img.alt = "View image " + (file.slot + 1);
            img.src = link.href;
            link.append(img);
            link.onclick = event => {
                if (event.ctrlKey || event.metaKey || event.shiftKey) return;
                event.preventDefault();
                photo.querySelector("img").src = link.href;
                photo.showModal();
            };
        } else {
            link.className = "wg-btn wg-btn--ghost wg-btn--sm";
            link.download = "";
            link.textContent = "Download " + file.extension.toUpperCase() + " · " + fileSize(file.size);
        }
        container.append(link);
    }
}

function card(post) {
    const node = byId("card").content.firstElementChild.cloneNode(true);
    node.querySelector(".byline").textContent = (post.name ? "@" + post.name : "Anonymous") + (post.mine ? " (you)" : "");
    node.querySelector(".message").textContent = post.message;
    showFiles(node.querySelector(".attachments"), post);
    const badge = node.querySelector(".badge");
    badge.dataset.status = badge.textContent = post.status;
    if (post.note) {
        node.querySelector(".note").hidden = false;
        node.querySelector(".note p").textContent = post.note;
    }
    const time = node.querySelector("time");
    time.dateTime = new Date(post.created_at).toISOString();
    time.textContent = date.format(post.created_at);
    if (admin || post.mine) {
        const button = node.querySelector("button");
        button.hidden = false;
        button.textContent = admin ? "Review" : "Delete";
        button.onclick = () => manage(node, post);
    }
    return node;
}

function setupFilters(statuses) {
    for (const value of ["", ...statuses]) {
        const chip = document.createElement("button");
        chip.className = "chip";
        chip.textContent = value || "All posts";
        chip.value = value;
        chip.onclick = () => load(value);
        byId("filters").append(chip);
        compactFilter.add(new Option(chip.textContent, value));
        if (value) status.add(new Option(value, value));
    }
}

function emptyState() {
    if (posts.children.length) return "";
    if (!more.hidden) return "Load more to see older posts.";
    return activeFilter ? "No posts with this status yet." : "No posts yet.";
}

let latest = 0;
async function load(filter = "", append = false) {
    const ticket = ++latest;
    notice.classList.remove("error");
    notice.textContent = "Loading…";
    more.disabled = true;
    const query = new URLSearchParams();
    if (filter) query.set("status", filter);
    if (append) query.set("before", before);
    try {
        const data = await request("?" + query);
        if (ticket !== latest) return;
        if (append && (username !== data.username || admin !== data.admin)) return load(filter);
        if (username !== data.username || alias !== data.alias) {
            username = data.username;
            alias = data.alias;
            resetDraft();
            byId("username").textContent = username ? "@" + username : "";
            byId("custom-label").firstChild.textContent = alias ? "@" + alias : "Custom";
            custom.querySelector(".wide").hidden = !!alias;
            custom.setAttribute("aria-label", alias ? "@" + alias : "Custom username");
        }
        admin = data.admin;
        newPost.hidden = !username;
        byId("guest").hidden = !!username;
        if (!status.length) setupFilters(data.statuses);
        activeFilter = filter;
        compactFilter.hidden = false;
        compactFilter.value = filter;
        for (const chip of byId("filters").children) chip.setAttribute("aria-pressed", chip.value === filter);
        if (!append) posts.replaceChildren();
        posts.append(...data.posts.map(card));
        before = data.posts.at(-1)?.id;
        more.hidden = !data.more;
        notice.textContent = emptyState();
    } catch {
        if (ticket !== latest) return;
        compactFilter.value = activeFilter;
        notice.classList.add("error");
        notice.textContent = "Couldn't load posts. Try refreshing.";
    } finally {
        if (ticket === latest) more.disabled = false;
    }
}
compactFilter.onchange = () => load(compactFilter.value);
byId("refresh").onclick = () => load(activeFilter);
more.onclick = () => load(activeFilter, true);

function updateNote() {
    byId("note-field").hidden = status.value === "Unreviewed";
}
status.onchange = updateNote;

async function manage(node, post) {
    selected = { node, post };
    byId("manage-title").textContent = admin ? "Review post" : "Delete post";
    byId("excerpt").textContent = post.message;
    showFiles(dialog.querySelector(".attachments"), post);
    byId("manage-error").textContent = admin ? "Loading…" : "";
    review.hidden = true;
    byId("confirm").hidden = admin;
    dialog.showModal();
    if (!admin) return;
    try {
        const details = await request("/review?id=" + post.id);
        if (selected?.node !== node) return;
        byId("author").textContent = details.author ? "Posted by @" + details.author : "Account deleted";
        byId("history").textContent = details.reviewed_at
            ? "Last reviewed by " + (details.reviewer || "a deleted account") + " on " + date.format(details.reviewed_at) : "";
        status.value = details.status;
        byId("note").value = details.note;
        updateNote();
        byId("manage-error").textContent = "";
        review.hidden = false;
    } catch (error) {
        if (selected?.node === node) byId("manage-error").textContent = error.message;
    }
}

dialog.querySelector(".wg-close").onclick = () => dialog.close();
dialog.onclose = () => {
    selected = null;
    dialog.querySelector(".attachments").replaceChildren();
    byId("author").textContent = byId("history").textContent = "";
};
byId("remove").onclick = () => {
    review.hidden = true;
    byId("confirm").hidden = false;
    byId("cancel").focus();
};
byId("cancel").onclick = () => dialog.close();
review.onsubmit = event => {
    event.preventDefault();
    save({ action: "review", status: status.value, note: byId("note").value });
};
byId("delete").onclick = () => save({ action: "delete" });

async function save(change) {
    const { node, post } = selected;
    const buttons = dialog.querySelectorAll("button");
    buttons.forEach(button => button.disabled = true);
    byId("manage-error").textContent = "";
    try {
        const result = await request("", { id: post.id, ...change });
        if (change.action === "delete" || (activeFilter && result.status !== activeFilter)) node.remove();
        else node.replaceWith(card({ ...post, ...result }));
        notice.textContent = emptyState();
        if (selected?.node === node) dialog.close();
    } catch (error) {
        if (selected?.node === node) byId("manage-error").textContent = error.message;
    } finally {
        buttons.forEach(button => button.disabled = false);
    }
}

load();
