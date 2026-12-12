function getCookie(cname) {
    let name = cname + "=";
    let decodedCookie = decodeURIComponent(document.cookie);
    let ca = decodedCookie.split(';');
    for (let i = 0; i < ca.length; i++) {
        let c = ca[i];
        while (c.charAt(0) == ' ') {
            c = c.substring(1);
        }
        if (c.indexOf(name) == 0) {
            return c.substring(name.length, c.length);
        }
    }
    return "";
}

const form = document.getElementById('loginForm');
const alertText = document.getElementById('alertText');

form.addEventListener('submit', function (event) {
    event.preventDefault();
    const username = form.username.value;
    const password = form.password.value;
    // The key that encrypts synced app sign-ins (Spotify, TikTok, ...) comes from the password, which only this page
    // sees in the browser. Work it out while the login request runs, and keep it only if the login works.
    const appKey = import('/assets/js/app-logins.js')
        .then(() => self.WebGFAAppLogins.deriveKey(username, password))
        .catch(() => null);

    fetch('/login', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ username, password })
    })
        .then(async response => {
            if (response.ok) {
                // Login ignores capitalization, so the key has to use the account's real spelling.
                const account = response.headers.get('X-WebGFA-Username') || username;
                const keyFor = account === username ? appKey : import('/assets/js/app-logins.js')
                    .then(() => self.WebGFAAppLogins.deriveKey(account, password))
                    .catch(() => null);
                const key = await Promise.race([keyFor, new Promise(resolve => setTimeout(resolve, 8000, null))]);
                if (key) await self.WebGFAAppLogins.saveKey(account, key).catch(() => {});
                const next = new URLSearchParams(window.location.search).get('next');
                window.location.href = next === '/tools/messages/' ? next : '/';
            } else {
                return response.text();
            }
        })
        .then(errorMsg => {
            if (errorMsg) alertText.textContent = errorMsg;
        })
        .catch(error => {
            console.error('Error:', error);
            alertText.textContent = 'Connection error';
        });
});
