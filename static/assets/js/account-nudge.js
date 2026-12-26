// Pushes guests toward making an account: the nav Account link becomes "Sign up" and opens
// a signup popup, and the home page opens that popup on every visit. Signing up takes one
// form plus a 6-digit code from email, all inside the popup.
(async () => {
    const nav = document.querySelector(".wg-nav");
    if (!nav) return;

    let user;
    try {
        if (window.WebGFA?.getUser) {
            user = await window.WebGFA.getUser();
            if (!user) return;
        } else {
            const response = await fetch("/api/get-user", { cache: "no-store", credentials: "same-origin" });
            if (!response.ok) return;
            ({ user } = await response.json());
        }
    } catch {
        return;
    }
    // The Login link is hidden by a rule in site.js whenever this class is on. Remember the answer for the next page.
    const signedIn = Boolean(user) && user !== "guest";
    document.documentElement.classList.toggle("is-signed-in", signedIn);
    try {
        if (signedIn) localStorage.setItem("webgfa-signed-in", "1");
        else localStorage.removeItem("webgfa-signed-in");
    } catch { /* The class above is enough for this page. */ }
    if (user !== "guest") return;

    // Without account email the popup can't verify anyone, so it points at the regular pages instead.
    const emailReady = typeof config !== "undefined" && Boolean(config?.email?.enabled);
    const dialog = buildDialog(emailReady);
    document.body.append(dialog);

    for (const link of nav.querySelectorAll('a[href="/account/"], a[href="account/"], a[href="/account"]')) {
        link.textContent = "Sign up";
        link.classList.add("wg-nav__signup");
        link.addEventListener("click", event => {
            event.preventDefault();
            openDialog();
        });
    }

    // Other first-party scripts (the leaderboard pages) open this same popup. ?signup=1 opens it on load,
    // which is where the "get on the leaderboard" prompt in games sends guests.
    window.WebGFA = Object.assign(window.WebGFA || {}, { openSignup: openDialog });
    document.dispatchEvent(new Event("webgfa:signup-ready"));
    let askedFor = false;
    try { askedFor = new URLSearchParams(location.search).get("signup") === "1"; } catch { /* no query */ }
    if (document.querySelector("main.home") || askedFor) openDialog();

    function openDialog() {
        if (dialog.open) return;
        dialog.showModal();
        dialog.querySelector("[data-autofocus]:not([hidden] *)")?.focus();
    }
})();

