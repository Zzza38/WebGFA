import { createHash } from "node:crypto";
import { db, isTestPlayer, metadata } from "./database.js";
import { countToolOpen, mergeToolHours } from "./player-analytics.js";
import { DiscoveryHistory, predict } from "./discovery-model.js";
import trained from "./discovery-weights.json" with { type: "json" };
import { gamesFor } from "./catalog.js";

const day = 86_400_000;
type Lane = "favorite" | "linked" | "popular" | "wildcard" | "return";
export interface FeedItem {
    name: string;
    url: string;
    kind: "Game" | "App";
    reason: string;
    lane: Lane;
    source?: string;
    group?: "favorite" | "discovery";
}
type Session = { player: string; game: string; view: string; input_at: number; active_ms: number; next_view: string | null; switched_to: string | null };
type GameStats = { game_name: string; weekly: number; monthly: number; all_time: number };
type Votes = Map<string, number>;
type Model = ReturnType<typeof collectModel>;

db.exec(`
    CREATE TABLE IF NOT EXISTS rec_tools (
        player TEXT NOT NULL, name TEXT NOT NULL, opens INTEGER NOT NULL, last_at INTEGER NOT NULL,
        PRIMARY KEY (player, name)
    );
    CREATE TABLE IF NOT EXISTS rec_feedback (
        player TEXT NOT NULL, action TEXT NOT NULL, subject TEXT NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (player, action, subject)
    );
    CREATE TABLE IF NOT EXISTS rec_impressions (
        player TEXT NOT NULL, name TEXT NOT NULL, visit TEXT NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (player, name, visit)
    );
    CREATE INDEX IF NOT EXISTS rec_impression_age ON rec_impressions(at);
    CREATE TABLE IF NOT EXISTS rec_choices (
        player TEXT NOT NULL, lane TEXT NOT NULL, search_group TEXT NOT NULL, weight REAL NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (player, lane, search_group)
    );
    CREATE TABLE IF NOT EXISTS rec_clicks (
        player TEXT NOT NULL, name TEXT NOT NULL, lane TEXT NOT NULL, grp TEXT NOT NULL, from_search INTEGER NOT NULL, at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS rec_clicks_player ON rec_clicks(player, at DESC);
`);

// The Spotify tools were renamed on 2026-12-10: "Spotify" (YouTube Music audio) became "Fake Spotify", and
// "Spotify Web Player" (the real one) became "Spotify". Move the saved tool history to the new names once, in
// this order. A marker keeps a second start from turning the new "Spotify" rows into "Fake Spotify".
if (!metadata.get("renamed-spotify-tools")) {
    db.transaction(() => {
        for (const [from, to] of [["Spotify", "Fake Spotify"], ["Spotify Web Player", "Spotify"]]) {
            // Merge when the new name already has a row for that player instead of failing on the primary key.
            db.prepare(`INSERT INTO rec_tools SELECT player,?,opens,last_at FROM rec_tools WHERE name=?
                ON CONFLICT(player,name) DO UPDATE SET opens=opens+excluded.opens,last_at=max(last_at,excluded.last_at)`).run(to, from);
            db.prepare("DELETE FROM rec_tools WHERE name=?").run(from);
            db.prepare("UPDATE rec_clicks SET name=? WHERE name=?").run(to, from);
        }
        metadata.set("renamed-spotify-tools", new Date().toISOString());
    })();
}

export function recordFeedback(player: string, action: "similar" | "source", game: string, source: string) {
    const subject = action === "source" ? source : game;
    if (subject) db.prepare("INSERT OR REPLACE INTO rec_feedback VALUES (?,?,?,?)").run(player, action, subject, Date.now());
}

let lastPrune = 0;
const insertImpression = db.prepare("INSERT OR IGNORE INTO rec_impressions VALUES (?,?,?,?)");
export const recordImpressions = db.transaction((player: string, items: string[], visit: string) => {
    const now = Date.now();
    if (now - lastPrune > day) {
        db.prepare("DELETE FROM rec_impressions WHERE at < ?").run(now - 30 * day);
        lastPrune = now;
    }
    for (const name of new Set(items)) insertImpression.run(player, name, visit, now);
});

