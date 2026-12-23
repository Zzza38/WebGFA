const urlParams = new URLSearchParams(window.location.search);
const username = urlParams.get('username');
const creationID = urlParams.get('creationID');
const alertText = document.getElementById('alertText');
document.getElementById('username').value = username;

document.getElementById('createAccount').addEventListener('click', async (event) => {
    event.preventDefault();
    alertText.classList.remove('is-ok');
    
    let requestJSON = {}
    let newUsername = document.getElementById('username').value;
    requestJSON.username = username
    if (newUsername !== username) requestJSON.updatedUsername = newUsername

    const password = document.getElementById('password').value;
    const passwordRepeat = document.getElementById('passwordRepeat').value;

    if (password !== passwordRepeat) return alertText.textContent = "The passwords do not match.";

    requestJSON.password = password;
    requestJSON.creationID = creationID;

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
        return;
    }

    if (resultFetch.ok) {
        alertText.classList.add('is-ok');
        alertText.textContent = 'Your account has been created!';
        // The key that encrypts synced app sign-ins comes from the password (static/assets/js/app-logins.js).
        import('/assets/js/app-logins.js')
            .then(() => self.WebGFAAppLogins.remember(newUsername, password))
            .catch(() => {});
    } else {
        // The server says what's wrong in plain text. A gateway's error page is HTML, so leave that out.
        const plain = /^text\/plain/i.test(resultFetch.headers.get('content-type') ?? '');
        const reason = plain ? await resultFetch.text().catch(() => '') : '';
        alertText.textContent = reason || `Something went wrong (code ${resultFetch.status}). Try again.`;
    }
});