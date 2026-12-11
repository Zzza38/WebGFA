// Opens Xbox Cloud Gaming (www.xbox.com/play) through Scramjet. The setup lives in /assets/js/scramjet-app.js,
// shared with Spotify and TikTok. Xbox's pages, Microsoft's login and the stream's session APIs
// (<region>.gssv-play-prod.xboxlive.com) go through the relay (src/spotify-web.ts). The game stream itself is
// WebRTC, which Scramjet can't carry, so the browser connects to Microsoft's streaming server directly.
scramjetApp({
    name: "Xbox Cloud Gaming",
    home: "https://www.xbox.com/play",
    domains: ["xbox.com"],
    // Xbox signs in with a Microsoft account, on live.com and microsoftonline.com.
    syncDomains: ["xbox.com", "live.com", "microsoftonline.com"],
    path: "/tools/xbox/",
    warmup: "https://www.xbox.com/robots.txt",
    frameId: "xbox-frame",
    // The stream reads gamepads and the keyboard, and voice chat needs the microphone.
    frameAllow: "autoplay; fullscreen; clipboard-write; gamepad; keyboard-map; microphone",
    // Google refuses sign-in pages loaded through a proxy. Microsoft's own email and password (or emailed code)
    // login works.
    signInNotes: [{
        id: "google-note",
        when: url => url.hostname === "accounts.google.com",
        back: "https://www.xbox.com/play",
    }],
});
