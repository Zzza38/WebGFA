// Unity loads a local CrazyGames test SDK. Its midgame placeholder stalls each
// retry for five seconds. Leave the real SDK and other placements alone.
document.addEventListener("load", event => {
    if (!(event.target instanceof HTMLScriptElement) || !event.target.src ||
        !new URL(event.target.src).pathname.endsWith("/space-waves/cg-sdk.js")) return;
    const sdk = window.CrazyGames?.SDK;
    if (typeof sdk?.init !== "function") return;
    const init = sdk.init;
    sdk.init = async function (...args) {
        const result = await init.apply(this, args);
        sdk.init = init;
        if (sdk.environment !== "local") return result;
        const ad = sdk.ad;
        if (typeof ad?.renderFakeAd !== "function") return result;
        const request = ad.requestAd;
        ad.requestAd = async function (type, callbacks) {
            if (String(type).toLowerCase() !== "midgame") return request.call(this, type, callbacks);
            await Promise.resolve();
            callbacks?.adFinished?.();
        };
        return result;
    };
}, true);
