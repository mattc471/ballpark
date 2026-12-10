// Ballpark score counter: a Cloudflare Worker with a D1 database bound as DB.
// Keeps one count per (day, 100-point bin). No personal data is stored.
//   POST /score  {"day":"YYYY-MM-DD","score":8400}  -> counts one finished game
//   GET  /dist?day=YYYY-MM-DD                        -> {"day","total","bins":[100 counts]}
//   POST /e      {"day":"YYYY-MM-DD","name":"game-started"} -> counts one game event
//   GET  /stats?day=YYYY-MM-DD                       -> {"day","events":{name:count}, games, average}
//   POST /game   {gid,day,past,total,verdict,guesses[10],scores[10]} -> saves one finished game (once per gid)
//        optional: since (first day this device played), n (games played on this device)
//   GET  /qstats?day=YYYY-MM-DD[&country=CA]         -> per-question average points and median guess (optionally one country)
// The table is created automatically on first use.
const ORIGINS = ["https://ballpark.fusedviews.com", "http://ballpark.fusedviews.com"];
const BINS = 100; // 0-99, 100-199, ... 9900-10000
// Only these event names are counted; anything else is rejected.
const EVENTS = ["game-started", "game-finished", "shared", "audit-opened",
  "verdict-certified-ball-knower", "verdict-you-know-ball", "verdict-you-know-some-ball",
  "verdict-casual-ball-watcher", "verdict-you-ve-heard-of-ball", "verdict-you-do-not-know-ball"];

const etDay = offsetDays => {
  const d = new Date(Date.now() - 4 * 3600 * 1000 + offsetDays * 86400 * 1000);
  return d.toLocaleDateString("en-CA", {timeZone: "America/New_York"});
};

function cors(req) {
  const o = req.headers.get("Origin");
  return {
    "Access-Control-Allow-Origin": ORIGINS.includes(o) ? o : ORIGINS[0],
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin"
  };
}
const json = (req, body, status = 200, extra = {}) =>
  new Response(JSON.stringify(body), {status, headers: {"Content-Type": "application/json", ...cors(req), ...extra}});

