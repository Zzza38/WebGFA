// Opens play.geforcenow.com through Scramjet. The setup lives in /assets/js/scramjet-app.js, shared with Spotify
// and TikTok. Pages, NVIDIA's login and the session APIs go through the relay (src/spotify-web.ts). The game stream
// itself is WebRTC, which Scramjet can't carry, so the browser connects to NVIDIA's streaming server directly.
const NVIDIA_LOGIN = "https://play.geforcenow.com/mall/#/loginwall";
const onHost = (url, host) => url.hostname === host || url.hostname.endsWith("." + host);
const BLOCKED_SIGN_IN = ["discord.com", "facebook.com"];
document.getElementById("gfn-retry").onclick = () => location.replace("/tools/geforce-now/");
scramjetApp({
    onStartupWait(stage) {
        const delay = document.getElementById("gfn-delay");
        const step = {
            initializing: "starting the viewer",
            "starting service worker": "starting the browser service worker",
            "setting transport": "connecting to WebGFA",
            "checking relay": "connecting to NVIDIA",
        }[stage] || stage;
        delay.hidden = !stage;
        delay.textContent = stage ? `Still waiting after 20 seconds (${step}). You can keep waiting or try again.` : "";
        document.getElementById("gfn-tip").hidden = Boolean(stage);
        document.getElementById("gfn-retry").hidden = !stage;
    },
    name: "GeForce NOW",
    home: "https://play.geforcenow.com/mall/",
    domains: ["geforcenow.com"],
    // GeForce NOW signs in through NVIDIA's login on nvidia.com.
    syncDomains: ["geforcenow.com", "nvidia.com"],
    path: "/tools/geforce-now/",
    warmup: "https://play.geforcenow.com/robots.txt",
    frameId: "geforce-now-frame",
    // Let the stream read gamepads and the keyboard layout.
    frameAllow: "autoplay; fullscreen; clipboard-write; gamepad; keyboard-map",
    // NVIDIA's login offers Google, Apple, Microsoft, Discord and Facebook. Google refuses sign-in pages loaded
    // through a proxy. Discord and Facebook aren't let through the relay, so their pages don't load. NVIDIA's own
    // email login and Apple's work. Microsoft's (allowed for Xbox Cloud Gaming, /tools/xbox/) loads and checks the
    // email address; finishing it needs a real account to confirm.
    signInNotes: [{
        id: "google-note",
        when: url => url.hostname === "accounts.google.com",
        back: NVIDIA_LOGIN,
    }, {
        id: "other-note",
        when: url => BLOCKED_SIGN_IN.some(host => onHost(url, host)),
        back: NVIDIA_LOGIN,
    }],
});

// A page the relay refuses never runs Scramjet's page scripts, so the frame reports no "urlchange" for it and the
// note above would never show. The frame is on this site's origin, so read the proxied address on each load instead.
const frameWatch = new MutationObserver(() => {
    const frame = document.getElementById("geforce-now-frame-host")?.shadowRoot.getElementById("geforce-now-frame") ?? document.getElementById("geforce-now-frame"); // In a shadow root.
    if (!frame) return;
    frameWatch.disconnect();
    frame.addEventListener("load", () => {
        let url;
        try {
            const path = frame.contentWindow.location.pathname;
            if (!path.startsWith("/scramjet/go/")) return;
            url = new URL(decodeURIComponent(path.slice("/scramjet/go/".length)));
        } catch { return; }
        if (BLOCKED_SIGN_IN.some(host => onHost(url, host))) document.getElementById("other-note").hidden = false;
    });
});
frameWatch.observe(document.body, { childList: true });
