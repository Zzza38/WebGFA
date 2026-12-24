const form = document.getElementById('renameForm');
const alertText = document.getElementById('alertText');
const rule = /^[A-Za-z0-9_-]{3,30}$/;

// The old name logs in only once, so show the name that works from now on.
fetch('/api/get-user', { cache: 'no-store', credentials: 'same-origin' }).then(response => response.json()).then(body => {
    if (typeof body.user !== 'string' || !body.user || body.user === 'guest') return;
    document.getElementById('currentNameValue').textContent = body.user;
    document.getElementById('currentName').hidden = false;
}).catch(() => { /* the form still works without it */ });

form.addEventListener('submit', async event => {
    event.preventDefault();
    const button = form.querySelector('button[type="submit"]');
    if (button.disabled) return;
    const username = form.username.value.trim();
    alertText.textContent = '';
    if (!rule.test(username)) {
        alertText.textContent = 'Usernames are 3 to 30 letters, numbers, dashes or underscores.';
        return;
    }
    button.disabled = true;
    try {
        const response = await fetch('/api/choose-username', {
            method: 'POST', cache: 'no-store', credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username }),
        });
        const body = await response.json().catch(() => ({}));
        if (response.ok) {
            try { localStorage.setItem('username', body.username); } catch { /* storage off */ }
            location.href = '/';
            return;
        }
        if (response.status === 403 && !body.error) location.href = '/login/';
        alertText.textContent = body.error || (response.status >= 500 ? 'The site is unavailable. Try again in a moment.' : 'That didn\'t work. Try another name.');
    } catch {
        alertText.textContent = "Couldn't reach the site. Check your connection and try again.";
    } finally {
        button.disabled = false;
    }
});

document.getElementById('logout').addEventListener('click', async () => {
    alertText.textContent = '';
    try {
        const response = await fetch('/api/logout', { method: 'POST', credentials: 'same-origin' });
        if (response.ok) location.href = '/login/';
        else alertText.textContent = response.status >= 500 ? 'The site is unavailable. Try again in a moment.' : 'Couldn\'t log you out. Try again.';
    } catch {
        alertText.textContent = "Couldn't reach the site. Check your connection and try again.";
    }
});
