// there for vscode intellisense, should be removed / commented in production or the code breaks
// let config = {};

// Account Creation
if (!config.email.enabled) {
    document.getElementById("createAccount").disabled = true;
    document.getElementById("resetPassword").disabled = true;
    document.getElementById("emailPopup").style.display = "";
}

document.querySelectorAll('.popup').forEach(popup => {
    popup.addEventListener('click', () => {
        popup.style.display = 'none';
    });
});

// A code copied with spaces around it or in it would lose its last digits to maxlength, so only its digits go in.
for (const id of ['emailCode', 'resetCode']) {
    document.getElementById(id).addEventListener('paste', event => {
        const digits = event.clipboardData.getData('text').replace(/\D/g, '');
        event.preventDefault();
        if (digits) document.execCommand('insertText', false, digits);
    });
}

document.getElementById("createAccount").addEventListener("click", async (event) => {
    event.preventDefault();

    const username = document.getElementById("usernameCreate").value;
    const email = document.getElementById("emailCreate").value;

    const alertText = document.getElementById("createAlert");

    let accountFetch;
    try {
        accountFetch = await fetch('/api/request-account-creation', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                username: username,
                email: email
            })
        });
    } catch {
        alertText.textContent = "Couldn't reach the server. Try again.";
        alertText.classList.remove('is-ok');
        return;
    }

    if (accountFetch.ok) {
        alertText.textContent = await accountFetch.text();
        alertText.classList.add('is-ok');
    } else {
        // The server says what's wrong in plain text. A gateway's error page is HTML, so leave that out.
        const plain = /^text\/plain/i.test(accountFetch.headers.get("content-type") ?? "");
        const reason = plain ? await accountFetch.text().catch(() => "") : "";
        alertText.textContent = "Email was not sent. Error: "
        switch (accountFetch.status) {
            case 503:
                alertText.textContent += "Email delivery is unavailable.";
                break;
            case 409:
                alertText.textContent += reason || "Account with this email / username already exists.";
                break;
            case 403:
                alertText.textContent += "This email is blacklisted.";
                break;
            case 400:
                alertText.textContent += reason || "Invalid username or email.";
                break;
            case 429:
                alertText.textContent += reason || "Too many tries. Wait a few minutes and try again.";
                break;
            default:
                alertText.textContent += "Unknown Error: Please report this. CODE: " + accountFetch.status;
                break;
        }
        alertText.classList.remove('is-ok');
    }
});

// Password Reset
// Step 1 emails a 6-digit code, step 2 sends it back with the new password. The code is typed here instead of
// opening a link because school filters block the site's own domain.

(() => {
    const requestForm = document.getElementById('resetRequestForm');
    const codeForm = document.getElementById('resetCodeForm');
    const login = document.getElementById('usernameReset');
    const codeInput = document.getElementById('resetCode');
    const password = document.getElementById('resetNewPassword');
    const repeat = document.getElementById('resetRepeatPassword');
    const alertText = document.getElementById('resetAlert');

    function say(message, ok = false) {
        alertText.textContent = message;
        alertText.classList.toggle('is-ok', ok);
    }

    async function post(path, body) {
        try {
            const response = await fetch(path, {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body)
            });
            const text = await response.text();
            return { ok: response.ok, status: response.status, text };
        } catch {
            return { ok: false, status: 0, text: "Couldn't reach the server. Try again." };
        }
    }

    function showCodeStep(show) {
        requestForm.hidden = show;
        codeForm.hidden = !show;
        (show ? codeInput : login).focus();
    }

    requestForm.addEventListener('submit', async event => {
        event.preventDefault();
        const button = document.getElementById('resetPassword');
        button.disabled = true;
        const result = await post('/api/request-password-reset', { username: login.value.trim() });
        button.disabled = false;
        if (!result.ok) {
            return say(result.status === 503 ? "Email is offline right now. Ask the site owner to reset it." : result.text || 'Something went wrong. Try again.');
        }
        codeInput.value = '';
        password.value = '';
        repeat.value = '';
        say((result.text || 'If that account has an email, we sent it a 6-digit code.') + ' It can take a minute to show up.', true);
        showCodeStep(true);
    });

    codeInput.addEventListener('input', () => {
        codeInput.value = codeInput.value.replace(/\D/g, '').slice(0, 6);
    });

    codeForm.addEventListener('submit', async event => {
        event.preventDefault();
        if (password.value !== repeat.value) return say("The passwords don't match.");
        if (password.value.length < 6) return say('Passwords need at least 6 characters.');
        const button = codeForm.querySelector('[type="submit"]');
        button.disabled = true;
        const result = await post('/api/confirm-password-reset', {
            username: login.value.trim(),
            code: codeInput.value,
            password: password.value
        });
        button.disabled = false;
        if (!result.ok) {
            say(result.text || 'Something went wrong. Try again.');
            if (/send a new one/i.test(result.text)) showCodeStep(false);
            else codeInput.select();
            return;
        }
        let username = login.value.trim();
        try { username = JSON.parse(result.text).username || username; } catch {}
        const newPassword = password.value;
        password.value = '';
        repeat.value = '';
        codeInput.value = '';
        showCodeStep(false);
        say(`Password changed. Log in as ${username} with your new password.`, true);
        // Synced app sign-ins are encrypted with a key from the password. This stores the new key and, if this device
        // still has the old one, re-encrypts them so other devices keep them (static/assets/js/app-logins.js).
        import('/assets/js/app-logins.js')
            .then(() => self.WebGFAAppLogins.passwordChanged(username, newPassword))
            .catch(() => {});
    });

    document.getElementById('resetBack').addEventListener('click', () => {
        say('');
        showCodeStep(false);
    });
})();