export const recordChoice = db.transaction((player: string, name: string, group: "favorite" | "discovery" | "grid", lane: string, fromSearch: boolean) => {
    if (!["linked", "popular", "wildcard", "favorite", "return"].includes(lane)) return;
    const searchGroup = fromSearch && group !== "grid" ? group : "";
    const now = Date.now();
    const prev = db.prepare("SELECT weight, at FROM rec_choices WHERE player=? AND lane=? AND search_group=?")
        .get(player, lane, searchGroup) as {weight: number; at: number} | undefined;
    const weight = 1 + (prev ? prev.weight * Math.pow(0.5, (now - prev.at) / (21 * day)) : 0);
    db.prepare("INSERT OR REPLACE INTO rec_choices VALUES (?,?,?,?,?)").run(player, lane, searchGroup, weight, now);
    // Append-only click log for the admin panel. The recommender itself only reads rec_choices.
    db.prepare("INSERT INTO rec_clicks VALUES (?,?,?,?,?,?)").run(player, name, lane, group, Number(fromSearch), now);
    db.prepare("DELETE FROM rec_impressions WHERE player=? AND name=?").run(player, name);
});

export const recordTool = db.transaction((player: string, name: string, now = Date.now()) => {
    if (isTestPlayer(player)) return;
    const result = db.prepare(`INSERT INTO rec_tools VALUES (?,?,1,?)
        ON CONFLICT(player,name) DO UPDATE SET opens=opens+1,last_at=excluded.last_at
        WHERE excluded.last_at-last_at >= 60000`).run(player, name, now);
    if (result.changes) countToolOpen(player, name, now);
});

export const mergePreferences = db.transaction((guest: string, account: string) => {
    if (guest === account) return;
    mergeToolHours(guest, account);
    db.prepare(`INSERT INTO rec_tools SELECT ?,name,opens,last_at FROM rec_tools WHERE player=?
        ON CONFLICT(player,name) DO UPDATE SET opens=opens+excluded.opens,last_at=max(last_at,excluded.last_at)`).run(account, guest);
    db.prepare(`INSERT INTO rec_feedback SELECT ?,action,subject,at FROM rec_feedback WHERE player=?
        ON CONFLICT(player,action,subject) DO UPDATE SET at=max(at,excluded.at)`).run(account, guest);
    db.prepare(`INSERT OR IGNORE INTO rec_impressions SELECT ?,name,visit,at FROM rec_impressions WHERE player=?`).run(account, guest);
    db.prepare(`INSERT INTO rec_choices SELECT ?,lane,search_group,weight,at FROM rec_choices WHERE player=?
        ON CONFLICT(player,lane,search_group) DO UPDATE SET weight=weight+excluded.weight,at=max(at,excluded.at)`).run(account, guest);
    db.prepare("UPDATE rec_clicks SET player=? WHERE player=?").run(account, guest);
    for (const table of ["rec_tools", "rec_choices", "rec_feedback", "rec_impressions"]) db.prepare(`DELETE FROM ${table} WHERE player=?`).run(guest);
});

function bucket<T>(map: Map<string, T>, key: string, init: () => T) {
    let value = map.get(key);
    if (value === undefined) {
        value = init();
        map.set(key, value);
    }
    return value;
}

function collectModel(now: number) {
    // Read a bounded window once for the whole site. Session rows are ordered by gameplay input,
    // so a loader that was opened and abandoned cannot teach the recommender anything.
    const sessions = db.prepare(`SELECT player,game,view,input_at,active_ms,next_view,switched_to
        FROM counted_taste_sessions WHERE input_at >= ? ORDER BY input_at DESC LIMIT 100000`)
        .all(now - 90 * day) as Session[];
    const lengths = new Map<string, number[]>();
    for (const row of sessions) {
        // A few seconds at the controls is insufficient to establish a typical successful session.
        if (row.active_ms >= 10_000) bucket(lengths, row.game, () => []).push(row.active_ms);
    }
    const typical = new Map<string, number>();
    for (const [game, values] of lengths) {
        values.sort((a,b) => a-b);
        const mid = Math.floor(values.length / 2);
        typical.set(game, (values[mid] + values[Math.floor((values.length - 1) / 2)]) / 2);
    }
    const isGood = (row: Session) => row.active_ms >= Math.max(10_000, 0.65 * (typical.get(row.game) ?? 90_000));
    const byPlayer = new Map<string, Votes>();
    const fans = new Map<string, Set<string>>();
    const byView = new Map<string, Session>();
    for (const row of sessions) {
        if (!isGood(row)) continue;
        byView.set(row.player + "/" + row.view, row);
        const likes = bucket(byPlayer, row.player, () => new Map<string, number>());
        // One unusually prolific player cannot build thousands of unrelated pairs.
        if (likes.size >= 40 && !likes.has(row.game)) continue;
        likes.set(row.game, (likes.get(row.game) ?? 0) + 1);
        bucket(fans, row.game, () => new Set<string>()).add(row.player);
    }
    const transitions = new Map<string, Map<string, Votes>>();
    for (const row of byView.values()) {
        if (!row.next_view || !row.switched_to || row.game === row.switched_to) continue;
        const destination = byView.get(row.player + "/" + row.next_view);
        if (destination?.game !== row.switched_to) continue;
        const targets = bucket(transitions, row.game, () => new Map<string, Votes>());
        const voters = bucket(targets, row.switched_to, () => new Map<string, number>());
        voters.set(row.player, Math.min(4, (voters.get(row.player) ?? 0) + 1));
    }
    const history = new DiscoveryHistory();
    const catalog = gamesFor(false);
    for (let i = sessions.length - 1; i >= 0; i--) {
        const row = sessions[i];
        if (Object.hasOwn(catalog, row.game)) history.add(row.player, row.game, row.input_at);
    }
    return { byPlayer, fans, transitions, isGood, typical, history, links: new Map<string, Votes>() };
}

