// Opens www.instagram.com through Scramjet. The setup lives in /assets/js/scramjet-app.js, shared with Spotify and
// TikTok. Pages, APIs, the DM websocket, images and video all go through the relay (src/spotify-web.ts).
const INSTAGRAM_LOGIN = "https://www.instagram.com/accounts/login/";
const isFacebook = url => url.hostname === "facebook.com" || url.hostname.endsWith(".facebook.com");
scramjetApp({
    name: "Instagram",
    home: "https://www.instagram.com/",
    domains: ["instagram.com"],
    path: "/tools/instagram/",
    warmup: "https://www.instagram.com/robots.txt",
    frameId: "instagram-frame",
    // Facebook refuses sign-in through proxies, and its pages aren't let through the relay (src/spotify-web.ts).
    // Instagram's own username and password login works. A Facebook popup is reported by the service worker.
    signInNotes: [{ id: "oauth-note", when: isFacebook, back: INSTAGRAM_LOGIN }],
});

// "Log in with Facebook" sends the frame itself to www.facebook.com/oidc/. That host is refused, so Scramjet shows
// its error page, which never reports the new address to the setup code. The frame is on this site's origin, so
// look at its address and explain.
const appFrame = () => document.getElementById("instagram-frame-host")?.shadowRoot.getElementById("instagram-frame") ?? document.getElementById("instagram-frame"); // In a shadow root.
let leaving = null; // The page someone pressed Back on. It stays in the frame until the next one arrives.
setInterval(() => {
    const frame = appFrame();
    const note = document.getElementById("oauth-note");
    if (!frame || !note.hidden || note.dataset.dismissed) return;
    if (leaving && frame.contentDocument === leaving) return;
    leaving = null;
    try {
        const path = decodeURIComponent(frame.contentWindow.location.pathname);
        if (!path.startsWith("/scramjet/go/")) return;
        if (isFacebook(new URL(path.slice("/scramjet/go/".length)))) note.hidden = false;
    } catch { /* between pages */ }
}, 1000);
document.getElementById("oauth-note-back").addEventListener("click", () => { leaving = appFrame()?.contentDocument; });
document.getElementById("oauth-note-dismiss").addEventListener("click", () => {
    document.getElementById("oauth-note").dataset.dismissed = "1";
});
