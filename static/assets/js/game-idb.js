const viewTypes = new Map([
    Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array,
    Int32Array, Uint32Array, Float32Array, Float64Array, BigInt64Array,
    BigUint64Array, DataView,
].map(type => [type.name, type]));
if (typeof Float16Array !== "undefined") viewTypes.set("Float16Array", Float16Array);

function isGameDatabase(name) {
    // UnityCache stores downloaded builds. Unity player saves live in IDBFS. "$scramjet" and bare-mux's database
    // belong to the Scramjet proxy behind the Spotify and TikTok tools: proxy settings, not game progress, and a
    // restore into them fails because their stores are created by Scramjet, not by the backup.
    return typeof name === "string" && name !== "UnityCache" && !/^webgfa|^webgpt|^\$scramjet|^bare-?mux/i.test(name);
}

function invalidBackup() {
    return new Error("Invalid IndexedDB data in this backup.");
}

function bytesToBase64(bytes) {
    const parts = [];
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        parts.push(String.fromCharCode(...bytes.subarray(offset, offset + 0x8000)));
    }
    return btoa(parts.join(""));
}

function base64ToBytes(value) {
    return Uint8Array.from(atob(value), character => character.charCodeAt(0));
}

async function encodeValue(value) {
    const nodes = [];
    const seen = new Map();
    const pending = [];

    function encode(entry) {
        if (entry === undefined) return ["undefined"];
        if (typeof entry === "bigint") return ["bigint", String(entry)];
        if (typeof entry === "number" && (!Number.isFinite(entry) || Object.is(entry, -0))) {
            return ["number", Object.is(entry, -0) ? "-0" : String(entry)];
        }
        if (entry === null || ["string", "number", "boolean"].includes(typeof entry)) return entry;
        if (seen.has(entry)) return ["ref", seen.get(entry)];

        const index = nodes.length;
        seen.set(entry, index);
        nodes.push(null);

        if (Array.isArray(entry)) {
            nodes[index] = ["array", entry.length, Object.entries(entry).map(([key, item]) => [key, encode(item)])];
        } else if (entry instanceof Date) {
            nodes[index] = ["date", encode(entry.getTime())];
        } else if (entry instanceof RegExp) {
            nodes[index] = ["regexp", entry.source, entry.flags];
        } else if (entry instanceof Map) {
            nodes[index] = ["map", [...entry].map(([key, item]) => [encode(key), encode(item)])];
        } else if (entry instanceof Set) {
            nodes[index] = ["set", [...entry].map(encode)];
        } else if (entry instanceof ArrayBuffer) {
            nodes[index] = ["buffer", bytesToBase64(new Uint8Array(entry))];
        } else if (ArrayBuffer.isView(entry)) {
            nodes[index] = ["view", entry.constructor.name, encode(entry.buffer),
                entry.byteOffset, entry instanceof DataView ? entry.byteLength : entry.length];
        } else if (entry instanceof Blob) {
            const node = entry instanceof File
                ? ["file", "", entry.type, entry.name, entry.lastModified]
                : ["blob", "", entry.type];
            nodes[index] = node;
            pending.push(entry.arrayBuffer().then(buffer => {
                node[1] = bytesToBase64(new Uint8Array(buffer));
            }));
        } else if (Object.prototype.toString.call(entry) === "[object Object]") {
            nodes[index] = ["object", Object.entries(entry).map(([key, item]) => [key, encode(item)])];
        } else {
            const error = new Error("This game stores values that WebGFA cannot back up.");
            error.valueType = Object.prototype.toString.call(entry).slice(8, -1);
            throw error;
        }

        return ["ref", index];
    }

    const root = encode(value);
    await Promise.all(pending);
    return { root, nodes };
}

