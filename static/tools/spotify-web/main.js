// Opens open.spotify.com through Scramjet. The setup lives in /assets/js/scramjet-app.js, shared with TikTok.
scramjetApp({
    name: "Spotify",
    home: "https://open.spotify.com/",
    domains: ["spotify.com"],
    path: "/tools/spotify-web/",
    warmup: "https://open.spotify.com/robots.txt",
    frameId: "spotify-frame",
    frameAllow: "encrypted-media; autoplay; fullscreen; clipboard-write",
    // Google refuses sign-in pages loaded through a proxy, but Spotify can email a login code to the same Gmail
    // address.
    signInNotes: [{ id: "google-note", when: url => url.hostname === "accounts.google.com", back: "https://accounts.spotify.com/login" }],
});
