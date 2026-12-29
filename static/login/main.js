const form = document.getElementById('loginForm');
const alertText = document.getElementById('alertText');

// The server comes back here when the form was sent without this script and the login failed.
if (location.hash === '#failed') {
    alertText.textContent = "That login didn't work. Check your username and password.";
    history.replaceState(null, '', location.pathname + location.search);
}

form.addEventListener('submit', function (event) {
    event.preventDefault();
    const submit = form.querySelector('button[type="submit"]');
    if (submit.disabled) return;
    submit.disabled = true;
    alertText.textContent = '';
    const username = form.username.value;
    const password = form.password.value;
    // The key that encrypts synced app sign-ins (Spotify, TikTok, ...) comes from the password, which only this page
    // sees in the browser. Work it out while the login request runs, and keep it only if the login works.
    const appKey = import('/assets/js/app-logins.js')
        .then(() => self.WebGFAAppLogins.deriveKey(username, password))
        .catch(() => null);

    fetch('/login', {
        method: 'POST', cache: 'no-store', credentials: 'same-origin', signal: AbortSignal.timeout(15000),
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ username, password })
    })
        .then(async response => {
            if (response.ok) {
                // The key ignores capitalization. It has to be made again only when the account has another name: one typed
                // with spaces around it, or an old one.
                const account = response.headers.get('X-WebGFA-Username') || username.trim();
                const problem = await window.WebGFA.confirmSignIn(account);
                if (problem) return problem;
                const keyFor = account.toLowerCase() === username.toLowerCase() ? appKey : import('/assets/js/app-logins.js')
                    .then(() => self.WebGFAAppLogins.deriveKey(account, password))
                    .catch(() => null);
                const key = await Promise.race([keyFor, new Promise(resolve => setTimeout(resolve, 8000, null))]);
                if (key) await self.WebGFAAppLogins.saveKey(account, key).catch(() => {});
                const next = new URLSearchParams(window.location.search).get('next');
                window.location.href = next === '/tools/messages/' || next === '/board/' ? next : '/';
            } else {
                return response.status >= 500 ? 'The site is unavailable. Try again in a moment.' : response.text();
            }
        })
        .then(errorMsg => {
            if (errorMsg) alertText.textContent = errorMsg;
        })
        .catch(error => {
            console.error('Error:', error);
            alertText.textContent = "Couldn't reach the site. Check your connection and try again.";
        })
        .finally(() => { submit.disabled = false; });
});
