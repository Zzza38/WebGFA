// Global variables
let currentUser = null;
let allUsers = [];
let filteredUsers = [];
let userSort = { key: 'username', dir: 'asc' };

// Initialize on page load
document.addEventListener('DOMContentLoaded', async () => {
    await init();
});

async function init() {
    // Fetch current user for display
    currentUser = await fetchCurrentUser();

    // Show username
    document.getElementById('admin-username').textContent = `Logged in as: ${currentUser || 'Unknown'}`;

    // Setup event listeners
    setupTabs();
    setupModals();
    setupUserManagement();
    setupSystem();

    // Load initial data
    await loadUsers();
}

// Fetch current user
async function fetchCurrentUser() {
    try {
        const response = await fetch('/api/get-user');
        if (!response.ok) return null;

        const data = await response.json();
        return data.user;
    } catch (error) {
        console.error('Error fetching user:', error);
        return null;
    }
}

// Tab switching
function setupTabs() {
    document.querySelectorAll('.tab-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const tab = btn.dataset.tab;
            switchTab(tab);
        });
    });
}

function switchTab(tabName) {
    // Hide all panels
    document.querySelectorAll('.tab-panel').forEach(panel => {
        panel.classList.remove('active');
    });

    // Remove active class from all buttons
    document.querySelectorAll('.tab-btn').forEach(btn => {
        btn.classList.remove('active');
    });

    // Show selected panel
    document.getElementById(`${tabName}-tab`).classList.add('active');

    // Activate selected button
    document.querySelector(`[data-tab="${tabName}"]`).classList.add('active');
    // Dashboard and Game Stats load themselves from insights.js.
}

// Modal management
function setupModals() {
    // Close modal when clicking outside or on cancel button
    document.querySelectorAll('.modal').forEach(modal => {
        modal.addEventListener('click', (e) => {
            if (e.target === modal) {
                closeModal(modal.id);
            }
        });
    });

    document.querySelectorAll('.modal-close').forEach(btn => {
        btn.addEventListener('click', () => {
            const modal = btn.closest('.modal');
            closeModal(modal.id);
        });
    });

    // ESC key to close modals
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            document.querySelectorAll('.modal.active').forEach(modal => {
                closeModal(modal.id);
            });
        }
    });
}

let modalOpener = null;

function openModal(modalId) {
    const modal = document.getElementById(modalId);
    modalOpener = document.activeElement;
    modal.classList.add('active');
    // Keyboard users land in the dialog: its first field, or its main button.
    const first = modal.querySelector('input:not([type="hidden"]), select, textarea, .primary-btn');
    first?.focus();
}

function closeModal(modalId) {
    const modal = document.getElementById(modalId);
    if (!modal.classList.contains('active')) return;
    modal.classList.remove('active');
    modal.dispatchEvent(new Event('modal-close'));
    if (!document.querySelector('.modal.active') && modalOpener?.isConnected) modalOpener.focus();
}

// The admin page's own confirm and notice dialog, so nothing falls back to the browser's alert() or confirm().
// adminDialog({ title, message, confirmLabel, danger, cancel }) resolves true for the main button and false otherwise.
function adminDialog({ title, message = '', confirmLabel = 'OK', danger = false, cancel = true }) {
    const modal = document.getElementById('admin-dialog');
    const ok = document.getElementById('admin-dialog-ok');
    const no = document.getElementById('admin-dialog-cancel');
    document.getElementById('admin-dialog-title').textContent = title;
    document.getElementById('admin-dialog-message').textContent = message;
    document.getElementById('admin-dialog-message').hidden = !message;
    ok.textContent = confirmLabel;
    ok.className = danger ? 'danger-btn' : 'primary-btn';
    no.hidden = !cancel;
    return new Promise(resolve => {
        let answer = false;
        const choose = () => { answer = true; closeModal('admin-dialog'); };
        ok.addEventListener('click', choose, { once: true });
        modal.addEventListener('modal-close', () => {
            ok.removeEventListener('click', choose);
            resolve(answer);
        }, { once: true });
        openModal('admin-dialog');
        ok.focus();
    });
}
window.adminDialog = adminDialog;

// ===== USER MANAGEMENT =====

