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

    const resultFetch = await fetch('/api/create-account', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(requestJSON)
    });

    if (resultFetch.ok) {
        alertText.classList.add('is-ok');
        alertText.textContent = 'Your account has been created!';
        // The key that encrypts synced app sign-ins comes from the password (static/assets/js/app-logins.js).
        import('/assets/js/app-logins.js')
            .then(() => self.WebGFAAppLogins.remember(newUsername, password))
            .catch(() => {});
    } else if (resultFetch.status === 409) {
        alertText.textContent = 'The specified username exists. Please choose another one.';
    } else {
        alertText.textContent = 'Unhandled error: ' + resultFetch.statusText;
    }
});