export function decodeValue(input) {
    if (!input || !Array.isArray(input.nodes) || !Object.hasOwn(input, "root")) throw invalidBackup();
    const values = new Map();

    function decode(entry) {
        if (entry === null || ["string", "boolean"].includes(typeof entry) || Number.isFinite(entry)) return entry;
        if (!Array.isArray(entry)) throw invalidBackup();
        const [type, value] = entry;
        if (type === "undefined") return undefined;
        if (type === "bigint" && typeof value === "string") return BigInt(value);
        if (type === "number" && ["NaN", "Infinity", "-Infinity", "-0"].includes(value)) return Number(value);
        if (type !== "ref" || !Number.isInteger(value) || !Array.isArray(input.nodes[value])) throw invalidBackup();
        if (values.has(value)) return values.get(value);

        const [nodeType, first, second, third, fourth] = input.nodes[value];
        let result;
        switch (nodeType) {
        case "object":
        case "array": {
            result = nodeType === "array" ? new Array(first) : {};
            values.set(value, result);
            for (const [key, item] of nodeType === "array" ? second : first) {
                if (typeof key !== "string") throw invalidBackup();
                Object.defineProperty(result, key, {
                    value: decode(item), writable: true, enumerable: true, configurable: true,
                });
            }
            return result;
        }
        case "map":
            result = new Map();
            values.set(value, result);
            for (const [key, item] of first) result.set(decode(key), decode(item));
            return result;
        case "set":
            result = new Set();
            values.set(value, result);
            for (const item of first) result.add(decode(item));
            return result;
        case "date":
            result = new Date(decode(first));
            break;
        case "regexp":
            result = new RegExp(first, second);
            break;
        case "buffer":
            result = base64ToBytes(first).buffer;
            break;
        case "view": {
            const View = viewTypes.get(first);
            if (!View) throw invalidBackup();
            const buffer = decode(second);
            if (!(buffer instanceof ArrayBuffer)) throw invalidBackup();
            result = new View(buffer, third, fourth);
            break;
        }
        case "blob":
            result = new Blob([base64ToBytes(first)], { type: second });
            break;
        case "file":
            result = new File([base64ToBytes(first)], third, { type: second, lastModified: fourth });
            break;
        default:
            throw invalidBackup();
        }
        values.set(value, result);
        return result;
    }

    return decode(input.root);
}

function validKeyPath(path) {
    return typeof path === "string" || (Array.isArray(path) && path.every(part => typeof part === "string"));
}

function readNamedEntries(entries, read) {
    if (!Array.isArray(entries)) throw invalidBackup();
    const names = new Set();
    return entries.map(entry => {
        if (!entry || typeof entry.name !== "string" || names.has(entry.name)) throw invalidBackup();
        names.add(entry.name);
        return read(entry);
    });
}

export function readGameDatabases(input) {
    if (input == null) return [];
    if (!Array.isArray(input)) throw invalidBackup();
    return readNamedEntries(input.filter(entry => typeof entry?.name !== "string" || isGameDatabase(entry.name)), database => {
        if (!Number.isSafeInteger(database.version) || database.version < 1) throw invalidBackup();
        const stores = readNamedEntries(database.stores, store => {
            if ((store.keyPath !== null && !validKeyPath(store.keyPath))
                || typeof store.autoIncrement !== "boolean" || !Array.isArray(store.records)) throw invalidBackup();
            const indexes = readNamedEntries(store.indexes, index => {
                if (!validKeyPath(index.keyPath) || typeof index.unique !== "boolean"
                    || typeof index.multiEntry !== "boolean") throw invalidBackup();
                const { name, keyPath, unique, multiEntry } = index;
                return { name, keyPath, unique, multiEntry };
            });
            const records = store.records.map(record => {
                if (!record?.key || !Array.isArray(record.key.nodes)
                    || !record.value || !Array.isArray(record.value.nodes)) throw invalidBackup();
                return { key: record.key, value: record.value };
            });
            const { name, keyPath, autoIncrement } = store;
            return { name, keyPath, autoIncrement, indexes, records };
        });
        return { name: database.name, version: database.version, stores };
    });
}

export function databaseItemCount(databases = []) {
    return databases.reduce((total, database) => database.stores.reduce(
        (count, store) => count + store.records.length, total,
    ), 0);
}