// Change Email (logged-in users only)

(async () => {
    let email;
    try {
        const response = await fetch('/api/get-email', { cache: 'no-store', credentials: 'same-origin' });
        if (!response.ok) return;
        ({ email } = await response.json());
    } catch {
        return;
    }

    const section = document.getElementById('changeEmail');
    const current = document.getElementById('currentEmail');
    const changeForm = document.getElementById('emailChangeForm');
    const codeForm = document.getElementById('emailCodeForm');
    const newEmail = document.getElementById('newEmail');
    const codeInput = document.getElementById('emailCode');
    const alertText = document.getElementById('emailAlert');

    // Logged-in users already have an account, so swap the creation box for this one.
    section.hidden = false;
    document.getElementById('create').hidden = true;
    current.textContent = email || 'not set';
    if (!config.email.enabled) changeForm.querySelector('button').disabled = true;

    function say(message, ok = false) {
        alertText.textContent = message;
        alertText.classList.toggle('is-ok', ok);
    }

    async function post(path, body) {
        try {
            const response = await fetch(path, {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body)
            });
            if (response.ok) return { ok: true, data: await response.json() };
            return { ok: false, message: (await response.text()) || 'Something went wrong. Try again.' };
        } catch {
            return { ok: false, message: "Couldn't reach the server. Try again." };
        }
    }

    function showCodeStep(show) {
        changeForm.hidden = show;
        codeForm.hidden = !show;
        (show ? codeInput : newEmail).focus();
    }

    changeForm.addEventListener('submit', async event => {
        event.preventDefault();
        const button = changeForm.querySelector('button');
        button.disabled = true;
        const result = await post('/api/request-email-change', { email: newEmail.value.trim() });
        button.disabled = false;
        if (!result.ok) return say(result.message);
        codeInput.value = '';
        say(`We sent a code to ${newEmail.value.trim()}.`, true);
        showCodeStep(true);
    });

    codeInput.addEventListener('input', () => {
        codeInput.value = codeInput.value.replace(/\D/g, '').slice(0, 6);
        if (codeInput.value.length === 6) codeForm.requestSubmit();
    });

    codeForm.addEventListener('submit', async event => {
        event.preventDefault();
        const button = codeForm.querySelector('[type="submit"]');
        button.disabled = true;
        const result = await post('/api/confirm-email-change', { code: codeInput.value });
        button.disabled = false;
        if (!result.ok) {
            say(result.message);
            codeInput.select();
            if (/send a new one/i.test(result.message)) showCodeStep(false);
            return;
        }
        current.textContent = result.data.email;
        newEmail.value = '';
        say('Your email is updated.', true);
        showCodeStep(false);
    });

    document.getElementById('emailCodeCancel').addEventListener('click', () => {
        say('');
        showCodeStep(false);
    });
})();