// Building this reads up to 100,000 sessions while every other request waits. It only holds patterns across players
// over 90 days, and each player's own history is read fresh for every feed, so ten minutes old is fine.
let cachedModel: {at: number; value: Model} | undefined;
function currentModel(now: number) {
    if (!cachedModel || now - cachedModel.at > 600_000) cachedModel = { at: now, value: collectModel(now) };
    return cachedModel.value;
}

function linksFrom(model: Model, source: string): Votes {
    const cached = model.links.get(source);
    if (cached) return cached;
    const links = new Map<string, number>();
    const fans = model.fans.get(source);
    if (!fans) return links;
    const transitions = model.transitions.get(source);
    for (const player of fans) {
        const games = model.byPlayer.get(player)!;
        for (const [game, times] of games) {
            if (game === source) continue;
            // Distinct players provide the main vote. Repeat enjoyment and a direct switch
            // together can add at most one extra vote per player and ordered pair.
            const repeats = Math.min(4, Math.min(times, games.get(source)!) - 1);
            const switches = transitions?.get(game)?.get(player) ?? 0;
            links.set(game,(links.get(game) ?? 0) + 1 + repeats * 0.08 + switches * 0.17);
        }
    }
    for (const [game, votes] of links) {
        const expected = fans.size * (model.fans.get(game)?.size ?? 0) / Math.max(1, model.byPlayer.size);
        const lift = (votes + 0.5) / (expected + 0.5);
        links.set(game, lift * votes / (votes + 2));
    }
    model.links.set(source,links);
    return links;
}

type Candidate = {item:FeedItem; score:number};
function descending(a: Candidate,b: Candidate) { return b.score - a.score || a.item.name.localeCompare(b.item.name); }
function seededRandom(seed: string) {
    let state = createHash("sha256").update(seed).digest().readUInt32BE();
    return () => { state = (Math.imul(1664525,state) + 1013904223) >>> 0; return state / 0x100000000; };
}

function blend(candidates: Candidate[], weights: Record<Lane,number>, limit: number): FeedItem[] {
    const lanes = new Map<Lane,{cards:Candidate[]; next:number; served:number}>();
    for (const card of candidates) {
        const lane = card.item.lane;
        if (!lanes.has(lane)) lanes.set(lane, {cards:[],next:0,served:0});
        lanes.get(lane)!.cards.push(card);
    }
    for (const lane of lanes.values()) lane.cards.sort(descending);
    const result: FeedItem[] = [];
    while (result.length < limit && lanes.size) {
        let winner: Lane | undefined;
        let best = -Infinity;
        for (const [name,lane] of lanes) {
            const priority = weights[name] / (lane.served + 1);
            if (priority > best) { winner = name; best = priority; }
        }
        const lane = lanes.get(winner!)!;
        result.push(lane.cards[lane.next++].item);
        lane.served++;
        if (lane.next === lane.cards.length) lanes.delete(winner!);
    }
    return result;
}

