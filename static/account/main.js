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

document.getElementById("createAccount").addEventListener("click", async (event) => {
    event.preventDefault();

    const username = document.getElementById("usernameCreate").value;
    const email = document.getElementById("emailCreate").value;

    const accountFetch = await fetch('/api/request-account-creation', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            username: username,
            email: email
        })
    });

    const alertText = document.getElementById("createAlert");

    if (accountFetch.ok) {
        alertText.textContent = await accountFetch.text();
        alertText.classList.add('is-ok');
    } else {
        alertText.textContent = "Email was not sent. Error: "
        switch (accountFetch.status) {
            case 503:
                alertText.textContent += "Email delivery is unavailable.";
                break;
            case 409:
                alertText.textContent += "Account with this email / username already exists.";
                break;
            case 403:
                alertText.textContent += "This email is blacklisted.";
                break;
            case 400:
                alertText.textContent += "Invalid email format.";
                break;
            default:
                alertText.textContent += "Unknown Error: Please report this. CODE: " + accountFetch.status;
                break;
        }
        alertText.classList.remove('is-ok');
    }
});

// Password Reset

document.getElementById("resetPassword").addEventListener("click", async (event) => {
    event.preventDefault();

    const username = document.getElementById("usernameReset").value;

    const accountFetch = await fetch('/api/request-password-reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            username: username
        })
    });

    const alertText = document.getElementById("resetAlert");

    if (accountFetch.ok) {
        alertText.textContent = await accountFetch.text();
        alertText.classList.add('is-ok');
    } else {
        alertText.textContent = "Email was not sent. Error: "
        switch (accountFetch.status) {
            case 404:
                alertText.textContent += "Username not found.";
                break;
            case 503:
                alertText.textContent += "Email delivery is unavailable.";
                break;
            default:
                alertText.textContent += "Unknown Error: Please report this. CODE: " + accountFetch.status;
                break;
        }
        alertText.classList.remove('is-ok');
    }
});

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
