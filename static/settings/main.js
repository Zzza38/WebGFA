function recordCloakerOpening() {
    if (location.hash !== "#about-blank") return;
    fetch("/api/recommendation-event", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "tool", name: "Cloaker" }),
        keepalive: true,
    }).catch(() => {});
}
window.addEventListener("hashchange", recordCloakerOpening);
recordCloakerOpening();

// Customization menu
let isCusMenuOpen = false;
function handleCustomization() {
    isCusMenuOpen = !isCusMenuOpen; // Toggle the menu state
    let button = document.getElementById('cus-toggleMenu');
    let menu = document.getElementById('cus-menu');
    let defaultColors = config.defaultColors;

    // The site shows its default colors while all of them match (static/assets/js/site.js), so the pickers must too.
    const saved = Object.keys(defaultColors).map(key => localStorage.getItem(`cus-${key}Color`));
    if (!saved[0] || saved.every(color => color === saved[0])) {
        Object.values(defaultColors).forEach((color, i) => {
            const keyName = Object.keys(defaultColors)[i];
            localStorage.setItem(`cus-${keyName}Color`, color);
        });
    }

    if (isCusMenuOpen) {
        menu.style.display = ''; // Show menu
        button.innerText = 'Close customization menu';
        document.getElementById('cus-resetDefault').addEventListener('click', resetToDefaultColors);

        // Set the initial color of each picker from localStorage
        Object.keys(pickrs).forEach((key) => {
            const color = localStorage.getItem(`cus-${key}Color`);
            pickrs[key].setColor(color);
        });
    } else {
        menu.style.display = 'none'; // Hide menu
        button.innerText = 'Open customization menu';
    }
}
function resetToDefaultColors() {
    let defaultColors = {
        main: "#007bff",
        mainText: "#ffffff",
        buttonText: "#ffffff",
        bg: "#000000"
    };
    Object.keys(pickrs).forEach((key) => {
        pickrs[key].setColor(defaultColors[key]);
        localStorage.setItem(`cus-${key}Color`, defaultColors[key]);
    });
    // Default values mean "use the theme", so this restores the stock look right away.
    window.WebGFA?.applyCustomization?.();
}
function handleColorChange(picker, color) {
    const name = picker.options.el.id.split('-')[1];
    if (!color) {
        // The "clear" button saves null, and so does showing a color that was never saved. Clearing goes back to the
        // default, which Pickr then saves like any other color.
        const original = config.defaultColors[name.replace(/Color$/, '')];
        if (original && localStorage.getItem(`cus-${name}`)) picker.setColor(original);
        return;
    }
    let colorValue = color.toHEXA().toString();
    localStorage.setItem(`cus-${name}`, colorValue);

    // /assets/js/site.js maps the saved colors onto the theme's CSS variables.
    window.WebGFA?.applyCustomization?.();
}
function loadCustomization() {
    Object.keys(pickrs).forEach((key) => {
        const color = localStorage.getItem(`cus-${key}Color`);
        pickrs[key].setColor(color);
    });
}
const pickrOptions = {
    theme: 'classic',
    default: '#000000',
    swatches: [
        '#F44336', '#E91E63', '#9C27B0', '#673AB7', '#3F51B5', '#2196F3', '#03A9F4', '#00BCD4', '#009688', '#4CAF50', '#8BC34A', '#CDDC39', '#FFEB3B', '#FFC107', '#FF9800', '#FF5722', '#795548', '#9E9E9E', '#607D8B'
    ],
    components: {
        preview: true,
        opacity: true,
        hue: true,
        interaction: {
            hex: true,
            rgba: true,
            hsla: true,
            hsva: true,
            cmyk: true,
            input: true,
            clear: true,
            save: true
        }
    }
};

