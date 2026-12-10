// Opens www.tiktok.com through Scramjet. The setup lives in /assets/js/scramjet-app.js, shared with Spotify.
scramjetApp({
    name: "TikTok",
    home: "https://www.tiktok.com/",
    domains: ["tiktok.com"],
    path: "/tools/tiktok/",
    warmup: "https://www.tiktok.com/robots.txt",
    frameId: "tiktok-frame",
    // Google refuses sign-in pages loaded through a proxy, and Facebook's sign-in isn't let through the relay
    // (src/spotify-web.ts). TikTok opens both in a popup, which the service worker reports. TikTok's own email,
    // username and phone-code logins work.
    signInNotes: [{
        id: "oauth-note",
        when: url => url.hostname === "accounts.google.com" || url.hostname === "facebook.com" || url.hostname.endsWith(".facebook.com"),
        back: "https://www.tiktok.com/login/phone-or-email/email",
    }],
});
