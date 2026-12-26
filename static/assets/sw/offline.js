(() => {
  const CACHE = "webgfa-offline-files-v1";
  const DB = "webgfa-offline-index";
  const MiB = 1024 * 1024;
  const CAP = 1536 * MiB;
  const PEER_LIMIT = 128 * MiB;
  const REFRESH = 5 * 60_000;
  // Browsers stop a worker whose event runs for five minutes, and every download it is passing on stops with it.
  const EVENT_LIMIT = 4 * 60_000;
  const CATALOG = "/assets/json/public-catalog.json";
  const origin = self.location.origin;
  const cdnOrigin = "https://cdn.ziona.dev";
  const bundleHosts = new Set(["cdn.ziona.dev", "fastly.jsdelivr.net", "gcore.jsdelivr.net", "cdn.jsdelivr.net", "rawcdn.githack.com"]);
  const rootFiles = new Set(["/main.js", "/home-feed.js", "/style.css", "/favicon.ico", "/changeLog/releases.json"]);
  const shell = [
    ...rootFiles, CATALOG, "/assets/css/webgfa.css", "/assets/css/about-blank.css",
    "/assets/js/site.js", "/assets/js/panic-key.js", "/assets/js/frame-debug.js", "/assets/js/app-logins.js",
    "/assets/js/about-blank-navigation.js", "/assets/js/offline-catalog.js",
    "/assets/js/announcements.js", "/assets/js/message-toasts.js", "/assets/css/messages.css",
    "/assets/js/save-sync.js", "/assets/js/save-engine.js", "/assets/js/save-units.js", "/assets/js/game-idb.js",
    "/assets/js/taste-visit.js", "/assets/media/images/webgfa-logo.png",
    ...["catalog-imports", "game-artwork-sources", "game-artwork", "tool-artwork", "game-artwork-cdn"]
      .map(name => "/assets/json/" + name + ".json"),
  ];
  const imported = new Set(["downloaded", "vendor-gn", "vendor-weblfg", "recovered-gn", "recovered-lfg", "standalone"]);
  const clientsByGame = new Map();
  const readyClients = new Set();
  const evictedGames = new Set();
  const woken = new Map();
  const warming = new Map();
  const warmUrls = new Map();
  const foreground = new Map();
  const hashEntries = new Map();
  const hashQueue = new Map();
  let hashTimer;
  let database;
  let writes = Promise.resolve();
  let nextWarm = Promise.resolve();
  let quota;
  let shellUpdated = 0;
  let upstream = origin;
  let viaLauncher = false;

  // Where each response this worker handed out came from, for the debug menu's Network tab. Memory only, capped,
  // and only same-origin pages can read it; the menu strips query strings before showing or reporting anything.
  //   peer    another player's browser (P2P)       device  this device's offline copy
  //   server  WebGFA's server                       cdn     the game file CDN or a mirror
  //   failed  no answer, or an error status
  const deliveries = [];
  function record(href, source, response, detail) {
    try {
      let from = source;
      if (source === "network" && response) {
        // The launcher's worker marks what it fetched, because the responses it builds lose their URL.
        const marked = response.headers?.get?.("x-webgfa-delivery");
        const host = response.url ? new URL(response.url).hostname : "";
        from = response.type === "error" || response.status >= 400 || response.status === 0 && !/^opaque/.test(response.type) ? "failed"
          : marked === "cdn" || marked === "server" ? marked : bundleHosts.has(host) ? "cdn" : "server";
      }
      deliveries.push({ href, source: from, at: Date.now(), status: response?.status ?? null, launcher: viaLauncher, detail: detail ?? null });
      if (deliveries.length > 800) deliveries.splice(0, deliveries.length - 800);
    } catch { /* never break a response over the log */ }
  }
  self.webgfaDeliveries = { record, list: () => deliveries.slice() };

  const toUrl = value => new URL(value, origin);
  const isBundle = name => /^\/games\/bundle-files\//.test(name);
  const htmlPath = name => /\.html?$/i.test(name) || !/\.[a-z\d]+$/i.test(name.split("/").pop());
  const playable = name => name.startsWith("/games/") &&
    !/^\/games\/(?:roblox|catalog)(?:\/|$)|^\/games\/(?:un)?krillion\/play(?:\/|$)/i.test(name);
  const gameFile = name => playable(name) && name !== "/games/" && (isBundle(name) ? !/\.html?$/i.test(name) : !htmlPath(name));
  // The answers Cloudflare or the gateway gives when the site is down. 530 is a tunnel that isn't connected.
  const gatewayDown = status => (status >= 502 && status <= 504) || (status >= 520 && status <= 530);

  /** Waits for a promise, but no longer than this. */
  function within(promise, ms) {
    let timer;
    return Promise.race([promise, new Promise(resolve => { timer = setTimeout(resolve, ms); })]).finally(() => clearTimeout(timer));
  }

  function safeName(url) {
    try {
      const segments = url.pathname.split("/").map(decodeURIComponent);
      if (segments.some(segment => /[\/\\\x00-\x1f]/.test(segment) || segment.startsWith("."))) return "";
      return segments.join("/");
    } catch {
      return "";
    }
  }

  function shellAsset(name) {
    return rootFiles.has(name) || /^\/assets\/(?:js|css|json|media|fonts|icons)\/.+\.[^/]+$/i.test(name);
  }

  // Pages link a game's own scripts and styles with ?v= and the start of the file's checksum.
  function gameStamp(url) {
    const stamp = url.searchParams.get("v");
    return url.searchParams.size === 1 && /^[0-9a-f]{10}$/.test(stamp) && playable(safeName(url)) ? stamp : "";
  }

  // Some games add the time or a random number to a file's address, so that no cache keeps it.
  const cacheBuster = /^\?(?:(?:_|t|ts|time|timestamp|cb|r|rnd|rand|random|nocache)=)?(?:\d{13}|0\.\d+)$/i;

  // The name a file is saved under. A game can write "lib@2.js" where the list in warmGame has "lib%402.js".
  // A stamped game file is saved under its plain URL, the one in that list, so it is never saved twice.
  function assetKey(url) {
    const name = safeName(url);
    if (!gameFile(name)) return gameStamp(url) ? url.origin + url.pathname : url.href;
    return url.origin + name.split("/").map(encodeURIComponent).join("/") +
      (gameStamp(url) || cacheBuster.test(url.search) ? "" : url.search);
  }

  function matchesStamp(sha256, stamp) {
    try {
      const bytes = atob(sha256.replaceAll("-", "+").replaceAll("_", "/"));
      return [...bytes.slice(0, 5)].map(byte => byte.charCodeAt(0).toString(16).padStart(2, "0")).join("") === stamp;
    } catch {
      return false;
    }
  }

  function gameGroup(url) {
    const name = safeName(url);
    if (!playable(name)) return "";
    const [, , family, title, subgame] = name.split("/");
    if (!family) return "";
    const base = `/games/${family}/`;
    if (family === "bundle-files") return /^[0-9a-f]{20}$/.test(title || "") ? base + title + "/" : "";
    if (family === "flash") {
      const game = url.searchParams.get("game");
      return game ? base + "?game=" + encodeURIComponent(game) : "";
    }
    if (family === "99v-games") {
      const id = url.searchParams.get("id");
      return id ? base + "?id=" + encodeURIComponent(id) : "";
    }
    if (imported.has(family)) {
      if (family === "standalone" && ["flash", "emu"].includes(title)) return subgame ? base + title + "/" + subgame + "/" : "";
      return title ? base + title + "/" : "";
    }
    return base;
  }

  function pageUrl(url) {
    const next = new URL(url.href);
    next.pathname = next.pathname.replace(/\/index\.html$/i, "/");
    if (htmlPath(safeName(next)) && !next.pathname.endsWith("/") && !/\.html?$/i.test(next.pathname)) next.pathname += "/";
    return next;
  }

  function storeRequest(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  // A game on this origin can delete every cache of the site, and the index then lists files that are gone. One file
  // tells: an open cache still answers after it was deleted, so ask for it by the cache's name.
  async function filesGone(state) {
    const keys = [...state.entries.keys()];
    if (!keys.length) return false;
    const key = keys[Math.floor(Math.random() * keys.length)];
    return !await caches.match(key, { cacheName: CACHE });
  }

  // Drops what is gone from the index, so those files are saved again.
  async function dropGoneFiles(state) {
    state.cache = await caches.open(CACHE);
    const kept = new Set((await state.cache.keys()).map(request => request.url));
    const gone = [...state.entries].filter(([url]) => !kept.has(url));
    for (const [url, entry] of gone) {
      state.entries.delete(url);
      state.total -= entry.size;
    }
    const played = new Set([...state.entries.values()].flatMap(entry => entry.games));
    const games = [...state.games.keys()].filter(game => !played.has(game));
    for (const game of games) state.games.delete(game);
    await changeIndex(state, ["entries", "games", "byHash"], store => {
      for (const [url] of gone) store("entries").delete(url);
      for (const game of games) store("games").delete(game);
      for (const hash of new Set(gone.map(([, entry]) => entry.sha256))) setHash(store("byHash"), state.entries, hash);
    });
    woken.clear();
    shellUpdated = 0;
    quota = undefined;
  }

  // Runs when a page opens, not for every file.
  async function restoreCache() {
    try {
      const state = await openIndex();
      if (await filesGone(state)) await serialize(async () => { if (await filesGone(state)) await dropGoneFiles(state); });
    } catch { /* The site works without saved files. */ }
  }

  function openIndex() {
    if (!database) database = (async () => {
      const request = indexedDB.open(DB, 1);
      request.onupgradeneeded = () => {
        for (const name of ["byHash", "entries", "games", "peers"]) request.result.createObjectStore(name);
      };
      const db = await storeRequest(request);
      const read = db.transaction(["entries", "games", "peers"]);
      async function map(name) {
        const store = read.objectStore(name);
        const [keys, values] = await Promise.all([storeRequest(store.getAllKeys()), storeRequest(store.getAll())]);
        return new Map(keys.map((key, i) => [key, values[i]]));
      }
      const [entries, games, peers, cache] = await Promise.all([map("entries"), map("games"), map("peers"), caches.open(CACHE)]);
      for (const id of peers.keys()) readyClients.add(id);
      return { db, cache, entries, games, total: [...entries.values()].reduce((sum, entry) => sum + entry.size, 0) };
    })().catch(error => {
      database = undefined;
      throw error;
    });
    return database;
  }

  function changeIndex(state, stores, mutate) {
    return new Promise((resolve, reject) => {
      const transaction = state.db.transaction(stores, "readwrite");
      mutate(name => transaction.objectStore(name));
      transaction.oncomplete = resolve;
      transaction.onabort = () => reject(transaction.error);
    });
  }

  function serialize(task) {
    const result = writes.then(task);
    writes = result.catch(() => {});
    return result;
  }

  function visit(group) {
    if (!group || (!evictedGames.has(group) && Date.now() - (woken.get(group) || 0) < 5000)) return Promise.resolve();
    woken.set(group, Date.now());
    if (woken.size > 400) woken.delete(woken.keys().next().value);
    return serialize(async () => {
      const state = await openIndex();
      const now = Date.now();
      await changeIndex(state, ["games"], store => store("games").put(now, group));
      state.games.set(group, now);
      evictedGames.delete(group);
    });
  }

  async function capacity(state) {
    if (quota && Date.now() - quota.at < 30_000) return quota.limit;
    const estimate = await self.navigator.storage?.estimate?.().catch(() => null);
    const limit = estimate?.quota
      ? Math.max(0, Math.min(CAP, estimate.quota * 0.65, estimate.quota - (estimate.usage || 0) + state.total - 8 * MiB))
      : CAP;
    quota = { at: Date.now(), limit };
    return limit;
  }

  function setHash(store, entries, hash) {
    if (!hash) return;
    for (const [url, entry] of entries) {
      if (entry.sha256 === hash) {
        store.put({ url, size: entry.size, type: entry.type }, hash);
        return;
      }
    }
    store.delete(hash);
  }

  async function evict(state, game) {
    evictedGames.add(game);
    const changes = [];
    const hashes = new Set();
    for (const [url, entry] of state.entries) {
      if (!entry.games.includes(game)) continue;
      const groups = entry.games.filter(group => group !== game);
      if (groups.length) {
        const next = { ...entry, games: groups };
        state.entries.set(url, next);
        changes.push([url, next]);
      } else {
        await state.cache.delete(url);
        state.entries.delete(url);
        state.total -= entry.size;
        changes.push([url, null]);
        hashes.add(entry.sha256);
      }
    }
    state.games.delete(game);
    await changeIndex(state, ["entries", "games", "byHash"], store => {
      for (const [url, entry] of changes) {
        if (entry) store("entries").put(entry, url);
        else store("entries").delete(url);
      }
      store("games").delete(game);
      for (const hash of hashes) setHash(store("byHash"), state.entries, hash);
    });
  }

  // A changed site file gets a new ?v= stamp. Drop the copies the new one replaces.
  async function dropOlderVersions(state, href) {
    const url = new URL(href);
    if (!url.searchParams.has("v") || url.searchParams.size !== 1) return;
    const base = url.origin + url.pathname + "?v=";
    const old = [...state.entries].filter(([key, entry]) => key !== href && key.startsWith(base) && !entry.games.length &&
      new URL(key).searchParams.size === 1);
    if (!old.length) return;
    for (const [key, entry] of old) {
      await state.cache.delete(key);
      state.entries.delete(key);
      state.total -= entry.size;
    }
    await changeIndex(state, ["entries", "byHash"], store => {
      for (const [key] of old) store("entries").delete(key);
      for (const hash of new Set(old.map(([, entry]) => entry.sha256))) setHash(store("byHash"), state.entries, hash);
    });
  }

  async function peers(preferred) {
    await openIndex().catch(() => {});
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const ready = windows.filter(client => readyClients.has(client.id));
    const first = ready.find(client => client.id === preferred);
    return first ? [first, ...ready.filter(client => client !== first)] : ready;
  }

  // `version` is the stamp a game file was asked for with. Without a checksum it is all that tells versions apart.
  async function save(url, response, size, group, hash, version) {
    if (!Number.isSafeInteger(size) || size < 0) return false;
    const stored = await serialize(async () => {
      const state = await openIndex();
      const limit = await capacity(state);
      if (size > limit || (group && evictedGames.has(group))) return false;
      const old = state.entries.get(url);
      const etag = response.headers.get("etag");
      const groups = group ? [...new Set([...(old?.games ?? []), group])] : [];
      if (old && old.size === size && ((hash && old.sha256 === hash) || (etag && old.etag === etag && old.sha256 === hash)) &&
          await state.cache.match(url)) {
        const next = { ...old, stored: Date.now(), games: groups, version };
        await changeIndex(state, ["entries"], store => store("entries").put(next, url));
        state.entries.set(url, next);
        void response.body?.cancel().catch(() => {});
        return false;
      }
      const oldest = () => [...state.games].filter(([id]) => id !== group).sort((a, b) => a[1] - b[1])[0]?.[0];
      while (state.total - (state.entries.get(url)?.size || 0) + size > limit) {
        const game = oldest();
        if (!game) return false;
        await evict(state, game);
      }
      try {
        await state.cache.put(url, response);
      } catch (error) {
        const game = oldest();
        if (error.name !== "QuotaExceededError" || !game) throw error;
        await evict(state, game);
        return false;
      }
      const current = state.entries.get(url);
      const entry = {
        size, type: response.headers.get("content-type") || "application/octet-stream",
        games: group ? [...new Set([...(current?.games ?? []), group])] : [],
        sha256: hash, shareable: Boolean(hash), etag, stored: Date.now(), version,
      };
      try {
        const firstSeen = group && !state.games.has(group) ? Date.now() : 0;
        await changeIndex(state, ["entries", "byHash", "games"], store => {
          store("entries").put(entry, url);
          if (firstSeen) store("games").put(firstSeen, group);
          if (hash) store("byHash").put({ url, size, type: entry.type }, hash);
          if (old?.sha256 && old.sha256 !== hash) {
            const others = new Map(state.entries);
            others.delete(url);
            setHash(store("byHash"), others, old.sha256);
          }
        });
        if (firstSeen) state.games.set(group, firstSeen);
      } catch (error) {
        await state.cache.delete(url);
        throw error;
      }
      state.entries.set(url, entry);
      state.total += size - (current?.size || 0);
      if (!group) await dropOlderVersions(state, url);
      return true;
    });
    if (stored && hash) {
      for (const client of await peers()) client.postMessage({ type: "webgfa-p2p-have", sha256: hash, size });
    }
    return stored;
  }

  async function addOwner(url, group) {
    if (!group || evictedGames.has(group)) return;
    const state = await openIndex();
    const old = state.entries.get(url);
    if (!old || !old.games.length || old.games.includes(group)) return;
    return serialize(async () => {
      const current = state.entries.get(url);
      if (!current || current.games.includes(group)) return;
      const entry = { ...current, games: [...current.games, group] };
      await changeIndex(state, ["entries"], store => store("entries").put(entry, url));
      state.entries.set(url, entry);
    });
  }

  function decoded(response, body = response.body, size) {
    const headers = new Headers(response.headers);
    if (headers.has("content-encoding")) headers.delete("content-length");
    for (const name of ["content-encoding", "set-cookie", "vary"]) headers.delete(name);
    if (Number.isSafeInteger(size)) headers.set("content-length", size);
    return new Response(body, { status: response.status, statusText: response.statusText, headers });
  }

  async function checksum(bytes) {
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    return btoa(String.fromCharCode(...hash)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  }

  async function fromPeer(url, hash, client) {
    if (!hash || hash.size > 32 * MiB) return;
    if (!client) return;
    const id = crypto.randomUUID();
    const channel = new MessageChannel();
    let timeout;
    try {
      const answer = new Promise(resolve => {
        timeout = setTimeout(resolve, 3000);
        channel.port1.onmessage = event => resolve(event.data);
      });
      client.postMessage({ type: "webgfa-p2p-get", id, url, sha256: hash.sha256, size: hash.size }, [channel.port2]);
      const result = await answer;
      const body = result?.body;
      if (result?.id === id && result.ok && body instanceof ArrayBuffer && body.byteLength === hash.size &&
          await checksum(body) === hash.sha256) {
        return new Response(body, { headers: { "content-type": hash.type, "content-length": hash.size } });
      }
    } catch { /* A tab can close between picking it and sending the request. */ }
    finally {
      clearTimeout(timeout);
      channel.port1.close();
    }
  }

  function metadataRequest(path, ms = 5000) {
    return fetch(upstream + path, { credentials: "omit", signal: AbortSignal.timeout(ms) });
  }

  function rememberHash(path, hash) {
    if (hashEntries.size > 5000) hashEntries.delete(hashEntries.keys().next().value);
    hashEntries.set(path, { hash, until: Date.now() + (hash ? REFRESH : 60_000) });
  }

  function contentHash(path) {
    const cached = hashEntries.get(path);
    if (cached && cached.until > Date.now()) return Promise.resolve(cached.hash);
    if (hashQueue.has(path)) return hashQueue.get(path).promise;
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    hashQueue.set(path, { promise, resolve });
    if (!hashTimer) hashTimer = setTimeout(flushHashes, 12);
    return promise;
  }

  async function flushHashes() {
    hashTimer = undefined;
    const batch = [...hashQueue].slice(0, 24);
    for (const [path] of batch) hashQueue.delete(path);
    // Ask for the rest at the same time, not one answer later.
    if (hashQueue.size) hashTimer = setTimeout(flushHashes, 0);
    let hashes = {};
    try {
      const query = new URLSearchParams(batch.map(([path]) => ["u", path]));
      const response = await metadataRequest("/api/content-hashes?" + query);
      if (response.ok) hashes = await response.json();
    } catch { /* The ordinary fetch can still work if the metadata route is unavailable. */ }
    for (const [path, { resolve }] of batch) {
      const hash = Object.hasOwn(hashes, path) ? hashes[path] : undefined;
      rememberHash(path, hash);
      resolve(hash);
    }
  }

  async function rangeResponse(request, response) {
    const range = /^bytes=(\d*)-(\d*)$/i.exec(request.headers.get("range") || "");
    if (!range || (!range[1] && !range[2]) || request.headers.has("if-range")) return;
    const blob = await response.blob();
    const start = range[1] ? Number(range[1]) : Math.max(0, blob.size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(blob.size - 1, Number(range[2])) : blob.size - 1;
    const headers = new Headers(response.headers);
    headers.set("accept-ranges", "bytes");
    if (start >= blob.size || end < start) {
      headers.set("content-range", "bytes */" + blob.size);
      headers.set("content-length", "0");
      return new Response(null, { status: 416, headers });
    }
    headers.set("content-range", `bytes ${start}-${end}/${blob.size}`);
    headers.set("content-length", end - start + 1);
    return new Response(blob.slice(start, end + 1), { status: 206, headers });
  }

  function publicBytes(response, url) {
    const control = response.headers.get("cache-control") || "";
    const cdn = response.url && (playable(url.pathname) || url.origin === cdnOrigin) &&
      bundleHosts.has(new URL(response.url).hostname);
    const marked = response.headers.get("x-webgfa-offline") === "asset" || cdn;
    return response.status === 200 && response.type !== "opaque" && !response.headers.has("set-cookie") &&
      !response.headers.has("content-range") && !/\b(?:private|no-store)\b/i.test(control) &&
      marked && /\bpublic\b/i.test(control) && !/^\s*(?:text\/html|application\/xhtml\+xml)/i.test(response.headers.get("content-type") || "");
  }

  async function saveNetwork(url, response, group, hash, expectedSize, version) {
    if (hash && hash.size <= PEER_LIMIT) {
      const bytes = await response.arrayBuffer();
      const verified = bytes.byteLength === hash.size && await checksum(bytes) === hash.sha256;
      return save(url, decoded(response, bytes, bytes.byteLength), bytes.byteLength, group, verified ? hash.sha256 : undefined, version);
    }
    const length = response.headers.has("content-encoding") ? null : response.headers.get("content-length");
    if (length !== null) return save(url, decoded(response), Number(length), group, undefined, version);
    const knownSize = hash?.size ?? expectedSize;
    if (response.body && Number.isSafeInteger(knownSize)) {
      let size = 0;
      const stream = response.body.pipeThrough(new TransformStream({
        transform(chunk, controller) {
          size += chunk.byteLength;
          if (size > knownSize) throw new Error("The file grew during download");
          controller.enqueue(chunk);
        },
        flush() {
          if (size !== knownSize) throw new Error("The file size changed during download");
        },
      }));
      return save(url, decoded(response, stream, knownSize), knownSize, group, undefined, version);
    }
    // When a response was compressed, the transfer length does not count the stored bytes.
    const reader = response.body?.getReader();
    const parts = [];
    let size = 0;
    if (reader) {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > PEER_LIMIT) return false;
          parts.push(value);
        }
      } finally {
        void reader.cancel().catch(() => {});
      }
    }
    return save(url, decoded(response, new Blob(parts), size), size, group, undefined, version);
  }

  async function asset(request, fetchNetwork, group, preferred, defer, expectedSize, force = false) {
    const url = new URL(request.url);
    // Keep version stamps and other queries. Redirects still use the requested site URL as their key.
    const gameVersion = gameStamp(url);
    const urlKey = assetKey(url);
    const state = await openIndex().catch(() => null);
    let entry, cached, savedKey;
    async function findSaved() {
      // Files saved before assetKey() are under the address as the game wrote it, without a ?v= stamp.
      for (savedKey of new Set([urlKey, gameVersion ? url.origin + url.pathname : url.href])) {
        entry = state?.entries.get(savedKey);
        cached = entry && await state.cache.match(savedKey).catch(() => undefined);
        if (cached) return;
      }
    }
    // The page asks for another version than the saved one, which stays as the answer when the network fails.
    const isOtherVersion = () => Boolean(gameVersion && cached && (entry.sha256 ? !matchesStamp(entry.sha256, gameVersion) : entry.version !== gameVersion));
    await findSaved();
    if (request.headers.has("range")) {
      const saved = cached && await rangeResponse(request, cached);
      if (saved && !isOtherVersion()) return saved;
      try {
        const response = await fetchNetwork(request);
        // 416 is the new version's own answer: it is shorter than the part asked for.
        const failed = response.type === "error" || (response.status >= 400 && response.status !== 416);
        return saved && failed ? saved : response;
      } catch (error) {
        if (saved) return saved;
        throw error;
      }
    }
    const isShell = shellAsset(safeName(url));
    const stamped = url.searchParams.has("v");
    // New cartridges arrive while the site is open. Keep the last index for offline launches.
    if (url.pathname === "/games/99v-games/emu/cdn.json") force = true;
    // Already on its way for offline play. Downloading it again next to that takes both twice as long. The game sees
    // nothing meanwhile, so a big file on a slow connection doesn't wait for long.
    if (!cached && !force && warmUrls.has(urlKey)) {
      await within(warmUrls.get(urlKey).catch(() => {}), 5_000);
      await findSaved();
    }
    const otherVersion = isOtherVersion();
    if (cached && !force && !otherVersion) {
      record(request.url, "device", cached);
      defer(addOwner(savedKey, group));
      if (!stamped && isShell && Date.now() - entry.stored > 60_000) {
        defer(refreshAsset(request, fetchNetwork, "", preferred, expectedSize));
      } else if ((!stamped || (gameVersion && !entry.sha256)) && !isShell && Date.now() - entry.stored > REFRESH) {
        defer(refreshChanged(request, fetchNetwork, group, preferred, entry, expectedSize));
      }
      return cached;
    }
    try {
      if (force) return await loadAsset(request, fetchNetwork, isShell ? "" : group, preferred, defer, expectedSize);
      const jobs = [];
      const response = loadAsset(request, fetchNetwork, isShell ? "" : group, preferred, job => jobs.push(job), expectedSize);
      if (!foreground.has(urlKey)) {
        const saved = response.catch(() => {}).then(() => Promise.allSettled(jobs)).finally(() => foreground.delete(urlKey));
        foreground.set(urlKey, saved);
        defer(saved);
      } else {
        defer(response.catch(() => {}).then(() => Promise.allSettled(jobs)));
      }
      const answer = await response;
      if (otherVersion && !answer.ok) throw new Error("The new version did not load");
      return answer;
    } catch (error) {
      if (cached) return record(request.url, "device", cached, "network failed"), cached;
      if (state && (!url.search || (stamped && url.searchParams.size === 1))) {
        url.search = "";
        const fallback = await state.cache.match(assetKey(url));
        if (fallback) return record(request.url, "device", fallback, "older saved copy"), fallback;
        if (isShell) {
          const newest = [...state.entries].filter(([key]) => key.startsWith(url.href + "?v=") &&
            new URL(key).searchParams.size === 1).sort((a, b) => b[1].stored - a[1].stored)[0];
          if (newest) {
            const previous = await state.cache.match(newest[0]);
            if (previous) return record(request.url, "device", previous, "older saved copy"), previous;
          }
        }
      }
      // Nothing saved, so the page gets the gateway's own answer.
      if (error.response) return error.response;
      record(request.url, "failed", null);
      throw error;
    }
  }

  async function loadAsset(request, network, group, preferred, defer, size) {
    const url = toUrl(request.url);
    const gameVersion = gameStamp(url);
    const key = assetKey(url);
    const version = url.searchParams.get("v");
    const path = version && /^[a-z0-9]{7,}$/i.test(version) ? url.pathname + "?v=" + version : url.pathname;
    const pendingHash = url.origin === origin || isBundle(url.pathname) ? contentHash(path) : Promise.resolve();
    const [client] = await peers(preferred);
    const hash = client ? await pendingHash : undefined;
    const peer = await fromPeer(request.url, hash, client);
    if (peer) {
      record(request.url, "peer", peer);
      defer(save(key, peer.clone(), hash.size, group, hash.sha256));
      return peer;
    }
    const response = await network(request, true);
    record(request.url, "network", response);
    if (response.type === "error") throw new Error("The asset network request failed");
    if (gatewayDown(response.status)) throw Object.assign(new Error("The site is down"), { response });
    if (publicBytes(response, url)) {
      const copy = response.clone();
      defer(pendingHash.then(metadata => saveNetwork(key, copy, group, metadata, size, gameVersion || undefined)));
      return decoded(response);
    }
    return response;
  }

  // Game files have no version stamp, so ask the server for the current checksum and download only what changed.
  async function refreshChanged(request, network, group, client, entry, size) {
    const url = new URL(request.url);
    if (url.origin !== origin && !isBundle(url.pathname)) return;
    const hash = await contentHash(url.pathname);
    // Big files are stored without a checksum. Their size is the only thing left to compare.
    if (!hash || (entry.sha256 ? hash.sha256 === entry.sha256 : hash.size === entry.size)) return;
    // The browser's HTTP cache can still hold the old bytes.
    return refreshAsset(new Request(request, { cache: "no-cache" }), network, group, client, size);
  }

  function refreshAsset(request, network, group, client, size) {
    const key = assetKey(toUrl(request.url));
    if (warmUrls.has(key)) return warmUrls.get(key);
    const work = (async () => {
      const jobs = [];
      const response = await asset(request, network, group, client, job => jobs.push(job), size, true);
      void response.body?.cancel().catch(() => {});
      await Promise.allSettled(jobs);
    })().finally(() => warmUrls.delete(key));
    warmUrls.set(key, work);
    return work;
  }

  async function warmPage(url, network, group) {
    const key = pageUrl(url).href;
    const state = await openIndex();
    const entry = state.entries.get(key);
    if (entry && Date.now() - entry.stored < REFRESH && await state.cache.match(key)) return;
    const query = new URLSearchParams({ path: url.pathname + url.search });
    const response = await metadataRequest("/offline-page.html?" + query);
    if (!response.ok || response.headers.get("x-webgfa-offline") !== "page") return;
    const html = await response.text();
    const bytes = new TextEncoder().encode(html).byteLength;
    await save(key, decoded(response, html, bytes), bytes, group);
    // The server stamps scripts and styles in the offline page too. Warm those exact URLs.
    const urls = new Set();
    for (const match of html.matchAll(/(?:\b(?:href|src)\s*=\s*["']|")(\/?[^"'\s<>]+\.(?:m?js|css|ico|png|webp)(?:\?v=[\w-]+)?)["']/gi)) {
      const assetUrl = new URL(match[1], key);
      if (assetUrl.origin === origin && shellAsset(safeName(assetUrl))) urls.add(assetUrl.href);
    }
    await Promise.allSettled([...urls].map(href => prefetch(toUrl(href), network, "", null)));
  }

  async function prefetch(url, network, group, size) {
    const state = await openIndex();
    const key = assetKey(url);
    if (foreground.has(key)) await foreground.get(key);
    if (warmUrls.has(key)) await warmUrls.get(key);
    if (state.entries.has(key) && await state.cache.match(key)) return addOwner(key, group);
    return refreshAsset(new Request(url, { credentials: "omit" }), network, group, null, size);
  }

  // Pages ask for the public catalog only when the site is down, so nothing else brings a new game list.
  async function warmCatalog(network) {
    const url = toUrl(CATALOG);
    const saved = (await openIndex()).entries.get(url.href);
    if (!saved || Date.now() - saved.stored < REFRESH) return prefetch(url, network, "", null);
    return refreshAsset(new Request(url, { credentials: "omit" }), network, "", null);
  }

  function warmShell(network) {
    if (Date.now() - shellUpdated < REFRESH) return Promise.resolve();
    shellUpdated = Date.now();
    return Promise.allSettled([
      warmPage(toUrl("/"), network, ""), warmPage(toUrl("/toolbar.html"), network, ""),
      ...shell.map(path => path === CATALOG ? warmCatalog(network) : prefetch(toUrl(path), network, "", null)),
    ]);
  }

  function warmGame(url, network, group) {
    if (!group) return Promise.resolve();
    // Two games can share a bundle, and the server lists the files of the one that is open.
    const page = group + pageUrl(url).pathname;
    if (warming.has(page)) return warming.get(page);
    const work = nextWarm.catch(() => {}).then(async () => {
      const query = new URLSearchParams({ path: url.pathname + url.search });
      // A big game's list is over a megabyte with its checksums.
      const answer = await metadataRequest("/api/content-hashes/game?" + query, 30_000).catch(() => null);
      if (!answer?.ok) return;
      const { files } = await answer.json();
      const state = await openIndex();
      // visit() may still be writing down that this game is open.
      await serialize(() => {});
      const limit = await capacity(state);
      const keep = [...state.entries.values()].reduce((sum, entry) => sum + (entry.games.length ? 0 : entry.size), 0);
      let remaining = Math.max(0, limit - keep);
      // Keep the open game ahead of speculative downloads, including when two tabs open at once.
      for (let i = 0; i < files.length && state.games.has(group); i += 4) {
        const jobs = [];
        for (const file of files.slice(i, i + 4)) {
          if (file.size > remaining) continue;
          remaining -= file.size;
          const next = new URL(file.path, origin);
          if (next.origin !== origin) continue;
          if (file.page) {
            if (group.includes("?") && pageUrl(next).pathname === pageUrl(url).pathname) continue;
            jobs.push(warmPage(next, network, group));
          } else {
            // The list has the checksums of CDN files, which saves asking for them again.
            if (file.sha256) rememberHash(next.pathname, { sha256: file.sha256, size: file.size, type: file.type });
            jobs.push(prefetch(next, network, group, file.size));
          }
        }
        await Promise.allSettled(jobs);
      }
    }).finally(() => warming.delete(page));
    warming.set(page, work);
    nextWarm = work;
    return work;
  }

  // The toolbar and catalog are small HTML documents. Wait for their body too:
  // receiving headers alone can still leave the inner frame blank indefinitely.
  async function startupPage(request, network, trace) {
    const signal = AbortSignal.timeout(10_000);
    try {
      const response = await network(request, false, signal);
      trace.headers = Date.now() - trace.start;
      const ray = response.headers.get("cf-ray");
      if (/^[a-f0-9]{16,20}-[A-Z]{3}$/i.test(ray || "")) trace.ray = ray;
      if (response.status && !response.headers.has("x-webgfa-upstream-unreachable")) trace.status = response.status;
      if (!response.ok || !response.body || response.redirected) return response;
      const body = await response.arrayBuffer();
      return decoded(response, body, body.byteLength);
    } catch (error) {
      // Body streams may report AbortError even when it was our deadline.
      throw signal.aborted ? signal.reason : error;
    }
  }

  async function savedPage(key) {
    try {
      return await within(caches.open(CACHE).then(cache => cache.match(key.href)), 1500);
    } catch { return undefined; }
  }

  // Keep the trace on this navigation only. Never serialize a URL, response body,
  // exception message or arbitrary header. Server-Timing belongs to the page that loaded.
  function describeStartup(trace, result) {
    const source = trace.error ? trace.error + (trace.status ? " after HTTP " + trace.status : " before HTTP response")
      : trace.status ? "upstream HTTP " + trace.status : "network failure before HTTP response";
    return trace.page + " fetch: " + source +
      (trace.headers === undefined ? "" : ", headers " + trace.headers + " ms") +
      ", fetch " + trace.ms + " ms, " + result +
      (trace.ray ? ", CF-Ray " + trace.ray : "");
  }

  function withTrace(response, trace, result) {
    if (!trace || response.type === "error" || response.redirected || (response.status >= 300 && response.status < 400)) return response;
    const headers = new Headers(response.headers);
    headers.append("Server-Timing", 'webgfa-startup;dur=' + trace.ms + ';desc="' + describeStartup(trace, result) + '"');
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }

  // Self-contained for a failed toolbar, even if no site JavaScript can load.
  function startupDebug() {
    const detail = document.getElementById("startup-detail").textContent;
    const report = ["WebGFA debug report", "time: " + new Date().toISOString(), detail,
      "online: " + navigator.onLine, "worker: " + (navigator.serviceWorker?.controller?.state || "none")].join("\n");
    const panel = document.getElementById("startup-report");
    const area = panel.querySelector("textarea");
    const upload = panel.querySelector(".upload");
    const status = panel.querySelector("[role=status]");
    area.value = report;
    let pending = false, sent = false;
    async function send() {
      if (pending || sent) return;
      pending = upload.disabled = true;
      status.textContent = "Uploading…";
      try {
        const res = await fetch("/api/debug-reports", { method: "POST", headers: { "Content-Type": "text/plain;charset=UTF-8" },
          body: report, referrerPolicy: "no-referrer", signal: AbortSignal.timeout(8000) });
        if (!res.ok) { status.textContent = "Upload failed. HTTP " + res.status + "."; return; }
        const { id } = await res.json();
        if (!/^[a-f0-9]{10}$/.test(id)) throw new Error();
        sent = true;
        upload.hidden = true;
        status.textContent = "Uploaded to WebGFA. Report ID: " + id;
      } catch (error) {
        status.textContent = error.name === "TimeoutError" ? "Upload timed out after 8 seconds." : "Upload failed. Keep this report and try again.";
      } finally { pending = upload.disabled = false; }
    }
    upload.onclick = send;
    const copy = panel.querySelector(".copy");
    copy.onclick = async () => {
      try { await navigator.clipboard.writeText(report); }
      catch { area.select(); }
    };
    const save = panel.querySelector(".save");
    save.onclick = () => {
      const href = URL.createObjectURL(new Blob([report], { type: "text/plain" }));
      Object.assign(document.createElement("a"), { href, download: "webgfa-debug.txt" }).click();
      setTimeout(() => URL.revokeObjectURL(href), 10000);
    };
    function show() {
      if (!panel.hidden) return;
      panel.hidden = false;
      copy.click();
      save.click();
      send();
    }
    try {
      if (top !== window && top.document.body.dataset.startup) {
        top.document.body.dataset.diagnostics = detail;
        if (top.showLauncherDebug) {
          document.getElementById("startup-debug").onclick = top.showLauncherDebug;
        }
      }
    } catch { /* An unrelated parent has no access to this report. */ }
    const button = document.getElementById("startup-debug");
    button.onclick ??= show;
    addEventListener("keydown", event => {
      if (event.isTrusted && !event.repeat && event.code === "KeyD" && event.ctrlKey && event.shiftKey && event.altKey && !event.metaKey) {
        event.preventDefault();
        button.click();
      }
    });
  }

  function offlinePage(status, timeoutPage, trace) {
    const detail = trace && describeStartup(trace, "no saved copy, retry page");
    const reason = timeoutPage ? `The ${timeoutPage} did not finish loading within 10 seconds.` : status ? `The server returned HTTP ${status}.` : "The network request failed.";
    return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
      <title>Can't reach the site</title>
      <body style="font:1rem/1.5 system-ui;background:#0b0d11;color:#e6e6e6;padding:2rem">
      <h1>Can't reach the site</h1><p>${reason} No saved copy was available.</p>
      <style>button{font:inherit;background:#26344b;color:inherit;border:1px solid #53627d;border-radius:.55rem;padding:.55rem 1rem;cursor:pointer}
      textarea{background:#0b0d11;color:inherit;border:1px solid #53627d;border-radius:.55rem;padding:.75rem;margin:1rem 0;box-sizing:border-box}</style>
      <button onclick="location.reload()">Try again</button>
      ${detail ? `<p id="startup-detail">${detail}</p>
      <button type="button" id="startup-debug">Debug info</button>
      <div id="startup-report" hidden><textarea readonly aria-label="Debug report" style="width:100%;height:9em"></textarea>
      <button class="copy">Copy</button> <button class="save">Download</button> <button class="upload">Retry upload</button>
      <p role="status"></p></div>` : ""}
      <p><a href="/" style="color:#b5c7ff">Back to the game library</a></p>
      <script>
        function retry() {
          if (typeof document !== "undefined" && (document.querySelector("#startup-report:not([hidden])") ||
              document.querySelector("#webgfa-debug-overlay[open]"))) return;
          try { if (typeof top !== "undefined" && top.document.querySelector("#webgfa-debug-overlay[open]")) return; } catch {}
          location.reload();
        }
        window.addEventListener("online", retry, { once: true });
        // Retry a brief server restart once. Never loop or overwrite a game's history state.
        if (${Boolean(status)} && history.state === null) {
          history.replaceState({ webgfaRetried: true }, "");
          setTimeout(retry, 5000);
        }
      </script>${detail ? `<script>(${startupDebug.toString()})();</script>` : ""}`, {
      status: status || 503, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    });
  }

  async function gameForClient(id) {
    if (!id) return "";
    if (clientsByGame.has(id)) return clientsByGame.get(id);
    const client = await self.clients.get(id);
    return client ? gameGroup(new URL(client.url)) : "";
  }

  async function handle(event, network, defer) {
    const request = event.request;
    const url = new URL(request.url);
    const name = safeName(url);
    const navigation = request.mode === "navigate";
    const group = gameGroup(url);
    if (navigation) {
      const referrer = request.referrer && request.referrer !== "about:client" ? toUrl(request.referrer) : null;
      const sourceGame = group || (playable(name) ? await gameForClient(event.clientId) ||
        (referrer?.origin === origin && gameGroup(referrer)) : "");
      const shellPage = name === "/" || name === "/index.html" || name === "/toolbar.html";
      const canSavePage = shellPage || (playable(name) && htmlPath(name));
      if (event.resultingClientId && sourceGame) {
        clientsByGame.set(event.resultingClientId, sourceGame);
        if (clientsByGame.size > 300) clientsByGame.delete(clientsByGame.keys().next().value);
      }
      const trace = shellPage && { page: name === "/toolbar.html" ? "Toolbar" : "Home", start: Date.now() };
      let failure, timeoutPage;
      try {
        const response = shellPage ? await startupPage(request, network, trace) : await network(request);
        record(request.url, "network", response);
        if (trace) trace.ms = Date.now() - trace.start;
        if (response.type !== "error" && !response.headers.has("x-webgfa-upstream-unreachable") && !gatewayDown(response.status)) {
          if (canSavePage && response.ok && (response.redirected === false || toUrl(response.url).origin === origin)) {
            const ready = restoreCache();
            defer(ready.then(() => visit(sourceGame)));
            defer(ready.then(() => warmPage(url, network, sourceGame)));
            if (group && !request.headers.has("range")) defer(ready.then(() => warmGame(url, network, group)));
          }
          return withTrace(response, trace, "network");
        }
        failure = response;
      } catch (error) {
        if (trace) {
          trace.ms = Date.now() - trace.start;
          trace.error = ["TimeoutError", "AbortError", "TypeError"].includes(error?.name) ? error.name : "network failure";
        }
        if (shellPage && error?.name === "TimeoutError") timeoutPage = name === "/toolbar.html" ? "toolbar" : "home page";
      }
      const key = pageUrl(url);
      const cached = canSavePage && await savedPage(key);
      if (cached) {
        record(request.url, "device", cached, "saved page");
        defer(visit(sourceGame));
        if (key.pathname.endsWith("/") && !url.pathname.endsWith("/") && !/\.html?$/i.test(name)) {
          return Response.redirect(key.href, 302);
        }
        return withTrace(decoded(cached), trace, "saved copy");
      }
      // The launcher already provides the browser's fetch error and a retry button.
      if (failure?.headers.has("x-webgfa-upstream-unreachable")) return failure;
      record(request.url, "failed", failure ?? null, "offline page shown");
      return withTrace(offlinePage(failure?.status, timeoutPage, trace), trace, "no saved copy, retry page");
    }
    const owner = shellAsset(name) ? "" : (await gameForClient(event.clientId)) || group;
    if (!owner && !shellAsset(name)) {
      const response = await network(request);
      record(request.url, "network", response);
      return response;
    }
    return asset(request, network, owner, event.clientId, defer);
  }

  function eligible(request) {
    const url = new URL(request.url);
    if ((url.origin !== origin && url.origin !== cdnOrigin) || request.method !== "GET" || request.headers.has("authorization") ||
        request.headers.has("upgrade")) return false;
    const name = safeName(url);
    if (!name || /^\/(?:api|scramjet|wisp|admin)(?:\/|$)/i.test(name) || /^\/offline-page\.html$/i.test(name)) return false;
    if (url.origin === cdnOrigin && origin !== cdnOrigin) {
      return request.mode !== "navigate" && playable(name) && !htmlPath(name);
    }
    if (request.mode === "navigate") return true;
    return shellAsset(name) || gameFile(name);
  }

  function direct(request, asset = false, deadline) {
    if (!asset) return deadline ? fetch(request, { signal: AbortSignal.any([request.signal, deadline]) }) : fetch(request);
    // A bundle can redirect to R2. CORS lets us store the bytes under the site's URL.
    const credentials = request.credentials === "omit" ? "omit" : "same-origin";
    const cache = request.cache === "only-if-cached" ? "default" : request.cache;
    return fetch(new Request(request, { mode: "cors", redirect: "follow", credentials, cache }));
  }

  function respond(event, network = direct) {
    const jobs = [];
    const defer = job => jobs.push(Promise.resolve(job).catch(() => {}));
    const response = handle(event, network, defer).catch(() => network(event.request));
    event.waitUntil(within(response.catch(() => {}).then(() => Promise.allSettled(jobs)), EVENT_LIMIT));
    return response;
  }

  function begin(network) {
    self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
    self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));
    self.addEventListener("message", event => {
      const client = event.source;
      if (!client?.url || !client.id) return;
      const url = new URL(client.url);
      if (url.origin !== origin && url.href !== "about:blank") return;
      if (event.data?.type === "webgfa-network-log" && event.ports[0]) {
        event.ports[0].postMessage({ deliveries: deliveries.slice(), launcher: viaLauncher });
        return;
      }
      if (event.data?.type === "webgfa-offline-debug" && event.ports[0]) {
        if (/^\/(?:scramjet\/go\/|games\/(?:un)?krillion\/play(?:\/|$))/.test(url.pathname)) return;
        const port = event.ports[0];
        event.waitUntil(openIndex().then(state => {
          // The index already knows byte counts, so a debug report doesn't have to open every cached response.
          const games = [...state.games].sort(([, a], [, b]) => b - a).slice(0, 150);
          port.postMessage({ entries: state.entries.size, bytes: state.total, gameCount: state.games.size, games });
        }).catch(() => port.postMessage(null)));
        return;
      }
      if (event.data?.type === "webgfa-p2p-ready") {
        readyClients.add(client.id);
        event.waitUntil(within(serialize(async () => {
          const state = await openIndex();
          const active = new Set((await self.clients.matchAll({ type: "window", includeUncontrolled: true })).map(window => window.id));
          await changeIndex(state, ["peers"], store => {
            for (const id of readyClients) {
              if (active.has(id)) store("peers").put(true, id);
              else store("peers").delete(id);
            }
          });
          for (const id of readyClients) if (!active.has(id)) readyClients.delete(id);
        }).catch(() => {}), EVENT_LIMIT));
        return;
      }
      if (event.data?.type !== "webgfa-offline-visit" || url.origin !== origin) return;
      const group = gameGroup(url);
      const work = restoreCache().then(() => {
        const jobs = [warmShell(network)];
        if (group) {
          jobs.push(visit(group), warmPage(url, network, group), warmGame(url, network, group));
        }
        return Promise.allSettled(jobs);
      });
      event.waitUntil(within(work, EVENT_LIMIT));
    });
  }

  self.webgfaOffline = {
    install() {
      begin(direct);
      self.addEventListener("fetch", event => {
        if (eligible(event.request)) event.respondWith(respond(event));
      });
    },
    launcher(site, network) {
      upstream = site;
      viaLauncher = true;
      begin(network);
      return { eligible, respond: event => respond(event, network) };
    },
  };
})();
