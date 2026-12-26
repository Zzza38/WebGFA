// WebGFA ad shield. The server inlines this at the top of every game page (src/ad-shield.ts) and fills
// in the rule list below. It stops ad scripts and ad frames from known ad hosts and from
// mirror sites that inject them, and answers the common game ad SDKs as if each ad just finished, so
// games carry on (rewarded ads grant their reward). The server swaps out scripts the HTML itself names;
// this catches the ones a game adds later.
(function () {
    if (window.__webgfaAdShield) return;
    var rules = __AD_RULES__.map(function (rule) {
        return { host: new RegExp(rule.host, "i"), path: rule.path ? new RegExp(rule.path, "i") : null, kind: rule.kind };
    });

    function ruleFor(value) {
        if (typeof value !== "string" || !value || /^(data|blob|about|javascript):/i.test(value)) return null;
        var url;
        try { url = new URL(value, document.baseURI); } catch (e) { return null; }
        if (url.protocol !== "http:" && url.protocol !== "https:") return null;
        for (var i = 0; i < rules.length; i++) {
            if (rules[i].host.test(url.hostname) && (!rules[i].path || rules[i].path.test(url.pathname))) return rules[i];
        }
        return null;
    }

    function later(fn, ms) { setTimeout(function () { try { fn(); } catch (e) { /* a game's own handler threw */ } }, ms || 0); }
    function done() { return Promise.resolve(); }

    // Unknown methods on an SDK stub resolve quietly. "then" stays undefined so a stub is never a thenable.
    function lenient(base) {
        if (typeof Proxy !== "function") return base;
        return new Proxy(base, {
            get: function (target, key) {
                if (key in target || typeof key === "symbol" || key === "then" || key === "toJSON") return target[key];
                return function () { return Promise.resolve(); };
            }
        });
    }

    // GameDistribution and GameMonetize games set an options object before loading the SDK, then wait for
    // events on it. These setters answer for the SDK. Some games only start listening once their first
    // scene loads, so the start event repeats for a while.
    function sendEvent(options, name) {
        if (options && typeof options.onEvent === "function") later(function () { options.onEvent({ name: name, message: name, status: "success" }); });
    }
    ["GD_OPTIONS", "SDK_OPTIONS"].forEach(function (key) {
        var value;
        try {
            Object.defineProperty(window, key, {
                configurable: true,
                get: function () { return value; },
                set: function (options) {
                    value = options;
                    later(function () { sendEvent(options, "SDK_READY"); }, 500);
                    [500, 3000, 8000, 15000, 30000, 60000].forEach(function (ms) { later(function () { sendEvent(options, "SDK_GAME_START"); }, ms); });
                }
            });
        } catch (e) { /* the page defined it first */ }
    });
    function gameStart() {
        later(function () { sendEvent(window.GD_OPTIONS, "SDK_GAME_START"); sendEvent(window.SDK_OPTIONS, "SDK_GAME_START"); }, 100);
        return Promise.resolve();
    }

    var stubs = {
        gd: function () {
            window.gdsdk = lenient({
                AdType: { Interstitial: "interstitial", Rewarded: "rewarded", Display: "display" },
                showAd: gameStart, cancelAd: gameStart,
                preloadAd: function () { return Promise.reject(new Error("ads are off")); },
                showBanner: function () {}, openConsole: function () {}
            });
        },
        gamemonetize: function () {
            window.sdk = lenient({ showBanner: gameStart, play: gameStart });
        },
        poki: function () {
            // The game mutes in the callback and unmutes once the break is over, so the callback has to run first.
            function adBreak(before, result) {
                var start = before && typeof before.onStart === "function" ? function () { before.onStart(); } : before;
                if (typeof start !== "function") return Promise.resolve(result);
                return new Promise(function (resolve) {
                    later(function () { try { start(); } finally { resolve(result); } });
                });
            }
            var poki = lenient({
                init: done, initWithVideoHB: done,
                commercialBreak: function (before) { return adBreak(before); },
                rewardedBreak: function (before) { return adBreak(before, true); },
                isAdBlocked: function () { return false; },
                shareableURL: function () { return Promise.resolve(location.href); },
                getURLParam: function (name) { return new URLSearchParams(location.search).get(name) || ""; },
                getLanguage: function () { return navigator.language; },
                setDebug: function () {}, gameLoadingStart: function () {}, gameLoadingFinished: function () {},
                gameLoadingProgress: function () {}, gameplayStart: function () {}, gameplayStop: function () {},
                happyTime: function () {}, displayAd: function () {}, destroyAd: function () {}
            });
            try {
                // Some builds also ship their own copy of the SDK; keep this one in place.
                Object.defineProperty(window, "PokiSDK", { configurable: true, get: function () { return poki; }, set: function () {} });
            } catch (e) { window.PokiSDK = poki; }
        },
        crazygames: function () {
            var store = {
                getItem: function (k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
                setItem: function (k, v) { try { localStorage.setItem(k, String(v)); } catch (e) {} },
                removeItem: function (k) { try { localStorage.removeItem(k); } catch (e) {} },
                clear: function () {}, syncUnityGameData: function () {}
            };
            function requestAd(type, callbacks) {
                callbacks = callbacks || {};
                if (typeof callbacks.adStarted === "function") later(callbacks.adStarted);
                if (typeof callbacks.adFinished === "function") later(callbacks.adFinished, 50);
                return Promise.resolve();
            }
            var sdk = lenient({
                environment: "disabled", isQaTool: false, init: done,
                ad: lenient({ requestAd: requestAd, hasAdblock: function () { return Promise.resolve(false); }, prefetchAd: function () {} }),
                banner: lenient({ requestBanner: done, requestResponsiveBanner: done, clearBanner: function () {}, clearAllBanners: function () {} }),
                game: lenient({ gameplayStart: function () {}, gameplayStop: function () {}, happytime: function () {}, loadingStart: function () {}, loadingStop: function () {}, settings: {} }),
                user: lenient({ isUserAccountAvailable: false, getUser: function () { return Promise.resolve(null); }, getUserToken: function () { return Promise.reject(new Error("signed out")); }, addAuthListener: function () {} }),
                data: store
            });
            // v1/v2 games use an event-based singleton instead.
            var listeners = {};
            function emit(name, value) { (listeners[name] || []).forEach(function (fn) { later(function () { fn(value); }); }); }
            var legacy = lenient({
                init: function () {},
                addEventListener: function (name, fn) { (listeners[name] = listeners[name] || []).push(fn); },
                removeEventListener: function (name, fn) { listeners[name] = (listeners[name] || []).filter(function (f) { return f !== fn; }); },
                requestAd: function () { emit("adStarted"); later(function () { emit("adFinished"); }, 50); },
                hasAdblock: function () { emit("adblockDetectionExecuted", { hasAdblock: false }); }
            });
            window.CrazyGames = window.CrazyGames || {};
            window.CrazyGames.SDK = sdk;
            window.CrazyGames.CrazySDK = { getInstance: function () { return legacy; } };
        },
        adsense: function () {
            var slots = window.adsbygoogle = window.adsbygoogle || [];
            var queued = Array.isArray(slots) ? slots.slice() : [];
            // An H5 ad request (adBreak) or settings (adConfig). A display ad's push({}) has nothing to answer.
            function answer(options) {
                if (!options) return;
                if (typeof options.onReady === "function") later(options.onReady);
                if (typeof options.beforeReward === "function") later(function () {
                    options.beforeReward(function () { if (typeof options.adViewed === "function") options.adViewed(); });
                });
                if (typeof options.adBreakDone === "function") later(function () { options.adBreakDone({ breakStatus: "noAdPreloaded" }); }, 50);
            }
            slots.loaded = true;
            // Google's own snippet defines adBreak and adConfig in the page and hands each request to push.
            slots.push = function (request) { answer(request); return 0; };
            if (typeof window.adBreak !== "function") window.adBreak = window.adConfig = answer;
            queued.forEach(answer);
        }
    };

    var installed = {};
    function install(kind) {
        if (!kind || installed[kind] || !stubs[kind]) return;
        installed[kind] = true;
        try { stubs[kind](); } catch (e) { /* leave the page as it was */ }
    }

    window.__webgfaAdShield = {
        install: install,
        // The server puts a call to this where the HTML named a blocked script, so the stub lands in order.
        blocked: function (url) { var rule = ruleFor(url); if (rule) install(rule.kind); }
    };

    // A blocked script that has an SDK stub "loads" a one-line script that installs the stub, so the
    // game's onload code runs against it. Any other blocked script fires "error" (an invalid data: URL
    // fails without touching the network), which is what a game sees under an ad blocker.
    function replacement(rule) {
        if (stubs[rule.kind]) return "data:text/javascript,window.__webgfaAdShield.install(%22" + rule.kind + "%22)";
        return "data:text/javascript;base64,%25";
    }
    function neutralise(element, value) {
        var rule = ruleFor(value);
        if (!rule) return value;
        return element.tagName === "SCRIPT" ? replacement(rule) : "about:blank";
    }

    function guard(proto) {
        var desc = Object.getOwnPropertyDescriptor(proto, "src");
        if (!desc || !desc.set) return;
        Object.defineProperty(proto, "src", {
            configurable: true, enumerable: desc.enumerable, get: desc.get,
            set: function (value) { desc.set.call(this, neutralise(this, String(value))); }
        });
    }
    guard(HTMLScriptElement.prototype);
    guard(HTMLIFrameElement.prototype);
    var setAttribute = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (name, value) {
        if ((this.tagName === "SCRIPT" || this.tagName === "IFRAME") && String(name).toLowerCase() === "src") value = neutralise(this, String(value));
        return setAttribute.call(this, name, value);
    };

    // document.write hands markup straight to the parser, which starts the download before any observer
    // sees the tag, so ad tags are swapped in the string first (the same swap the server does).
    var scriptTag = /<script\b[^>]*?\bsrc\s*=\s*(["']?)([^"'\s>]+)\1[^>]*>\s*<\/script\s*>/gi;
    var iframeSrc = /(<iframe\b[^>]*?\bsrc\s*=\s*)(["']?)([^"'\s>]+)\2/gi;
    function scrub(markup) {
        return String(markup)
            .replace(scriptTag, function (tag, quote, url) {
                var rule = ruleFor(url);
                return rule ? "<script>window.__webgfaAdShield.install(" + JSON.stringify(rule.kind) + ")<\/script>" : tag;
            })
            .replace(iframeSrc, function (match, start, quote, url) { return ruleFor(url) ? start + quote + "about:blank" + quote : match; });
    }
    ["write", "writeln"].forEach(function (name) {
        var original = Document.prototype[name];
        Document.prototype[name] = function () {
            return original.apply(this, Array.prototype.map.call(arguments, scrub));
        };
    });

    // Anything that still slips past (markup parsed from a string, say) is caught as it's added.
    var watching = { childList: true, subtree: true };
    function inspect(node) {
        if (node.tagName !== "SCRIPT" && node.tagName !== "IFRAME") return;
        var rule = ruleFor(node.getAttribute("src"));
        if (!rule) return;
        if (node.tagName === "SCRIPT") {
            node.type = "javascript/blocked";
            install(rule.kind);
            node.remove();
        } else {
            setAttribute.call(node, "src", "about:blank");
        }
    }
    var observer = new MutationObserver(function (records) {
        records.forEach(function (record) {
            record.addedNodes.forEach(function (node) {
                if (node.nodeType !== 1) return;
                inspect(node);
                // Markup added in one go names only its outermost element here.
                if (node.firstElementChild) node.querySelectorAll("script,iframe").forEach(inspect);
            });
        });
    });
    observer.observe(document.documentElement, watching);
    // The observer can't see into a shadow root. panic-key.js learns of every root on the page and hands
    // each one over here.
    window.__webgfaAdShield.observe = function (root) {
        try { observer.observe(root, watching); } catch (e) { /* not something that can be watched */ }
    };
})();
