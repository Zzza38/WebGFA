const urlParams = new URLSearchParams(window.location.search);
const username = urlParams.get('username');
const resetID = urlParams.get('resetID');
const alertText = document.getElementById('alertText');

document.getElementById('resetPassword').addEventListener('click', async (event) => {
    event.preventDefault();
    const button = event.currentTarget;
    alertText.classList.remove('is-ok');

    let requestJSON = {}
    requestJSON.username = username

    const password = document.getElementById('password').value;
    const passwordRepeat = document.getElementById('passwordRepeat').value;

    if (password !== passwordRepeat) return alertText.textContent = "The passwords do not match.";
    if (password.length < 6 || password.length > 100) return alertText.textContent = "Passwords need 6 to 100 characters.";

    requestJSON.password = password;
    requestJSON.resetID = resetID;

    // The link works once, so a second click would be refused. It stays off after a success.
    button.disabled = true;
    let resultFetch;
    try {
        resultFetch = await fetch('/api/reset-password', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(requestJSON)
        });
    } catch {
        alertText.textContent = "Couldn't reach the server. Try again.";
        button.disabled = false;
        return;
    }
    button.disabled = resultFetch.ok;

    if (resultFetch.ok) {
        alertText.classList.add('is-ok');
        alertText.textContent = 'Your account password has been changed!';
        // Synced app sign-ins are encrypted with a key from the password. This stores the new key and, if this device
        // still has the old one, re-encrypts them so other devices keep them (static/assets/js/app-logins.js).
        import('/assets/js/app-logins.js')
            .then(() => self.WebGFAAppLogins.passwordChanged(username, password))
            .catch(() => {});
    } else if (resultFetch.status === 403) {
        alertText.textContent = 'You do not have the proper access to change this password. Either you aren\'t and admin, or you clicked on this link.';
    } else {
        // The server says what's wrong in plain text. A gateway's error page is HTML, so leave that out.
        const plain = /^text\/plain/i.test(resultFetch.headers.get('content-type') ?? '');
        const reason = plain ? await resultFetch.text().catch(() => '') : '';
        alertText.textContent = reason || `Something went wrong (code ${resultFetch.status}). Try again.`;
    }
});