let ready = false;
async function setup(env) {
  if (ready) return;
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS bins (day TEXT NOT NULL, bin INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, bin))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS events (day TEXT NOT NULL, name TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, name))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS games (gid TEXT PRIMARY KEY, day TEXT NOT NULL, past INTEGER NOT NULL, total INTEGER NOT NULL, verdict TEXT, guesses TEXT NOT NULL, scores TEXT NOT NULL, created TEXT NOT NULL)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS games_day ON games (day)")
  ]);
  // Columns added later; ALTER fails harmlessly once they exist.
  for (const col of ["since TEXT", "n INTEGER", "country TEXT"]) {
    try { await env.DB.prepare("ALTER TABLE games ADD COLUMN " + col).run(); } catch (e) {}
  }
  ready = true;
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, {status: 204, headers: cors(req)});

    if (req.method === "POST" && url.pathname === "/score") {
      let body;
      try { body = await req.json(); } catch (e) { return json(req, {error: "bad json"}, 400); }
      const day = String(body.day || ""), score = Number(body.score);
      if (![etDay(0), etDay(-1)].includes(day)) return json(req, {error: "bad day"}, 400);
      if (!Number.isInteger(score) || score < 0 || score > 10000) return json(req, {error: "bad score"}, 400);
      return json(req, {ok: true, note: "superseded by /game"});
    }

    if (req.method === "POST" && url.pathname === "/game") {
      let b;
      try { b = await req.json(); } catch (e) { return json(req, {error: "bad json"}, 400); }
      const gid = String(b.gid || ""), day = String(b.day || ""), past = b.past ? 1 : 0, total = Number(b.total);
      const verdict = String(b.verdict || "").slice(0, 60);
      const nums = (a, lo, hi) => Array.isArray(a) && a.length >= 1 && a.length <= 10 && a.every(x => typeof x === "number" && isFinite(x) && x >= lo && x <= hi);
      if (!/^[A-Za-z0-9-]{8,40}$/.test(gid)) return json(req, {error: "bad gid"}, 400);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day < "2026-12-07" || day > etDay(0)) return json(req, {error: "bad day"}, 400);
      if (!Number.isInteger(total) || total < 0 || total > 10000) return json(req, {error: "bad total"}, 400);
      if (!nums(b.guesses, 0, 1e9) || !nums(b.scores, 0, 1000)) return json(req, {error: "bad answers"}, 400);
      const since = /^\d{4}-\d{2}-\d{2}$/.test(String(b.since || "")) ? String(b.since) : null;
      const n = Number.isInteger(b.n) && b.n >= 1 && b.n <= 10000 ? b.n : null;
      // Country only (two letters from Cloudflare), never anything more precise.
      const country = /^[A-Z]{2}$/.test(String((req.cf && req.cf.country) || "")) ? req.cf.country : null;
      await setup(env);
      const ins = await env.DB.prepare("INSERT OR IGNORE INTO games (gid, day, past, total, verdict, guesses, scores, created, since, n, country) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)")
        .bind(gid, day, past, total, verdict, JSON.stringify(b.guesses), JSON.stringify(b.scores), new Date().toISOString(), since, n, country).run();
      const isNew = ins.meta && ins.meta.changes === 1;
      // Same-day games feed that day's curve; late (past-day) games never change it.
      if (isNew && !past) {
        const bin = Math.min(BINS - 1, Math.floor(total / 100));
        await env.DB.prepare("INSERT INTO bins (day, bin, n) VALUES (?1, ?2, 1) ON CONFLICT (day, bin) DO UPDATE SET n = n + 1").bind(day, bin).run();
      }
      return json(req, {ok: true, saved: isNew});
    }

    if (req.method === "GET" && url.pathname === "/qstats") {
      const day = url.searchParams.get("day") || etDay(0);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return json(req, {error: "bad day"}, 400);
      await setup(env);
      // Optional ?country=CA (two letters) limits the stats to players from that country.
      const cc = (url.searchParams.get("country") || "").toUpperCase();
      if (cc && !/^[A-Z]{2}$/.test(cc)) return json(req, {error: "bad country"}, 400);
      const {results} = cc
        ? await env.DB.prepare("SELECT guesses, scores FROM games WHERE day = ?1 AND past = 0 AND country = ?2").bind(day, cc).all()
        : await env.DB.prepare("SELECT guesses, scores FROM games WHERE day = ?1 AND past = 0").bind(day).all();
      const per = [];
      for (const row of results) {
        const g = JSON.parse(row.guesses), sc = JSON.parse(row.scores);
        sc.forEach((v, i) => { (per[i] = per[i] || {pts: [], guesses: []}); per[i].pts.push(v); per[i].guesses.push(g[i]); });
      }
      const med = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
      return json(req, {day, country: cc || "all", games: results.length, questions: per.map((q, i) => ({q: i + 1, avgPoints: Math.round(q.pts.reduce((a, b) => a + b, 0) / q.pts.length), medianGuess: med(q.guesses), nailed: q.pts.filter(v => v >= 980).length}))});
    }

    if (req.method === "POST" && url.pathname === "/e") {
      let body;
      try { body = await req.json(); } catch (e) { return json(req, {error: "bad json"}, 400); }
      const day = String(body.day || ""), name = String(body.name || "");
      if (![etDay(0), etDay(-1)].includes(day)) return json(req, {error: "bad day"}, 400);
      if (!EVENTS.includes(name)) return json(req, {error: "bad name"}, 400);
      await setup(env);
      await env.DB.prepare("INSERT INTO events (day, name, n) VALUES (?1, ?2, 1) ON CONFLICT (day, name) DO UPDATE SET n = n + 1").bind(day, name).run();
      return json(req, {ok: true});
    }

    if (req.method === "GET" && url.pathname === "/stats") {
      const day = url.searchParams.get("day") || etDay(0);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return json(req, {error: "bad day"}, 400);
      await setup(env);
      const {results} = await env.DB.prepare("SELECT name, n FROM events WHERE day = ?1").bind(day).all();
      const fin = await env.DB.prepare("SELECT SUM(n) AS t FROM bins WHERE day = ?1").bind(day).first();
      const gm = await env.DB.prepare("SELECT COUNT(*) AS c, AVG(total) AS a, SUM(past) AS p FROM games WHERE day = ?1").bind(day).first();
      // Players of that day's game, split by when their device first played (games with no "since" are from before this was tracked).
      const rp = await env.DB.prepare("SELECT SUM(CASE WHEN since IS NULL THEN 0 WHEN since < ?1 THEN 1 ELSE 0 END) AS ret, SUM(CASE WHEN since >= ?1 THEN 1 ELSE 0 END) AS fresh, SUM(CASE WHEN since IS NULL THEN 1 ELSE 0 END) AS unk FROM games WHERE day = ?1 AND past = 0").bind(day).first();
      const events = {};
      for (const row of results) events[row.name] = row.n;
      return json(req, {day, events, scoresRecorded: (fin && fin.t) || 0, games: (gm && gm.c) || 0, pastDayGames: (gm && gm.p) || 0, returningPlayers: (rp && rp.ret) || 0, firstTimePlayers: (rp && rp.fresh) || 0, notTracked: (rp && rp.unk) || 0, average: gm && gm.a ? Math.round(gm.a) : null});
    }

    if (req.method === "GET" && url.pathname === "/dist") {
      const day = url.searchParams.get("day") || etDay(0);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return json(req, {error: "bad day"}, 400);
      // Serve from Cloudflare's edge cache for 30 seconds to keep database reads low.
      const cache = caches.default, key = new Request(url.origin + "/dist?day=" + day);
      const hit = await cache.match(key);
      if (hit) { const r = new Response(hit.body, hit); for (const [k, v] of Object.entries(cors(req))) r.headers.set(k, v); return r; }
      await setup(env);
      const {results} = await env.DB.prepare("SELECT bin, n FROM bins WHERE day = ?1").bind(day).all();
      const bins = new Array(BINS).fill(0);
      let total = 0;
      for (const row of results) { bins[row.bin] = row.n; total += row.n; }
      const res = json(req, {day, total, bins}, 200, {"Cache-Control": "public, max-age=30"});
      ctx.waitUntil(cache.put(key, res.clone()));
      return res;
    }

    return json(req, {error: "not found"}, 404);
  }
};