// Cloaking
document.addEventListener('DOMContentLoaded', () => {
    const cloakPresets = {
        'WebGFA': {
            icoAB: '/favicon.ico',
            nameAB: 'WеbGFА'
        },
        'Clever': {
            icoAB: '/assets/media/images/icons/clever.png',
            nameAB: 'Clever | Portal'
        },
        'Canvas': {
            icoAB: '/assets/media/images/icons/canvas.png',
            nameAB: 'Dashboard'
        },
        'Edpuzzle': {
            icoAB: '/assets/media/images/icons/edpuzzle.png',
            nameAB: 'Edpuzzle'
        },
        'Google': {
            icoAB: '/assets/media/images/icons/google.png',
            nameAB: 'Google'
        },
        'Google Meet': {
            icoAB: '/assets/media/images/icons/google-meet.png',
            nameAB: 'Google Meet'
        },
        'Classroom': {
            icoAB: '/assets/media/images/icons/classroom.png',
            nameAB: 'Home'
        },
        'Drive': {
            icoAB: '/assets/media/images/icons/drive.png',
            nameAB: 'My Drive - Google Drive'
        },
        'Google Docs': {
            icoAB: '/assets/media/images/google-docs.ico',
            nameAB: 'Google Docs'
        },
        'Google Slides': {
            icoAB: '/assets/media/images/google-slides.ico',
            nameAB: 'Google Slides'
        },
        'Gmail': {
            icoAB: '/assets/media/images/icons/gmail.png',
            nameAB: 'Gmail'
        },
        'Khan': {
            icoAB: '/assets/media/images/icons/khan.png',
            nameAB: 'Dashboard | Khan Academy'
        },
        'Campus': {
            icoAB: '/assets/media/images/icons/campus.png',
            nameAB: 'Infinite Campus'
        },
        'IXL': {
            icoAB: '/assets/media/images/icons/ixl.png',
            nameAB: 'IXL | Dashboard'
        },
        'LinkIt': {
            icoAB: '/assets/media/images/linkit.ico',
            nameAB: 'Test Taker'
        },
        'Schoology': {
            icoAB: '/assets/media/images/icons/schoology.png',
            nameAB: 'Home | Schoology'
        },
        'i-Ready Math': {
            icoAB: '/assets/media/images/i-ready.ico',
            nameAB: 'Math To Do, i-Ready'
        },
        'i-Ready Reading': {
            icoAB: '/assets/media/images/i-ready.ico',
            nameAB: 'Reading To Do, i-Ready'
        },
        'ClassLink Login': {
            icoAB: '/assets/media/images/icons/classlink-login.png',
            nameAB: 'Login'
        },
        'Wikipedia': {
            icoAB: '/assets/media/images/icons/wikipedia.png',
            nameAB: 'Wikipedia'
        },
        'Britannica': {
            icoAB: '/assets/media/images/icons/britannica.png',
            nameAB: 'Encyclopedia Britannica | Britannica'
        },
        'Ducksters': {
            icoAB: '/assets/media/images/icons/ducksters.png',
            nameAB: 'Ducksters'
        },
        'Minga': {
            icoAB: '/assets/media/images/icons/minga.png',
            nameAB: 'Minga – Creating Amazing Schools'
        },
        'i-Ready Learning Games': {
            icoAB: '/assets/media/images/i-ready.ico',
            nameAB: 'Learning Games, i-Ready'
        },
        'NoRedInk Home': {
            icoAB: '/assets/media/images/noredink.webp',
            nameAB: 'Student Home | NoRedInk'
        },
        'Newsela Binder': {
            icoAB: '/assets/media/images/icons/newsela.png',
            nameAB: 'Newsela | Binder'
        },
        'Newsela Assignments': {
            icoAB: '/assets/media/images/icons/newsela.png',
            nameAB: 'Newsela | Assignments'
        },
        'Newsela Home': {
            icoAB: '/assets/media/images/icons/newsela.png',
            nameAB: 'Newsela | Instructional Content Platform'
        },
        'PowerSchool Sign In': {
            icoAB: '/assets/media/images/icons/powerschool.png',
            nameAB: 'Student and Parent Sign In'
        },
        'PowerSchool Grades and Attendance': {
            icoAB: '/assets/media/images/icons/powerschool.png',
            nameAB: 'Grades and Attendance'
        },
        'PowerSchool Teacher Comments': {
            icoAB: '/assets/media/images/icons/powerschool.png',
            nameAB: 'Teacher Comments'
        },
        'PowerSchool Standards Grades': {
            icoAB: '/assets/media/images/icons/powerschool.png',
            nameAB: 'Standards Grades'
        },
        'PowerSchool Attendance': {
            icoAB: '/assets/media/images/icons/powerschool.png',
            nameAB: 'Attendance'
        },
        'Nearpod': {
            icoAB: '/assets/media/images/icons/nearpod.png',
            nameAB: 'Nearpod'
        },
        'StudentVUE': {
            icoAB: '/assets/media/images/studentvue.ico',
            nameAB: 'StudentVUE'
        },
        'Quizlet Home': {
            icoAB: '/assets/media/images/quizlet.webp',
            nameAB: 'Flashcards, learning tools and textbook solutions | Quizlet'
        },
        'Google Forms Locked Mode': {
            icoAB: '/assets/media/images/icons/googleforms.png',
            nameAB: 'Start your quiz'
        },
        'DeltaMath': {
            icoAB: '/assets/media/images/icons/deltamath.png',
            nameAB: 'DeltaMath'
        },
        'Kami': {
            icoAB: '/assets/media/images/icons/kami.png',
            nameAB: 'Kami'
        },
        'GoGuardian Admin Restricted': {
            icoAB: '/assets/media/images/icons/goguardian-lock.png',
            nameAB: 'Restricted'
        },
        'GoGuardian Teacher Block': {
            icoAB: '/assets/media/images/icons/goguardian.png',
            nameAB: 'Uh oh!'
        },
        'World History Encyclopedia': {
            icoAB: '/assets/media/images/icons/worldhistoryencyclopedia.png',
            nameAB: 'World History Encyclopedia'
        }
    };

    const customSelectTrigger = document.querySelector('.cloak-select .wg-select__trigger');
    const customOptions = document.querySelector('#cloak-options');
    const customSelect = customSelectTrigger.parentElement;
    const cloakValue = document.getElementById('cloak-value');
    const cloakIcon = customSelectTrigger.querySelector('.cloak-icon');
    const cloakStatus = document.getElementById('cloak-status');
    const options = Object.keys(cloakPresets).map((key) => {
        const option = document.createElement('div');
        option.classList.add('wg-select__option');
        option.setAttribute('role', 'option');
        option.setAttribute('aria-selected', 'false');
        option.tabIndex = -1;
        option.dataset.value = key;
        const icon = document.createElement('img');
        icon.loading = 'lazy'; // The list starts closed.
        icon.src = cloakPresets[key].icoAB;
        icon.alt = '';
        option.append(icon, window.WebGFA?.filterSafe?.(key) ?? key);
        customOptions.appendChild(option);
        return option;
    });

    function chooseCloak(key) {
        cloakValue.textContent = window.WebGFA?.filterSafe?.(key) ?? key;
        cloakIcon.src = cloakPresets[key].icoAB;
        cloakIcon.hidden = false;
        options.forEach(option => {
            option.setAttribute('aria-selected', String(option.dataset.value === key));
        });
    }

    // Show the cloak that is already saved.
    const savedTitle = localStorage.getItem('nameAB');
    const savedIcon = localStorage.getItem('icoAB');
    const savedCloak = Object.keys(cloakPresets).find(key =>
        cloakPresets[key].nameAB === savedTitle && cloakPresets[key].icoAB === savedIcon);
    if (savedCloak || !savedTitle || (savedTitle === 'The Site' && savedIcon === '/favicon.ico')) {
        chooseCloak(savedCloak ?? 'WebGFA');
    }

    function openCloaks(fallback) {
        customSelect.classList.add('is-open');
        customSelectTrigger.setAttribute('aria-expanded', 'true');
        const selected = customOptions.querySelector('[aria-selected="true"]');
        (selected ?? fallback).focus();
    }

    function closeCloaks(returnFocus = false) {
        customSelect.classList.remove('is-open');
        customSelectTrigger.setAttribute('aria-expanded', 'false');
        if (returnFocus) customSelectTrigger.focus();
    }

    function saveCloak(key) {
        chooseCloak(key);
        const preset = cloakPresets[key];
        if (window.frameElement?.id === 'webgfa-page' && window.parent.location.href === 'about:blank') {
            const tab = window.parent.document;
            tab.title = preset.nameAB;
            const favicon = tab.querySelector('link[rel="icon"]');
            if (favicon) favicon.href = new URL(preset.icoAB, window.location.href).href;
        }
        localStorage.setItem('nameAB', preset.nameAB);
        localStorage.setItem('icoAB', preset.icoAB);
        // Save it to the account too, so the launcher, the site and other devices show the same cloak.
        localStorage.setItem('webgfa-cloak-at', String(Date.now()));
        // The toolbar uploads it later if this fails (static/assets/js/about-blank-navigation.js).
        const user = document.querySelector('meta[name="webgfa-user"]')?.content;
        try {
            // An empty owner is a guest. Older versions kept none, so without one it could be anyone's.
            const owner = user && user !== 'guest' ? user : '';
            localStorage.setItem('webgfa-cloak-owner', owner);
            if (owner) localStorage.setItem('webgfa-cloak-pending', owner);
            else localStorage.removeItem('webgfa-cloak-pending');
        } catch { /* full storage: still upload it now */ }
        fetch('/api/cloak', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: preset.nameAB, icon: preset.icoAB }),
        }).then(res => res.ok ? res.json() : null)
            .then(body => {
                // Another cloak was picked since, and its own upload may have failed.
                if (!body?.cloak || localStorage.getItem('nameAB') !== preset.nameAB) return;
                localStorage.setItem('webgfa-cloak-at', String(body.cloak.updatedAt));
                localStorage.removeItem('webgfa-cloak-pending');
            })
            .catch(() => {});
        cloakStatus.textContent = `Saved “${key}”.`;
        closeCloaks(true);
    }

    customSelectTrigger.addEventListener('click', () => {
        if (customSelect.classList.contains('is-open')) {
            closeCloaks(true);
        } else {
            openCloaks(options[0]);
        }
    });

    customSelectTrigger.addEventListener('keydown', (e) => {
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
        e.preventDefault();
        openCloaks(e.key === 'ArrowDown' ? options[0] : options.at(-1));
    });

    customOptions.addEventListener('keydown', (e) => {
        const index = options.indexOf(e.target);
        switch (e.key) {
            case 'ArrowDown':
                options[Math.min(index + 1, options.length - 1)].focus();
                break;
            case 'ArrowUp':
                options[Math.max(index - 1, 0)].focus();
                break;
            case 'Home':
                options[0].focus();
                break;
            case 'End':
                options.at(-1).focus();
                break;
            case 'Enter':
            case ' ':
                saveCloak(e.target.dataset.value);
                break;
            case 'Escape':
                closeCloaks(true);
                break;
            case 'Tab':
                setTimeout(closeCloaks, 0);
                return;
            default:
                return;
        }
        e.preventDefault();
    });

    customSelect.addEventListener('focusout', (e) => {
        if (!customSelect.contains(e.relatedTarget)) closeCloaks();
    });

    document.addEventListener('click', (e) => {
        if (!customSelect.contains(e.target)) closeCloaks();
    });

    customOptions.addEventListener('click', (e) => {
        const option = e.target.closest('.wg-select__option');
        if (option) saveCloak(option.dataset.value);
    });
});