function setupUserManagement() {
    // Search functionality
    document.getElementById('user-search').addEventListener('input', (e) => {
        const query = e.target.value.toLowerCase();
        filteredUsers = allUsers.filter(u =>
            u.username.toLowerCase().includes(query) ||
            (u.email || '').toLowerCase().includes(query) ||
            u.permissions.toLowerCase().includes(query)
        );
        renderUsersTable(filteredUsers);
    });

    // Sortable columns
    document.querySelectorAll('#users-table th[data-sort] button').forEach(button => {
        button.addEventListener('click', () => {
            const key = button.parentElement.dataset.sort;
            const numeric = ['plays', 'playtimeMs', 'lastPlayed', 'coins'].includes(key);
            userSort = userSort.key === key
                ? { key, dir: userSort.dir === 'asc' ? 'desc' : 'asc' }
                : { key, dir: numeric ? 'desc' : 'asc' };
            renderUsersTable(filteredUsers);
        });
    });

    // Create user button
    document.getElementById('create-user-btn').addEventListener('click', () => {
        document.getElementById('create-user-form').reset();
        openModal('create-user-modal');
    });

    // Create user form submit
    document.getElementById('create-user-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        await createUser();
    });

    // Edit user form submit
    document.getElementById('edit-user-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        await updateUser();
    });

    // Manage coins form submit
    document.getElementById('manage-coins-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        await updateCoins();
    });
}

// With the default off (data.defaultOn false), an account self-plays only if an admin switched it on.
function selfplayOn(data, username) {
    return data.defaultOn === false
        ? (data.optIns ?? []).some(entry => entry.username === username)
        : !data.optOuts.some(entry => entry.username === username);
}

async function loadUsers() {
    try {
        const [response, selfplay] = await Promise.all([
            fetch('/api/admin-get-users'),
            fetch('/api/admin-selfplay-optouts', { cache: 'no-store' }).then(async response =>
                response.ok ? await response.json() : null
            ).catch(() => null),
        ]);
        const optOuts = selfplay?.optOuts;
        if (!response.ok) throw new Error('Failed to load users');

        const data = await response.json();
        allUsers = data.users;
        if (optOuts) {
            const cores = new Map((selfplay.cores ?? []).map(entry => [entry.username, entry.cores]));
            for (const user of allUsers) {
                user.selfplay = selfplayOn(selfplay, user.username);
                user.selfplayCores = cores.get(user.username) ?? null;
            }
        }
        filteredUsers = allUsers;
        renderUsersTable(filteredUsers);
    } catch (error) {
        console.error('Error loading users:', error);
        document.getElementById('users-tbody').innerHTML = '<tr><td colspan="10" class="in-empty">Users couldn\'t load. Reload the page to try again.</td></tr>';
    }
}

function sortUsers(users) {
    const { key, dir } = userSort;
    const value = user => key === 'creationDate' ? Date.parse(user.creationDate) || 0 : user[key] ?? 0;
    return [...users].sort((a, b) => {
        const x = value(a), y = value(b);
        const order = typeof x === 'string' ? x.localeCompare(y, undefined, { sensitivity: 'base' }) : x - y;
        return dir === 'asc' ? order : -order;
    });
}

