// Opens www.primevideo.com through Scramjet. The setup lives in /assets/js/scramjet-app.js, shared with Spotify and
// TikTok. Everything goes through the relay (src/spotify-web.ts): pages, Amazon's sign-in (www.amazon.com/ap/),
// the playback and Widevine licence API (atv-ps.primevideo.com) and the video itself (*.pv-cdn.net). The browser's
// own Widevine decrypts it, as it does for Spotify.
scramjetApp({
    name: "Prime Video",
    home: "https://www.primevideo.com/",
    domains: ["primevideo.com"],
    // Prime Video signs in with an Amazon account, whose cookies live on amazon.com.
    syncDomains: ["primevideo.com", "amazon.com"],
    path: "/tools/prime-video/",
    warmup: "https://www.primevideo.com/robots.txt",
    frameId: "prime-video-frame",
    frameAllow: "encrypted-media; autoplay; fullscreen; picture-in-picture; clipboard-write",
});