const pickrs = {};
const customizationToggle = document.getElementById('cus-toggleMenu');
function customizationUnavailable() {
    customizationToggle.textContent = 'Color customization unavailable';
}
function setUpPickers() {
    if (typeof window.Pickr?.create !== 'function') return customizationUnavailable();
    for (const key of ['main', 'mainText', 'buttonText', 'bg']) {
        const picker = window.Pickr.create({
            el: `#cus-${key}Color`,
            ...pickrOptions
        });
        pickrs[key] = picker;
        picker.on('save', (color) => handleColorChange(picker, color));
    }
    customizationToggle.addEventListener('click', handleCustomization);
    customizationToggle.disabled = false;
    setTimeout(loadCustomization, 1);
}
// The button in the page starts disabled and waits for this. Everything else here works without it.
const pickrScript = document.createElement('script');
pickrScript.src = 'https://cdn.jsdelivr.net/npm/@simonwep/pickr@1.10.3/dist/pickr.min.js';
pickrScript.addEventListener('load', setUpPickers);
pickrScript.addEventListener('error', customizationUnavailable);
document.head.append(pickrScript);



// Panic key: record a key or combo and the site it sends you to. /assets/js/panic-key.js does the redirecting.
(() => {
    const panic = window.WebGFA?.panic;
    const section = document.getElementById('panic');
    if (!section) return;
    const comboLabel = document.getElementById('panic-combo');
    const setButton = document.getElementById('panic-set');
    const offButton = document.getElementById('panic-off');
    const form = document.getElementById('panic-url-form');
    const urlInput = document.getElementById('panic-url');
    const presets = [...section.querySelectorAll('.panic-preset')];
    const status = document.getElementById('panic-status');
    if (!panic) {
        setButton.disabled = true;
        status.textContent = 'The panic key script did not load. Reload the page to try again.';
        status.classList.add('is-error');
        return;
    }

    function say(message, isError = false) {
        status.textContent = message;
        status.classList.toggle('is-error', isError);
    }

    function render() {
        const settings = panic.read();
        comboLabel.textContent = settings ? panic.describe(settings.combo) : 'Off';
        offButton.hidden = !settings;
        setButton.textContent = settings ? 'Change key' : 'Set key';
        const url = panic.normalizeUrl(localStorage.getItem('panicUrl')) ?? panic.defaultUrl;
        if (document.activeElement !== urlInput) urlInput.value = url;
        for (const preset of presets) preset.setAttribute('aria-pressed', String(preset.dataset.url + '/' === url || preset.dataset.url === url));
    }

    function stopListening() {
        panic.capturing = false;
        comboLabel.classList.remove('is-listening');
        window.removeEventListener('keydown', capture, true);
        render();
    }

    function capture(event) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (panic.modifierCodes.test(event.code)) return; // Wait for the real key.
        if (event.code === 'Escape' && !event.ctrlKey && !event.altKey && !event.shiftKey && !event.metaKey) {
            stopListening();
            say('No changes made.');
            return;
        }
        // Some on-screen keyboards send no key code, and Ctrl+Alt+Shift+D opens the debug menu (panic-key.js).
        if (!event.code || (event.code === 'KeyD' && event.ctrlKey && event.altKey && event.shiftKey && !event.metaKey)) {
            say("That key can't be used. Try another one.", true);
            return;
        }
        const combo = { code: event.code, key: event.key, ctrl: event.ctrlKey, alt: event.altKey, shift: event.shiftKey, meta: event.metaKey };
        try {
            localStorage.setItem('panicKey', JSON.stringify(combo));
            if (!localStorage.getItem('panicUrl')) localStorage.setItem('panicUrl', panic.defaultUrl);
        } catch {
            stopListening();
            say("Couldn't save the key. This browser is blocking storage.", true);
            return;
        }
        stopListening();
        const plain = !combo.ctrl && !combo.alt && !combo.meta;
        say(`Saved. Press ${panic.describe(combo)} anywhere to leave.` + (plain ? ' It stays quiet while you type in a text box.' : ''));
    }

    setButton.addEventListener('click', () => {
        panic.capturing = true;
        comboLabel.textContent = 'Press a key…';
        comboLabel.classList.add('is-listening');
        say('Press the key or combo you want. Esc cancels.');
        window.addEventListener('keydown', capture, true);
    });

    offButton.addEventListener('click', () => {
        stopListening();
        try { localStorage.removeItem('panicKey'); } catch { /* nothing saved to remove */ }
        render();
        say('Panic key turned off.');
    });

    function saveUrl(value) {
        if (panic.capturing) stopListening(); // Safari doesn't focus a clicked button.
        const url = panic.normalizeUrl(value);
        if (!url) {
            say('Enter a full web address, like https://classroom.google.com.', true);
            return;
        }
        try {
            localStorage.setItem('panicUrl', url);
        } catch {
            say("Couldn't save the site. This browser is blocking storage.", true);
            return;
        }
        urlInput.value = url;
        render();
        say(`Panic key sends you to ${new URL(url).hostname}.`);
    }

    // Keys typed in the address box are not the panic key.
    form.addEventListener('focusin', () => {
        if (!panic.capturing) return;
        stopListening();
        say('No changes made.');
    });
    form.addEventListener('submit', event => {
        event.preventDefault();
        saveUrl(urlInput.value);
    });
    for (const preset of presets) preset.addEventListener('click', () => saveUrl(preset.dataset.url));
    window.addEventListener('storage', event => {
        if ([null, 'panicKey', 'panicUrl'].includes(event.key)) render();
    });
    render();
})();
