const urlParams = new URLSearchParams(window.location.search);
const username = urlParams.get('username');
const creationID = urlParams.get('creationID');
const alertText = document.getElementById('alertText');
document.getElementById('username').value = username;

document.getElementById('createAccount').addEventListener('click', async (event) => {
    event.preventDefault();
    const button = event.currentTarget;
    alertText.classList.remove('is-ok');
    
    let requestJSON = {}
    let newUsername = document.getElementById('username').value;
    requestJSON.username = username
    if (newUsername !== username) requestJSON.updatedUsername = newUsername

    const password = document.getElementById('password').value;
    const passwordRepeat = document.getElementById('passwordRepeat').value;

    if (password !== passwordRepeat) return alertText.textContent = "The passwords do not match.";
    if (password.length < 6 || password.length > 100) return alertText.textContent = "Passwords need 6 to 100 characters.";

    requestJSON.password = password;
    requestJSON.creationID = creationID;

    // The link works once, so a second click would be refused. It stays off after a success.
    button.disabled = true;
    let resultFetch;
    try {
        resultFetch = await fetch('/api/create-account', {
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

    if (resultFetch.ok) {
        alertText.classList.add('is-ok');
        alertText.textContent = 'Your account has been created!';
        // The key that encrypts synced app sign-ins comes from the password (static/assets/js/app-logins.js).
        import('/assets/js/app-logins.js')
            .then(() => self.WebGFAAppLogins.remember(newUsername, password))
            .catch(() => {});
    } else if (resultFetch.status === 403 || resultFetch.status === 404) {
        alertText.textContent = "This link was already used or isn't right. Get a new one on the Account page.";
        button.disabled = false;
    } else {
        // The server says what's wrong in plain text. A gateway's error page is HTML, so leave that out.
        const plain = /^text\/plain/i.test(resultFetch.headers.get('content-type') ?? '');
        const reason = plain ? await resultFetch.text().catch(() => '') : '';
        alertText.textContent = reason || `Something went wrong (code ${resultFetch.status}). Try again.`;
        button.disabled = false;
    }
});