function renderUsersTable(users) {
    const tbody = document.getElementById('users-tbody');
    document.querySelectorAll('#users-table th[data-sort]').forEach(th => {
        th.setAttribute('aria-sort', th.dataset.sort === userSort.key ? (userSort.dir === 'asc' ? 'ascending' : 'descending') : 'none');
    });

    if (users.length === 0) {
        tbody.innerHTML = '<tr><td colspan="10" class="in-empty">No users match that search.</td></tr>';
        return;
    }

    tbody.innerHTML = sortUsers(users).map(user => `
        <tr>
            <td>
                <button type="button" class="in-link in-user" data-player="account:${escapeHtml(user.username)}" title="Open player analytics"><strong title="${escapeHtml(user.username)}">${escapeHtml(user.username)}</strong></button>
                <div class="password-container">
                    <span class="password-text" data-password="${escapeHtml(user.password)}">••••••••</span>
                    <button type="button" class="password-toggle" title="Show or hide password" aria-label="Show or hide ${escapeHtml(user.username)}'s password">
                        <svg class="eye-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path>
                            <circle cx="12" cy="12" r="3"></circle>
                        </svg>
                    </button>
                </div>
            </td>
            <td>${renderPermissionBadge(user.permissions)}${user.renameRequired ? '<span class="badge badge-test" title="Has to choose a new username before using the site">New name required</span>' : ''}</td>
            <td>${user.selfplay === undefined ? '<span class="cell-empty">Unavailable</span>' : `
                <label class="in-check">
                    <input type="checkbox" class="selfplay-toggle" data-username="${escapeHtml(user.username)}"
                        aria-label="Allow self-play for ${escapeHtml(user.username)}" ${user.selfplay ? 'checked' : ''}
                        ${savingSelfplay.has(user.username) ? 'disabled' : ''}>
                    ${user.selfplay ? 'On' : 'Off'}
                </label>
                ${renderCoresPicker(user)}`}</td>
            <td class="num">${Number(user.plays || 0).toLocaleString()}</td>
            <td class="num">${user.playtimeMs ? window.WebGFA.formatPlaytime(user.playtimeMs) : '—'}</td>
            <td class="num">${user.lastPlayed ? formatDate(user.lastPlayed) : '—'}</td>
            <td class="num">${user.coins}</td>
            <td>${user.email ? `<span class="cell-truncate" title="${escapeHtml(user.email)}">${escapeHtml(user.email)}</span>` : '<span class="cell-empty">—</span>'}</td>
            <td>${user.creationDate ? formatDate(user.creationDate) : '<span class="cell-empty">—</span>'}</td>
            <td>
                <div class="row-actions">
                    <button type="button" class="small-btn edit-user-btn" data-username="${escapeHtml(user.username)}">Edit</button>
                    <button type="button" class="small-btn coins-btn" data-username="${escapeHtml(user.username)}">Coins</button>
                    <button type="button" class="danger-btn delete-user-btn" data-username="${escapeHtml(user.username)}">Delete</button>
                </div>
            </td>
        </tr>
    `).join('');

    // Event delegation - attach listeners after rendering
    attachUserTableListeners();
}

const savingSelfplay = new Set();
const CORE_CHOICES = [1, 2, 3, 4, 6, 8, 12, 16];

// How many CPU cores this account's self-play may use. Auto is bg.js's own choice (1 core).
function renderCoresPicker(user) {
    const choices = user.selfplayCores && !CORE_CHOICES.includes(user.selfplayCores)
        ? [...CORE_CHOICES, user.selfplayCores].sort((a, b) => a - b) : CORE_CHOICES;
    return `<select class="selfplay-cores" data-username="${escapeHtml(user.username)}"
        aria-label="Self-play cores for ${escapeHtml(user.username)}" ${savingSelfplay.has(user.username) ? 'disabled' : ''}>
        <option value="" ${user.selfplayCores ? '' : 'selected'}>Auto (1 core)</option>
        ${choices.map(n => `<option value="${n}" ${user.selfplayCores === n ? 'selected' : ''}>${n} ${n === 1 ? 'core' : 'cores'}</option>`).join('')}
    </select>`;
}

async function saveCores(picker) {
    const username = picker.dataset.username;
    savingSelfplay.add(username);
    picker.disabled = true;
    try {
        const response = await fetch('/api/admin-selfplay-cores', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username, cores: picker.value ? Number(picker.value) : null }),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'Could not update self-play cores.');
        const user = allUsers.find(user => user.username === username);
        if (user) user.selfplayCores = data.cores.find(entry => entry.username === username)?.cores ?? null;
    } catch (error) {
        showError(error.message);
    } finally {
        savingSelfplay.delete(username);
        renderUsersTable(filteredUsers);
    }
}

async function saveSelfplay(toggle) {
    const username = toggle.dataset.username;
    savingSelfplay.add(username);
    toggle.disabled = true;
    try {
        const response = await fetch('/api/admin-selfplay-optout', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username, optedOut: !toggle.checked }),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'Could not update self-play.');
        const user = allUsers.find(user => user.username === username);
        if (user) user.selfplay = selfplayOn(data, username);
    } catch (error) {
        showError(error.message);
    } finally {
        savingSelfplay.delete(username);
        renderUsersTable(filteredUsers);
    }
}