export function buildFeed(player: string, games: Record<string,string>, tools: Record<string,string>, seed: string, avoid: readonly string[] = []) {
    const now = Date.now();
    const model = currentModel(now);
    const random = seededRandom(player + "/" + seed);
    const sessions = db.prepare(`SELECT game,input_at,active_ms,switched_to FROM taste_sessions WHERE player=? AND input_at IS NOT NULL
        ORDER BY input_at DESC,view DESC`).all(player) as Session[];
    const seen = new Set(sessions.map(s => s.game));
    const good = new Map<string, {last:number; count:number}>();
    const bailed = new Map<string,number>();
    for (const s of sessions) {
        if (model.isGood(s)) {
            const stats = bucket(good, s.game, () => ({last:s.input_at,count:0}));
            stats.count++;
        } else if (s.switched_to && s.active_ms < 0.25 * (model.typical.get(s.game) ?? 90_000) && !bailed.has(s.game)) {
            bailed.set(s.game,s.input_at);
        }
    }
    // A voluntary, successful return clears any earlier quick switch.
    for (const [name,at] of bailed) if ((good.get(name)?.last ?? 0) > at) bailed.delete(name);
    const favoriteCards: Candidate[] = [];
    for (const [name,stats] of good) {
        if (!Object.hasOwn(games,name)) continue;
        const item: FeedItem = {name,url:games[name],kind:"Game",reason:"Played recently",lane:"favorite"};
        const recency = Math.exp(-(now - stats.last) / (5 * day));
        favoriteCards.push({item,score:recency * (1 + Math.min(0.8,Math.log(stats.count)*0.2)) * (bailed.has(name) ? 0.25 : 1)});
    }
    for (const tool of db.prepare("SELECT name,opens,last_at FROM rec_tools WHERE player=? AND opens>=2").all(player) as {name:string;opens:number;last_at:number}[]) {
        if (!Object.hasOwn(tools,tool.name)) continue;
        favoriteCards.push({item:{name:tool.name,url:tools[tool.name],kind:"App",reason:"Frequently opened",lane:"favorite"},
            score:Math.exp(-(now-tool.last_at)/(5*day)) * (0.7+Math.min(1,Math.log(tool.opens)*0.2))});
    }
    const favorites = favoriteCards.sort(descending).slice(0,8).map(c=>c.item);
    const favoriteGames = new Set(favorites.filter(i=>i.kind==="Game").map(i=>i.name));
    const sourcePenalty = new Map<string,number>();
    const similarPenalty = new Map<string,number>();
    const feedback = db.prepare("SELECT action,subject,at FROM rec_feedback WHERE player=?").all(player) as {action:string;subject:string;at:number}[];
    for (const f of feedback) {
        const returns = sessions.filter(s=>s.game===f.subject && s.input_at>f.at && model.isGood(s)).length;
        const strength = Math.pow(0.72,returns);
        if (f.action==="source") sourcePenalty.set(f.subject,1-0.85*strength);
        else {
            similarPenalty.set(f.subject,Math.min(similarPenalty.get(f.subject) ?? 1,1-0.9*strength));
            for (const [game,score] of linksFrom(model,f.subject)) {
                const penalty = 1-0.8*strength*score/(score+0.5);
                similarPenalty.set(game,Math.min(similarPenalty.get(game) ?? 1,penalty));
            }
        }
    }
    const matching = new Map<string,{source:string;score:number}>();
    let sourceStrength = 0;
    let activeSourceWeight = 0;
    const anchors = [...good].filter(([name])=>Object.hasOwn(games,name) && !bailed.has(name)).slice(0,5);
    for (const [index,[source,stats]] of anchors.entries()) {
        const recency = Math.pow(0.43,index) * Math.exp(-(now-stats.last)/(4*day));
        const penalty = sourcePenalty.get(source) ?? 1;
        const weight = recency * penalty;
        if (linksFrom(model,source).size) { sourceStrength += weight; activeSourceWeight += recency; }
        if (weight < 0.02) continue;
        for (const [name,match] of linksFrom(model,source)) {
            const score = weight*match;
            if (score > (matching.get(name)?.score ?? 0)) matching.set(name,{source,score});
        }
    }
    const ignored = new Map<string,number>();
    // The home page sends the same id as seed and visit. Cards seen during this visit don't count yet, so the order
    // holds still while the page loads the grid in slices.
    const impressions = db.prepare(`SELECT name,count(*) AS n,max(at) AS last FROM rec_impressions WHERE player=? AND at>=? AND visit<>? GROUP BY name`)
        .all(player,now-14*day,seed) as {name:string;n:number;last:number}[];
    for (const row of impressions) {
        ignored.set(row.name,1/(1+Math.max(0,row.n-1)*0.65*Math.exp(-(now-row.last)/(3*day))));
    }
    const pops = new Map((db.prepare("SELECT game_name,weekly,monthly,all_time FROM game_popularity").all() as GameStats[]).map(g=>[g.game_name,g]));
    const candidates: Candidate[] = [];
    const unplayed: (Candidate & { prediction: number })[] = [];
    const values = model.history.forPlayer(seen, now);
    for (const [name,url] of Object.entries(games)) {
        if (favoriteGames.has(name)) continue;
        const pop = pops.get(name);
        const match = matching.get(name);
        const item: FeedItem = {name,url,kind:"Game",reason:"Try something different",lane:"wildcard"};
        let score = 1;
        if (seen.has(name)) {
            item.reason = "Played before"; item.lane = "return";
            score = 1 + (good.get(name)?.count ?? 0);
        } else if (match && match.score > 0.035) {
            item.reason = "Because you played " + match.source; item.source = match.source; item.lane = "linked";
            score = match.score;
        } else if (pop && (pop.weekly || pop.monthly || pop.all_time)) {
            item.reason = pop.weekly ? "Popular this week" : pop.monthly ? "Popular this month" : "Popular on WebGFA";
            item.lane = "popular";
            score = Math.log1p(4*pop.weekly + pop.monthly + 0.1*pop.all_time);
        }
        const penalty = (similarPenalty.get(name) ?? 1) * (ignored.get(name) ?? 1) * (bailed.has(name) ? 0.1 : 1);
        const jitter = 0.75 + 0.5 * random();
        const candidate = { item, score: score * penalty * jitter };
        candidates.push(candidate);
        if (!seen.has(name)) {
            const prediction = predict(trained.weights, values(name)) + Math.log(penalty * jitter);
            unplayed.push({ ...candidate, prediction });
        }
    }
    const weights: Record<Lane,number> = {favorite:0,linked:5,popular:2,wildcard:1,return:1.4};
    const searchUse = {favorite:0,discovery:0};
    const choices = db.prepare("SELECT lane,search_group,weight,at FROM rec_choices WHERE player=?").all(player) as {lane:Lane;search_group:string;weight:number;at:number}[];
    const laneUse: Record<Lane,number> = {favorite:0,linked:0,popular:0,wildcard:0,return:0};
    for (const choice of choices) {
        const weight = choice.weight * Math.pow(0.5,(now-choice.at)/(21*day));
        laneUse[choice.lane] += weight;
        if (choice.search_group==="favorite" || choice.search_group==="discovery") searchUse[choice.search_group]+=weight;
    }
    const totalUse = Object.values(laneUse).reduce((a,b)=>a+b,0);
    for (const lane of ["linked","popular","wildcard","return"] as const) weights[lane] += 10*laneUse[lane]/(8+totalUse);
    if (activeSourceWeight) weights.linked *= sourceStrength / activeSourceWeight;
    const recentDiscoveries = new Set(avoid);
    const fresh = unplayed.filter(c => !recentDiscoveries.has(c.item.name));
    const previous = unplayed.filter(c => recentDiscoveries.has(c.item.name));
    // Search still mixes suggestions by lane, independently of the Discoveries ranking.
    const suggestions = blend(fresh, weights, 5);
    if (suggestions.length < 5) suggestions.push(...blend(previous, weights, 5 - suggestions.length));
    // Refresh only repeats a previous pick when there aren't eight other unplayed games.
    const ranked = (items: typeof unplayed) => items.sort((a, b) => b.prediction - a.prediction);
    const discoveries = ranked(fresh).slice(0, 8).map(c => c.item);
    if (discoveries.length < 8) discoveries.push(...ranked(previous).slice(0, 8 - discoveries.length).map(c => c.item));
    const discoveryNames = new Set(discoveries.map(i=>i.name));
    const grid = blend(candidates.filter(c=>!discoveryNames.has(c.item.name)),weights,candidates.length);
    const favoriteSlots = Math.min(favorites.length,Math.max(5-suggestions.length,
        Math.round(5*(searchUse.favorite+1.5)/(searchUse.favorite+searchUse.discovery+3))));
    const search: FeedItem[] = [
        ...favorites.slice(0,favoriteSlots).map(i=>({...i,group:"favorite" as const})),
        ...suggestions.slice(0,5-favoriteSlots).map(i=>({...i,group:"discovery" as const})),
    ];
    return {favorites,discoveries,grid,search,played:[...seen]};
}