function openDatabase(name, version, upgrade) {
    return new Promise((resolve, reject) => {
        const request = version === undefined ? indexedDB.open(name) : indexedDB.open(name, version);
        let cancelled = false;
        let failure;
        request.onblocked = () => {
            cancelled = true;
            reject(new Error("Close other tabs running this game, then try again."));
        };
        request.onupgradeneeded = () => {
            try {
                if (cancelled || !upgrade) request.transaction.abort();
                else upgrade(request.transaction, request.result);
            } catch (error) {
                failure = error;
                request.transaction.abort();
            }
        };
        request.onerror = () => reject(failure ?? request.error);
        request.onsuccess = () => {
            const database = request.result;
            database.onversionchange = () => database.close();
            if (cancelled) database.close();
            else resolve(database);
        };
    });
}

function transactionDone(transaction) {
    return new Promise((resolve, reject) => {
        transaction.oncomplete = resolve;
        transaction.onabort = () => reject(transaction.error ?? new Error("The IndexedDB transaction was aborted."));
    });
}

function readStore(store) {
    const { name, keyPath, autoIncrement } = store;
    const indexes = [...store.indexNames].map(indexName => {
        const index = store.index(indexName);
        return { name: indexName, keyPath: index.keyPath, unique: index.unique, multiEntry: index.multiEntry };
    });
    const records = [];
    const request = store.openCursor();
    request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        records.push({ key: cursor.primaryKey, value: cursor.value });
        cursor.continue();
    };
    return { name, keyPath, autoIncrement, indexes, records };
}

async function captureDatabase(name) {
    const database = await openDatabase(name);
    try {
        const storeNames = [...database.objectStoreNames];
        const stores = [];
        if (storeNames.length) {
            const transaction = database.transaction(storeNames, "readonly");
            const done = transactionDone(transaction);
            for (const storeName of storeNames) stores.push(readStore(transaction.objectStore(storeName)));
            await done;
        }
        // A record WebGFA can't encode (often a library's CryptoKey or similar, not a game save) is left
        // out on its own. Failing the whole capture would drop every game's database saves on the site.
        const skipped = new Map();
        for (const store of stores) {
            const encoded = await Promise.all(store.records.map(async ({ key, value }) => {
                try {
                    return { key: await encodeValue(key), value: await encodeValue(value) };
                } catch (error) {
                    const type = error?.valueType ?? "unknown";
                    skipped.set(`${store.name}: ${type}`, (skipped.get(`${store.name}: ${type}`) ?? 0) + 1);
                    return null;
                }
            }));
            store.records = encoded.filter(Boolean);
        }
        if (skipped.size) {
            console.debug(`WebGFA saves: skipped records it can't back up in "${name}"`,
                Object.fromEntries(skipped));
        }
        return { name, version: database.version, stores };
    } finally {
        database.close();
    }
}

export async function captureGameDatabase(name) {
    if (typeof name !== "string" || !isGameDatabase(name)) return null;
    try {
        if (typeof globalThis.indexedDB?.databases === "function") {
            const list = await indexedDB.databases();
            if (!list.some(entry => entry?.name === name)) return null;
        }
        return await captureDatabase(name);
    } catch (error) {
        console.debug(`WebGFA saves: couldn't read database "${name}"`, error);
        return null;
    }
}

export async function captureGameDatabases() {
    if (typeof globalThis.indexedDB?.databases !== "function") {
        throw new Error("This browser cannot list IndexedDB game saves.");
    }
    const databases = [];
    for (const { name } of await indexedDB.databases()) {
        if (typeof name !== "string" || !isGameDatabase(name)) continue;
        // One database that won't open or read shouldn't cost every other game its backup.
        try {
            databases.push(await captureDatabase(name));
        } catch (error) {
            console.debug(`WebGFA saves: couldn't read database "${name}"`, error);
        }
    }
    return databases;
}

function sameKeyPath(first, second) {
    return JSON.stringify(first) === JSON.stringify(second);
}