function attachUserTableListeners() {
    const tbody = document.getElementById('users-tbody');

    // Remove old listeners by cloning and replacing (simple approach)
    const newTbody = tbody.cloneNode(true);
    tbody.parentNode.replaceChild(newTbody, tbody);

    // Attach new listeners with event delegation
    newTbody.addEventListener('change', event => {
        if (event.target.matches('.selfplay-toggle')) saveSelfplay(event.target);
        if (event.target.matches('.selfplay-cores')) saveCores(event.target);
    });
    newTbody.addEventListener('click', (e) => {
        const target = e.target;
        const username = target.dataset.username;

        // Handle password toggle
        if (target.classList.contains('password-toggle') || target.closest('.password-toggle')) {
            const button = target.closest('.password-toggle') || target;
            const container = button.closest('.password-container');
            const passwordText = container.querySelector('.password-text');
            const actualPassword = passwordText.dataset.password;

            if (passwordText.textContent === '••••••••') {
                passwordText.textContent = actualPassword;
            } else {
                passwordText.textContent = '••••••••';
            }
            return;
        }

        if (!username) return;

        if (target.classList.contains('edit-user-btn')) {
            openEditUserModal(username);
        } else if (target.classList.contains('coins-btn')) {
            openCoinsModal(username);
        } else if (target.classList.contains('delete-user-btn')) {
            deleteUser(username);
        }
    });
}

function roles(permissions) {
    return String(permissions || '').split(',').map(role => role.trim()).filter(Boolean);
}

function isTestAccount(permissions) {
    return roles(permissions).some(role => role.toLowerCase() === 'test');
}

// Rebuilds the permission list from the form, keeping any other roles the account already has.
function withRoles(permissions, { admin, test }) {
    const kept = roles(permissions).filter(role => !['admin', 'test'].includes(role.toLowerCase()));
    if (admin) kept.unshift('admin');
    if (test) kept.push('test');
    return kept.join(',');
}

function renderPermissionBadge(permissions) {
    const role = permissions?.includes('admin')
        ? '<span class="badge badge-admin">Admin</span>'
        : '<span class="badge badge-regular">Regular</span>';
    return isTestAccount(permissions)
        ? role + '<span class="badge badge-test" title="Test account: hidden from analytics">Test</span>'
        : role;
}

async function createUser() {
    const username = document.getElementById('new-username').value.trim();
    const password = document.getElementById('new-password').value;
    const email = document.getElementById('new-email').value.trim();
    const permissions = withRoles('', {
        admin: document.getElementById('new-permissions').value === 'admin',
        test: document.getElementById('new-test').checked,
    });
    const coins = parseInt(document.getElementById('new-coins').value) || 100;

    try {
        const response = await fetch('/api/admin-create-user', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username, password, email, permissions, coins })
        });

        const data = await response.json();

        if (!response.ok) {
            throw new Error(data.error || 'Failed to create user');
        }

        closeModal('create-user-modal');
        await loadUsers();
        showSuccess(`User "${username}" created successfully!`);
    } catch (error) {
        console.error('Error creating user:', error);
        showError(error.message);
    }
}

function openEditUserModal(username) {
    const user = allUsers.find(u => u.username === username);
    if (!user) return;

    document.getElementById('edit-username').value = username;
    document.getElementById('edit-username-display').textContent = username;
    document.getElementById('edit-new-username').value = username;
    document.getElementById('edit-rename-required').checked = Boolean(user.renameRequired);
    document.getElementById('edit-permissions').value = user.permissions.includes('admin') ? 'admin' : '';
    document.getElementById('edit-test').checked = isTestAccount(user.permissions);
    document.getElementById('edit-password').value = '';
    document.getElementById('edit-email').value = user.email || '';
    document.getElementById('current-coins-display').textContent = user.coins;

    openModal('edit-user-modal');
}

async function updateUser() {
    let username = document.getElementById('edit-username').value;
    const newUsername = document.getElementById('edit-new-username').value.trim();
    const renameRequired = document.getElementById('edit-rename-required').checked;
    const wasRequired = Boolean(allUsers.find(u => u.username === username)?.renameRequired);
    const permissions = withRoles(allUsers.find(u => u.username === username)?.permissions, {
        admin: document.getElementById('edit-permissions').value === 'admin',
        test: document.getElementById('edit-test').checked,
    });
    const newPassword = document.getElementById('edit-password').value;
    const email = document.getElementById('edit-email').value.trim();
    const oldEmail = allUsers.find(u => u.username === username)?.email || '';

    try {
        // Save the email first so a taken or malformed address stops the save with a clear reason.
        if (email !== oldEmail) {
            const emailResponse = await fetch('/api/admin-update-email', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username, email })
            });
            if (!emailResponse.ok) {
                const { error } = await emailResponse.json().catch(() => ({}));
                showError(error || 'Failed to update email');
                return;
            }
        }

        // Rename first, so the rest of the edits go to the new name. Asking for a new name keeps the old one
        // as a login that only leads to the rename screen.
        if (newUsername && newUsername !== username) {
            const response = await fetch('/api/admin-rename-user', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username, newUsername, requireNewName: renameRequired })
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) {
                showError(data.error || 'Failed to rename the account');
                return;
            }
            username = data.username;
        }
        if (renameRequired !== wasRequired) {
            const response = await fetch('/api/admin-require-rename', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username, required: renameRequired })
            });
            if (!response.ok) {
                const { error } = await response.json().catch(() => ({}));
                showError(error || 'Failed to change the rename requirement');
                return;
            }
        }

        // Update permissions
        await fetch('/api/admin-update-permissions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username, permissions })
        });

        // Update password if provided
        if (newPassword) {
            await fetch('/api/admin-reset-password', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username, newPassword })
            });
        }

        closeModal('edit-user-modal');
        await loadUsers();
        showSuccess(`User "${username}" updated successfully!`);
    } catch (error) {
        console.error('Error updating user:', error);
        showError('Failed to update user');
    }
}

