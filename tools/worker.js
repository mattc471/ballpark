// Ballpark score counter: a Cloudflare Worker with a D1 database bound as DB.
// Keeps one count per (day, 100-point bin). No personal data is stored.
//   POST /score  {"day":"YYYY-MM-DD","score":8400}  -> counts one finished game
//   GET  /dist?day=YYYY-MM-DD                        -> {"day","total","bins":[100 counts]}
//   POST /e      {"day":"YYYY-MM-DD","name":"game-started"} -> counts one game event
//   GET  /stats?day=YYYY-MM-DD                       -> {"day","events":{name:count}}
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
    env.DB.prepare("CREATE TABLE IF NOT EXISTS events (day TEXT NOT NULL, name TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, name))")
  ]);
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
      await setup(env);
      const bin = Math.min(BINS - 1, Math.floor(score / 100));
      await env.DB.prepare("INSERT INTO bins (day, bin, n) VALUES (?1, ?2, 1) ON CONFLICT (day, bin) DO UPDATE SET n = n + 1").bind(day, bin).run();
      return json(req, {ok: true});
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
      const events = {};
      for (const row of results) events[row.name] = row.n;
      return json(req, {day, events, scoresRecorded: (fin && fin.t) || 0});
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
