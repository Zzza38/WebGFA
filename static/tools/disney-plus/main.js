// Opens www.disneyplus.com through Scramjet. The setup lives in /assets/js/scramjet-app.js, shared with Spotify and
// TikTok. Everything goes through the relay (src/spotify-web.ts): pages, MyDisney login, Disney's APIs
// (disney.api.edge.bamgrid.com), the playback and Widevine licence service (disney.playback.edge.bamgrid.com) and
// the video itself (vod-*.media.dssott.com). The browser's own Widevine decrypts it, as it does for Spotify.
scramjetApp({
    name: "Disney+",
    home: "https://www.disneyplus.com/",
    domains: ["disneyplus.com"],
    // Disney+ signs in through MyDisney on disney.com.
    syncDomains: ["disneyplus.com", "disney.com"],
    path: "/tools/disney-plus/",
    warmup: "https://www.disneyplus.com/robots.txt",
    frameId: "disney-plus-frame",
    frameAllow: "encrypted-media; autoplay; fullscreen; picture-in-picture; clipboard-write",
});