function openCoinsModal(username) {
    const user = allUsers.find(u => u.username === username);
    if (!user) return;

    document.getElementById('coins-username').value = username;
    document.getElementById('coins-username-display').textContent = username;
    document.getElementById('coins-balance-display').textContent = user.coins;
    document.getElementById('coins-amount').value = '';
    document.getElementById('coins-reason').value = '';

    openModal('manage-coins-modal');
}

async function updateCoins() {
    const targetUser = document.getElementById('coins-username').value;
    const amount = parseInt(document.getElementById('coins-amount').value);
    const reason = document.getElementById('coins-reason').value || 'Admin adjustment';

    try {
        const response = await fetch('/api/add-coins', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ targetUser, amount, reason })
        });

        const data = await response.json();

        if (!response.ok) {
            throw new Error(data.error || 'Failed to update coins');
        }

        closeModal('manage-coins-modal');
        await loadUsers();
        showSuccess(`Coins updated for "${targetUser}"!`);
    } catch (error) {
        console.error('Error updating coins:', error);
        showError(error.message);
    }
}

async function deleteUser(username) {
    if (username === currentUser) {
        showError('You cannot delete yourself!');
        return;
    }

    const sure = await adminDialog({
        title: `Delete ${username}?`,
        message: 'This removes the account for good. It can\'t be undone.',
        confirmLabel: 'Delete',
        danger: true,
    });
    if (!sure) return;

    try {
        const response = await fetch('/api/admin-delete-user', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username })
        });

        const data = await response.json();

        if (!response.ok) {
            throw new Error(data.error || 'Failed to delete user');
        }

        await loadUsers();
        showSuccess(`User "${username}" deleted successfully!`);
    } catch (error) {
        console.error('Error deleting user:', error);
        showError(error.message);
    }
}

// ===== SYSTEM TOOLS =====

function setupSystem() {
    document.getElementById('export-db-btn').addEventListener('click', exportDatabase);
    document.getElementById('download-logs-btn').addEventListener('click', downloadLogs);
}

async function exportDatabase() {
    try {
        const response = await fetch('/api/admin-export-database');
        if (!response.ok) throw new Error('Failed to export database');

        const blob = await response.blob();
        const url = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `database-backup-${new Date().toISOString().split('T')[0]}.json`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        window.URL.revokeObjectURL(url);

        showSuccess('Database exported successfully!');
    } catch (error) {
        console.error('Error exporting database:', error);
        showError('Failed to export database');
    }
}

function downloadLogs() {
    window.location.href = '/api/getCSV';
}

// ===== UTILITY FUNCTIONS =====

function formatDate(dateString) {
    if (!dateString) return 'N/A';

    const date = new Date(dateString);
    const now = new Date();
    const diffMs = now - date;
    const diffMins = Math.floor(diffMs / 60000);
    const diffHours = Math.floor(diffMs / 3600000);
    const diffDays = Math.floor(diffMs / 86400000);

    if (diffMins < 1) return 'Just now';
    if (diffMins < 60) return `${diffMins}m ago`;
    if (diffHours < 24) return `${diffHours}h ago`;
    if (diffDays < 7) return `${diffDays}d ago`;

    return date.toLocaleDateString();
}

function escapeHtml(text) {
    const map = {
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#039;'
    };
    return String(text).replace(/[&<>"']/g, m => map[m]);
}

function showSuccess(message) {
    adminDialog({ title: 'Done', message, cancel: false });
}

function showError(message) {
    adminDialog({ title: 'That didn\'t work', message, cancel: false });
}