// Read-only summary of how the recommender currently sees one player, for the admin panel.
// It applies the same rules as buildFeed so the numbers match what the player is served.
export function describeTaste(player: string, games: Record<string,string>) {
    const now = Date.now();
    const model = currentModel(now);
    const sessions = db.prepare(`SELECT game,input_at,active_ms,switched_to FROM taste_sessions WHERE player=? AND input_at IS NOT NULL
        ORDER BY input_at DESC,view DESC`).all(player) as Session[];
    const good = new Map<string,{last:number; count:number; ms:number}>();
    const bailed = new Map<string,number>();
    for (const s of sessions) {
        if (model.isGood(s)) {
            const stats = bucket(good, s.game, () => ({last:s.input_at,count:0,ms:0}));
            stats.count++;
            stats.ms += s.active_ms;
        } else if (s.switched_to && s.active_ms < 0.25 * (model.typical.get(s.game) ?? 90_000) && !bailed.has(s.game)) {
            bailed.set(s.game,s.input_at);
        }
    }
    for (const [name,at] of bailed) if ((good.get(name)?.last ?? 0) > at) bailed.delete(name);
    const enjoyed = [...good].map(([name,stats]) => ({
        name, sessions: stats.count, activeMs: stats.ms, lastAt: stats.last,
        typicalMs: model.typical.get(name) ?? null,
        weight: Math.exp(-(now - stats.last) / (5 * day)) * (1 + Math.min(0.8,Math.log(stats.count)*0.2)) * (bailed.has(name) ? 0.25 : 1),
    })).sort((a,b) => b.weight - a.weight);
    const feedback = (db.prepare("SELECT action,subject,at FROM rec_feedback WHERE player=? ORDER BY at DESC").all(player) as {action:string;subject:string;at:number}[])
        .map(f => {
            const returns = sessions.filter(s=>s.game===f.subject && s.input_at>f.at && model.isGood(s)).length;
            return {...f, returns, strength: Math.pow(0.72,returns)};
        });
    const sourcePenalty = new Map(feedback.filter(f=>f.action==="source").map(f=>[f.subject,1-0.85*f.strength]));
    const anchors = [...good].filter(([name])=>Object.hasOwn(games,name) && !bailed.has(name)).slice(0,5)
        .map(([name,stats],index) => ({name, weight: Math.pow(0.43,index) * Math.exp(-(now-stats.last)/(4*day)) * (sourcePenalty.get(name) ?? 1),
            hasLinks: linksFrom(model,name).size > 0}));
    const related = new Map<string,{source:string;score:number}>();
    for (const anchor of anchors) {
        if (anchor.weight < 0.02) continue;
        for (const [name,match] of linksFrom(model,anchor.name)) {
            if (good.has(name) || !Object.hasOwn(games,name)) continue;
            const score = anchor.weight*match;
            if (score > (related.get(name)?.score ?? 0)) related.set(name,{source:anchor.name,score});
        }
    }
    const laneUse: Record<string,number> = {linked:0,popular:0,wildcard:0,return:0,favorite:0};
    const searchUse = {favorite:0,discovery:0};
    for (const c of db.prepare("SELECT lane,search_group,weight,at FROM rec_choices WHERE player=?").all(player) as {lane:string;search_group:string;weight:number;at:number}[]) {
        const weight = c.weight * Math.pow(0.5,(now-c.at)/(21*day));
        laneUse[c.lane] = (laneUse[c.lane] ?? 0) + weight;
        if (c.search_group==="favorite" || c.search_group==="discovery") searchUse[c.search_group] += weight;
    }
    return {
        enjoyed: enjoyed.slice(0,15),
        bailed: [...bailed].map(([name,at])=>({name,at})).sort((a,b)=>b.at-a.at).slice(0,15),
        feedback,
        anchors,
        related: [...related].map(([name,v])=>({name,...v})).filter(r=>r.score>0.035).sort((a,b)=>b.score-a.score).slice(0,10),
        lanes: Object.entries(laneUse).map(([lane,weight])=>({lane,weight})),
        searchUse,
        playedSessions: sessions.length,
    };
}
