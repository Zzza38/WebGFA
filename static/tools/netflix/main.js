// Opens www.netflix.com through Scramjet. The setup lives in /assets/js/scramjet-app.js, shared with Spotify and
// TikTok. Everything goes through the relay (src/spotify-web.ts): pages, login, the player's manifest and Widevine
// licence requests (www.netflix.com and its web.ws.prod.cloud.netflix.com websocket) and the video itself
// (*.nflxvideo.net). The browser's own Widevine decrypts it, as it does for Spotify.
const NETFLIX_LOGIN = "https://www.netflix.com/login";
scramjetApp({
    name: "Netflix",
    home: "https://www.netflix.com/",
    domains: ["netflix.com"],
    path: "/tools/netflix/",
    warmup: "https://www.netflix.com/robots.txt",
    frameId: "netflix-frame",
    frameAllow: "encrypted-media; autoplay; fullscreen; picture-in-picture; clipboard-write",
    // Shown by the check below, never by address alone: the sign-in page is the same whether or not it failed.
    signInNotes: [{ id: "password-note", when: () => false, back: NETFLIX_LOGIN }],
});

// Netflix checks a password sign-in with reCAPTCHA Enterprise, which turns down the proxied browser: the page says
// "Something went wrong. Please try again in a few minutes." (the same message the unproxied browser gets when
// reCAPTCHA is blocked). Signing in with only the email, which leads to a sign-in code, skips that check. The frame
// is on this site's origin, so look for that message on the sign-in page and explain.
const appFrame = () => document.getElementById("netflix-frame-host")?.shadowRoot.getElementById("netflix-frame") ?? document.getElementById("netflix-frame"); // In a shadow root.
let leaving = null; // The page someone pressed Back on. It stays in the frame until the next one arrives.
setInterval(() => {
    const frame = appFrame();
    const note = document.getElementById("password-note");
    if (!frame || !note.hidden || note.dataset.dismissed) return;
    if (leaving && frame.contentDocument === leaving) return;
    leaving = null;
    try {
        const path = decodeURIComponent(frame.contentWindow.location.pathname);
        if (!path.startsWith("/scramjet/go/https://www.netflix.com/") || !/\/login/.test(path)) return;
        if (/Something went wrong/i.test(frame.contentDocument.body?.innerText || "")) note.hidden = false;
    } catch { /* between pages */ }
}, 1500);
document.getElementById("password-note-back").addEventListener("click", () => { leaving = appFrame()?.contentDocument; });
document.getElementById("password-note-dismiss").addEventListener("click", () => {
    document.getElementById("password-note").dataset.dismissed = "1";
});
