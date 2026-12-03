// Nudges guests toward making an account: a "Sign up" nav link on every page
// and a dismissible banner on the home page.
(async () => {
    const nav = document.querySelector(".wg-nav");
    if (!nav) return;

    let user;
    try {
        const response = await fetch("/api/get-user", { cache: "no-store", credentials: "same-origin" });
        if (!response.ok) return;
        ({ user } = await response.json());
    } catch {
        return;
    }
    if (user !== "guest") return;

    for (const link of nav.querySelectorAll('a[href="/account/"], a[href="account/"], a[href="/account"]')) {
        link.textContent = "Sign up";
        link.classList.add("wg-nav__signup");
    }

    const home = document.querySelector("main.home");
    if (!home) return;

    const dismissKey = "signupNudgeDismissedAt";
    const quietFor = 24 * 60 * 60 * 1000;
    try {
        const dismissedAt = Number(localStorage.getItem(dismissKey));
        if (dismissedAt && Date.now() - dismissedAt < quietFor) return;
    } catch {
        // Without storage the banner shows on every visit, which is fine.
    }

    const banner = document.createElement("aside");
    banner.className = "signup-nudge wg-rise";
    banner.setAttribute("aria-label", "Make an account");
    banner.innerHTML = `
        <div class="signup-nudge__text">
            <strong>You're playing as a guest.</strong>
            <span>Make a free account to save your game progress, chat in Messages and keep your For you picks on any device.</span>
        </div>
        <div class="signup-nudge__actions">
            <a class="wg-btn" href="/account/">Make an account</a>
            <a class="wg-btn wg-btn--ghost" href="/login/">Log in</a>
            <button class="signup-nudge__close" type="button" aria-label="Hide for a day" title="Hide for a day">×</button>
        </div>
    `;
    banner.querySelector(".signup-nudge__close").addEventListener("click", () => {
        banner.remove();
        try {
            localStorage.setItem(dismissKey, String(Date.now()));
        } catch {
            // Nothing to remember it in, so it comes back next visit.
        }
    });
    home.prepend(banner);
})();