function buildDialog(emailReady) {
    const dialog = document.createElement("dialog");
    dialog.className = "signup-modal";
    dialog.setAttribute("aria-labelledby", "signup-modal-title");
    dialog.innerHTML = `
        <button class="wg-close signup-modal__close" type="button" aria-label="Close" title="Close"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg></button>
        <section data-step="form">
            <h2 id="signup-modal-title">Don't lose your progress</h2>
            <p class="signup-modal__lede">You're playing as a guest, so your saves only live in this browser.
                A free account keeps your game saves, coins and For you picks on every device.</p>
            ${emailReady ? `
            <form class="signup-modal__form" novalidate>
                <div class="wg-field">
                    <label for="signup-username">Username</label>
                    <input id="signup-username" name="username" autocomplete="off" data-lpignore="true" data-1p-ignore required minlength="3" maxlength="30"
                        pattern="[A-Za-z0-9_\\-]{3,30}" spellcheck="false" autocapitalize="off" data-autofocus>
                </div>
                <div class="wg-field">
                    <label for="signup-email">Email <span class="signup-modal__hint">Use your school email</span></label>
                    <input id="signup-email" name="email" type="email" autocomplete="email" required maxlength="254" spellcheck="false"
                        placeholder="you@yourschool.org">
                </div>
                <div class="wg-field">
                    <label for="signup-password">Password</label>
                    <div class="signup-modal__password">
                        <input id="signup-password" name="password" type="password" autocomplete="new-password" required minlength="6" maxlength="100">
                        <button class="signup-modal__reveal" type="button" aria-pressed="false">Show</button>
                    </div>
                </div>
                <p class="signup-modal__error" role="alert"></p>
                <button class="wg-btn wg-btn--block" type="submit">Create free account</button>
            </form>` : `
            <div class="signup-modal__actions">
                <a class="wg-btn wg-btn--block" href="/account/" data-autofocus>Make a free account</a>
            </div>`}
            <p class="signup-modal__footer">Already have an account? <a href="/login/">Log in</a>
                <span aria-hidden="true">·</span> <button class="signup-modal__later" type="button">Maybe later</button></p>
        </section>
        <section data-step="code" hidden>
            <h2>Check your email</h2>
            <p class="signup-modal__lede">We sent a 6-digit code to <strong class="signup-modal__email"></strong>.
                It can take a minute.</p>
            <div class="signup-modal__spam" role="note">
                <strong>Don't see it? Check your spam folder.</strong>
                <span>If it's there, open it and choose <b>Report not spam</b> (or "Not junk") so future codes land in your inbox.</span>
            </div>
            <form class="signup-modal__form" novalidate>
                <div class="wg-field">
                    <label for="signup-code">Code</label>
                    <input id="signup-code" class="signup-modal__code" name="code" inputmode="numeric" autocomplete="one-time-code"
                        pattern="[0-9]{6}" required data-autofocus>
                </div>
                <p class="signup-modal__error" role="alert"></p>
                <button class="wg-btn wg-btn--block" type="submit">Verify and finish</button>
            </form>
            <p class="signup-modal__footer">
                <button class="signup-modal__resend" type="button">Send a new code</button>
                <span aria-hidden="true">·</span>
                <button class="signup-modal__back" type="button">Change email</button>
            </p>
        </section>
        <section data-step="done" hidden>
            <h2>You're in!</h2>
            <p class="signup-modal__lede" role="status">Your account is ready. Reloading so everything saves to it…</p>
        </section>
    `;

    const close = () => dialog.close();
    dialog.querySelector(".signup-modal__close").addEventListener("click", close);
    dialog.querySelector(".signup-modal__later").addEventListener("click", close);
    // Clicking the dimmed backdrop closes it too. The popup's own edge counts as the dialog as well, and so does
    // selecting text and letting go outside, so the press has to start on the backdrop.
    let pressedBackdrop = false;
    dialog.addEventListener("pointerdown", event => {
        const box = dialog.getBoundingClientRect();
        pressedBackdrop = event.target === dialog && (event.clientX < box.left || event.clientX > box.right ||
            event.clientY < box.top || event.clientY > box.bottom);
    });
    dialog.addEventListener("click", event => {
        if (event.target === dialog && pressedBackdrop) close();
        pressedBackdrop = false;
    });
    if (!emailReady) return dialog;

    const steps = Object.fromEntries([...dialog.querySelectorAll("[data-step]")].map(step => [step.dataset.step, step]));
    const signupForm = steps.form.querySelector("form");
    const codeForm = steps.code.querySelector("form");
    const codeInput = codeForm.querySelector("input");
    const resend = steps.code.querySelector(".signup-modal__resend");
    let details;
    let resendTimer;

    function show(name) {
        for (const [key, step] of Object.entries(steps)) step.hidden = key !== name;
        steps[name].querySelector("[data-autofocus]")?.focus();
    }

    function setError(form, message) {
        form.querySelector(".signup-modal__error").textContent = message;
    }

    async function post(path, body) {
        try {
            const response = await fetch(path, {
                method: "POST",
                credentials: "same-origin",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body),
            });
            return { ok: response.ok, message: response.ok ? "" : (await response.text()) || "Something went wrong. Try again." };
        } catch {
            return { ok: false, message: "Couldn't reach the server. Check your connection and try again." };
        }
    }

    async function busy(form, task) {
        const button = form.querySelector('[type="submit"]');
        button.disabled = true;
        try {
            return await task();
        } finally {
            button.disabled = false;
        }
    }

    function startResendCooldown() {
        clearInterval(resendTimer);
        let left = 30;
        resend.disabled = true;
        resend.textContent = `Send a new code (${left}s)`;
        resendTimer = setInterval(() => {
            left -= 1;
            if (left > 0) {
                resend.textContent = `Send a new code (${left}s)`;
                return;
            }
            clearInterval(resendTimer);
            resend.disabled = false;
            resend.textContent = "Send a new code";
        }, 1000);
    }

    async function sendCode() {
        return post("/api/quick-signup", details);
    }

    steps.form.querySelector(".signup-modal__reveal").addEventListener("click", event => {
        const input = signupForm.elements.password;
        const showing = input.type === "text";
        input.type = showing ? "password" : "text";
        event.currentTarget.textContent = showing ? "Show" : "Hide";
        event.currentTarget.setAttribute("aria-pressed", String(!showing));
    });

    signupForm.addEventListener("submit", event => {
        event.preventDefault();
        const { username, email, password } = signupForm.elements;
        const invalid = [username, email, password].find(input => !input.checkValidity());
        if (invalid) {
            setError(signupForm, invalid === username
                ? "Usernames are 3 to 30 letters, numbers, dashes or underscores."
                : invalid === email ? "That email doesn't look right." : "Passwords need at least 6 characters.");
            invalid.focus();
            return;
        }
        setError(signupForm, "");
        details = { username: username.value, email: email.value.trim(), password: password.value };
        busy(signupForm, async () => {
            const result = await sendCode();
            if (!result.ok) return setError(signupForm, result.message);
            steps.code.querySelector(".signup-modal__email").textContent = details.email;
            codeInput.value = "";
            setError(codeForm, "");
            show("code");
            startResendCooldown();
        });
    });

    codeInput.addEventListener("input", () => {
        codeInput.value = codeInput.value.replace(/\D/g, "").slice(0, 6);
        if (codeInput.value.length === 6) codeForm.requestSubmit();
    });

    codeForm.addEventListener("submit", event => {
        event.preventDefault();
        if (!/^\d{6}$/.test(codeInput.value)) {
            setError(codeForm, "Enter the 6-digit code from the email.");
            return;
        }
        busy(codeForm, async () => {
            const result = await post("/api/verify-signup", { username: details.username, code: codeInput.value });
            if (result.ok) {
                const problem = await window.WebGFA?.confirmSignIn?.(details.username);
                if (problem) {
                    steps.done.querySelector("h2").textContent = "Account created";
                    steps.done.querySelector('[role="status"]').textContent = problem;
                    show("done");
                    return;
                }
                show("done");
                // Keep the key for syncing app sign-ins (static/assets/js/app-logins.js) while the password is here.
                const keeping = import("/assets/js/app-logins.js")
                    .then(() => self.WebGFAAppLogins.remember(details.username, details.password))
                    .catch(() => {});
                await Promise.all([keeping, new Promise(resolve => setTimeout(resolve, 900))]);
                location.reload();
                return;
            }
            setError(codeForm, result.message);
            codeInput.select();
            if (/start again/i.test(result.message)) setTimeout(() => {
                show("form");
                setError(signupForm, result.message);
            }, 1500);
        });
    });

    resend.addEventListener("click", async () => {
        resend.disabled = true;
        const result = await sendCode();
        setError(codeForm, result.ok ? "" : result.message);
        if (result.ok) codeInput.focus();
        startResendCooldown();
    });

    steps.code.querySelector(".signup-modal__back").addEventListener("click", () => {
        clearInterval(resendTimer);
        show("form");
        signupForm.elements.email.select();
    });

    return dialog;
}
