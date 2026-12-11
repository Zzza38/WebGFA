const urlParams = new URLSearchParams(window.location.search);
const username = urlParams.get('username');
const resetID = urlParams.get('resetID');
const alertText = document.getElementById('alertText');

document.getElementById('resetPassword').addEventListener('click', async (event) => {
    event.preventDefault();
    alertText.classList.remove('is-ok');

    let requestJSON = {}
    requestJSON.username = username

    const password = document.getElementById('password').value;
    const passwordRepeat = document.getElementById('passwordRepeat').value;

    if (password !== passwordRepeat) return alertText.textContent = "The passwords do not match.";

    requestJSON.password = password;
    requestJSON.resetID = resetID;

    const resultFetch = await fetch('/api/reset-password', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(requestJSON)
    });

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
        alertText.textContent = 'Unhandled error: ' + resultFetch.statusText;
    }
});