function writeStores(database, transaction, stores, canUpgrade, previous) {
    // Replace only keys captured for this game. A store can also contain other games'
    // folders and values the encoder skipped. Delete first so unique index values can move.
    for (const old of previous) {
        if (!database.objectStoreNames.contains(old.name)) continue;
        const store = transaction.objectStore(old.name);
        for (const record of old.records) store.delete(decodeValue(record.key));
    }
    for (const saved of stores) {
        const store = database.objectStoreNames.contains(saved.name)
            ? transaction.objectStore(saved.name)
            : canUpgrade ? database.createObjectStore(saved.name, saved) : null;
        if (!store || !sameKeyPath(store.keyPath, saved.keyPath) || store.autoIncrement !== saved.autoIncrement) {
            throw new Error("This game uses a different IndexedDB save format.");
        }
        for (const index of saved.indexes) {
            if (!store.indexNames.contains(index.name) && canUpgrade) store.createIndex(index.name, index.keyPath, index);
            if (!store.indexNames.contains(index.name)) throw new Error("An IndexedDB save index is missing.");
            const existing = store.index(index.name);
            if (!sameKeyPath(existing.keyPath, index.keyPath)
                || existing.unique !== index.unique || existing.multiEntry !== index.multiEntry) {
                throw new Error("This game uses a different IndexedDB save index.");
            }
        }
        for (const { key, value } of saved.records) {
            if (store.keyPath === null) {
                store.put(value, key);
            } else {
                const request = store.put(value);
                request.onsuccess = () => {
                    if (indexedDB.cmp(request.result, key) !== 0) transaction.abort();
                };
            }
        }
    }
}

async function restoreDatabase({ name, version, stores }, previous) {
    let upgraded = false;
    const upgrade = (transaction, database) => {
        writeStores(database, transaction, stores, true, previous);
        upgraded = true;
    };

    let database;
    try {
        database = await openDatabase(name, version, upgrade);
    } catch (error) {
        if (error.name !== "VersionError") throw error;
        database = await openDatabase(name);
    }

    try {
        if (upgraded) return;
        const scope = new Set(stores.map(store => store.name));
        for (const old of previous) if (database.objectStoreNames.contains(old.name)) scope.add(old.name);
        if (!scope.size) return;
        const transaction = database.transaction([...scope], "readwrite");
        const done = transactionDone(transaction);
        try {
            writeStores(database, transaction, stores, false, previous);
        } catch (error) {
            transaction.abort();
            await done.catch(() => {});
            throw error;
        }
        await done;
    } finally {
        database.close();
    }
}

export async function restoreGameDatabases(input, previous = []) {
    const remaining = new Map(readGameDatabases(previous).map(database => [database.name, database]));
    const databases = readGameDatabases(input).map(database => ({
        ...database,
        stores: database.stores.map(store => ({
            ...store,
            records: store.records.map(record => {
                const key = decodeValue(record.key);
                indexedDB.cmp(key, key);
                return { key, value: decodeValue(record.value) };
            }),
        })),
    }));
    const completed = [];
    for (const database of databases) {
        try {
            await restoreDatabase(database, remaining.get(database.name)?.stores ?? []);
            remaining.delete(database.name);
            completed.push(database.name);
        } catch (error) {
            const detail = error.message || "The IndexedDB transaction failed.";
            const progress = completed.length ? " Other game databases were already restored." : "";
            throw new Error(`Couldn’t restore game database "${database.name}". ${detail}${progress}`, { cause: error });
        }
    }
    // Databases omitted entirely need no writes. Defer their removal until the incoming saves succeeded.
    if (remaining.size) await deleteGameRecords([...remaining.values()]);
}


// Deletes the given records (same shape as a capture) without touching anything else.
// Databases that don't exist are skipped instead of being created.
export async function deleteGameRecords(input) {
    const existing = new Set((await indexedDB.databases()).map(entry => entry.name));
    for (const database of readGameDatabases(input)) {
        if (!existing.has(database.name)) continue;
        const handle = await openDatabase(database.name);
        try {
            const storeNames = database.stores.map(store => store.name).filter(name => handle.objectStoreNames.contains(name));
            if (!storeNames.length) continue;
            const transaction = handle.transaction(storeNames, "readwrite");
            const done = transactionDone(transaction);
            for (const store of database.stores) {
                if (!storeNames.includes(store.name)) continue;
                const target = transaction.objectStore(store.name);
                for (const record of store.records) target.delete(decodeValue(record.key));
            }
            await done;
        } finally {
            handle.close();
        }
    }
}
