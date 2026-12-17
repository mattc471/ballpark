// Ballpark score counter: a Cloudflare Worker with a D1 database bound as DB.
// Keeps one count per (day, 100-point bin). No personal data is stored.
//   POST /score  {"day":"YYYY-MM-DD","score":8400}  -> counts one finished game
//   GET  /dist?day=YYYY-MM-DD                        -> {"day","total","bins":[100 counts]}
//   POST /e      {"day":"YYYY-MM-DD","name":"game-started"} -> counts one game event
//   GET  /stats?day=YYYY-MM-DD                       -> {"day","events":{name:count}, games, average}
//   POST /game   {gid,day,past,total,verdict,guesses[10],scores[10]} -> saves one finished game (once per gid)
//        optional: since (first day this device played), n (games played on this device)
//   GET  /qstats?day=YYYY-MM-DD[&country=CA]         -> per-question average points and median guess (optionally one country)
// Private page for the owner (needs the secret STATS_KEY; answers 404 without the right key):
//   GET  /usage?k=KEY                                -> live usage and scores page (HTML, phone-friendly)
//   GET  /usage.json?k=KEY                           -> the same numbers as JSON
//   GET  /usage/health                               -> setup check (GoatCounter key ok? days in New York time?), no numbers
//   Traffic comes from the GoatCounter API (secret GOATCOUNTER_TOKEN, a read-only key); scores from this database.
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

// Per-question average points, median guess and near-perfect count for one day's same-day games.
async function questionStats(env, day, cc) {
  const {results} = cc
    ? await env.DB.prepare("SELECT guesses, scores FROM games WHERE day = ?1 AND past = 0 AND country = ?2").bind(day, cc).all()
    : await env.DB.prepare("SELECT guesses, scores FROM games WHERE day = ?1 AND past = 0").bind(day).all();
  const per = [];
  for (const row of results) {
    const g = JSON.parse(row.guesses), sc = JSON.parse(row.scores);
    sc.forEach((v, i) => { (per[i] = per[i] || {pts: [], guesses: []}); per[i].pts.push(v); per[i].guesses.push(g[i]); });
  }
  const med = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
  return {day, country: cc || "all", games: results.length, questions: per.map((q, i) => ({q: i + 1, avgPoints: Math.round(q.pts.reduce((a, b) => a + b, 0) / q.pts.length), medianGuess: med(q.guesses), nailed: q.pts.filter(v => v >= 980).length}))};
}

// ---------- Private usage page ----------
const GC_API = "https://mattc471.goatcounter.com/api/v0/stats/hits";
const SITE = "https://ballpark.fusedviews.com/";
const TZ = "America/New_York";
const WD = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MO = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const memo = {}; // short-lived cache inside one worker instance

function etNow() {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23"})
    .formatToParts(new Date()).map(x => [x.type, x.value]));
  return {day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) % 24, minute: Number(p.minute)};
}
const addDays = (day, n) => { const t = new Date(day + "T12:00:00Z"); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const dayLabel = day => { const t = new Date(day + "T12:00:00Z"); return WD[t.getUTCDay()] + " " + MO[t.getUTCMonth()] + " " + t.getUTCDate(); };
const dayShort = day => { const t = new Date(day + "T12:00:00Z"); return WD[t.getUTCDay()] + " " + t.getUTCDate(); };
// The moment of midnight in New York on a given day (EST is UTC-5, EDT is UTC-4).
function etMidnight(day) {
  for (const off of [5, 4]) {
    const t = new Date(day + "T0" + off + ":00:00Z");
    const h = Number(new Intl.DateTimeFormat("en-US", {timeZone: TZ, hour: "2-digit", hourCycle: "h23"}).format(t)) % 24;
    if (h === 0) return t;
  }
  return new Date(day + "T05:00:00Z");
}

async function keyOk(url, env) {
  if (!env.STATS_KEY) return false;
  const a = new TextEncoder().encode(url.searchParams.get("k") || ""), b = new TextEncoder().encode(env.STATS_KEY);
  return a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b);
}

// Hourly visitors per day for the game page and the three game events, from GoatCounter.
async function traffic(env, startDay) {
  if (!env.GOATCOUNTER_TOKEN) return {days: {}, error: "the GoatCounter key isn't set up yet"};
  const now = Date.now();
  if (memo.gc && memo.gc.start === startDay && now - memo.gc.at < 60000) return memo.gc.v;
  const start = etMidnight(startDay).toISOString().slice(0, 19) + "Z";
  let r;
  try {
    r = await fetch(GC_API + "?start=" + start + "&limit=100", {headers: {"Authorization": "Bearer " + env.GOATCOUNTER_TOKEN, "Content-Type": "application/json"}});
  } catch (e) { return {days: {}, error: "couldn't reach GoatCounter"}; }
  if (!r.ok) {
    let msg = "";
    try { msg = (await r.text()).replace(/\s+/g, " ").slice(0, 160); } catch (e) {}
    return {days: {}, error: "GoatCounter answered " + r.status + (msg ? " (" + msg + ")" : "")};
  }
  const data = await r.json();
  const names = {"/": "opened", "game-started": "started", "game-finished": "finished", "shared": "shared"};
  const days = {};
  for (const h of data.hits || []) {
    const k = names[h.path];
    if (!k) continue;
    for (const s of h.stats || []) (days[s.day] = days[s.day] || {})[k] = s.hourly || [];
  }
  const v = {days, error: null};
  memo.gc = {at: now, start: startDay, v};
  return v;
}

// The questions of one day, read from the live site (cached 10 minutes).
async function siteSet(day) {
  const now = Date.now();
  if (!memo.site || now - memo.site.at > 600000) {
    const sets = {};
    try {
      const r = await fetch(SITE);
      const html = r.ok ? await r.text() : "";
      const block = /"(\d{4}-\d{2}-\d{2})": \[([\s\S]*?)\n  \]/g;
      const item = /\{sport:"((?:[^"\\]|\\.)*)",q:"((?:[^"\\]|\\.)*)",a:([-\d.]+),unit:"((?:[^"\\]|\\.)*)"/g;
      let m, x;
      while ((m = block.exec(html))) {
        const qs = [];
        item.lastIndex = 0;
        while ((x = item.exec(m[2]))) qs.push({sport: JSON.parse('"' + x[1] + '"'), q: JSON.parse('"' + x[2] + '"'), a: Number(x[3]), unit: JSON.parse('"' + x[4] + '"')});
        sets[m[1]] = qs;
      }
    } catch (e) {}
    memo.site = {at: now, sets};
  }
  return memo.site.sets[day] || [];
}

async function usageData(env) {
  const t = etNow(), H = t.hour, gameDay = etDay(0);
  await setup(env);
  const [gc, games, qs, set] = await Promise.all([
    traffic(env, addDays(t.day, -7)),
    env.DB.prepare("SELECT day, COUNT(*) AS c, AVG(total) AS a FROM games WHERE day >= ?1 AND past = 0 GROUP BY day").bind(addDays(gameDay, -7)).all(),
    questionStats(env, gameDay, ""),
    siteSet(gameDay)
  ]);
  const byDay = {};
  for (const r of games.results) byDay[r.day] = {games: r.c, average: Math.round(r.a)};
  const sum = (a, n) => (a || []).slice(0, n).reduce((x, y) => x + (y || 0), 0);
  const days = [];
  for (let i = 7; i >= 0; i--) {
    const d = addDays(t.day, -i), g = gc.days[d] || {};
    const o = sum(g.opened, H), f = sum(g.finished, H), s = sum(g.shared, H);
    days.push({day: d, label: dayLabel(d), opened: o, finished: f, shared: s, shareRate: f ? Math.round(100 * s / f) : null,
      fullDayOpened: i ? sum(g.opened, 24) : null, hourlyOpened: (g.opened || []).slice(0, i ? 24 : H)});
  }
  const tg = gc.days[t.day] || {};
  const today = {opened: sum(tg.opened, 24), started: sum(tg.started, 24), finished: sum(tg.finished, 24), shared: sum(tg.shared, 24),
    thisHourOpened: (tg.opened || [])[H] || 0};
  const questions = qs.questions.map((q, i) => ({...q, text: (set[i] || {}).q || "", answer: (set[i] || {}).a, unit: (set[i] || {}).unit || "", sport: (set[i] || {}).sport || ""}));
  return {asOf: new Date().toLocaleTimeString("en-US", {timeZone: TZ, hour: "numeric", minute: "2-digit"}) + " ET",
    calendarDay: t.day, hour: H, gameDay, today, games: (byDay[gameDay] || {}).games || 0, average: (byDay[gameDay] || {}).average || null,
    days, scoresByDay: byDay, questions, trafficError: gc.error};
}

const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"}[c]));
const fmt = n => n == null ? "–" : Number(n).toLocaleString("en-US");
const hourName = h => h === 0 ? "12am" : h < 12 ? h + "am" : h === 12 ? "12pm" : (h - 12) + "pm";
const short = (s, n) => { s = String(s || ""); if (s.length <= n) return s; const cut = s.slice(0, n); return cut.slice(0, cut.lastIndexOf(" ")) + "…"; };

function chartSvg(days) {
  const W = 360, Hh = 180, L = 34, R = 8, T = 10, B = 22;
  const all = days.flatMap(d => d.hourlyOpened);
  const top = Math.max(10, ...all);
  const step = [10, 20, 25, 50, 100, 200, 250, 500, 1000].find(s => top / s <= 5) || 1000;
  const max = Math.ceil(top / step) * step;
  const x = h => L + (W - L - R) * h / 23, y = v => T + (Hh - T - B) * (1 - v / max);
  const line = vals => vals.map((v, h) => (h ? "L" : "M") + x(h).toFixed(1) + " " + y(v || 0).toFixed(1)).join("");
  let g = "";
  for (let v = 0; v <= max; v += step) g += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="grid"/><text x="${L - 4}" y="${y(v) + 3}" class="ax" text-anchor="end">${fmt(v)}</text>`;
  for (const h of [0, 6, 12, 18, 23]) g += `<text x="${x(h)}" y="${Hh - 6}" class="ax" text-anchor="${h === 23 ? "end" : h === 0 ? "start" : "middle"}">${hourName(h)}</text>`;
  const last = days.length - 1;
  days.forEach((d, i) => {
    if (i === last || !d.hourlyOpened.length) return;
    g += `<path d="${line(d.hourlyOpened)}" class="${i === 0 ? "lastweek" : "other"}"/>`;
  });
  if (days[last].hourlyOpened.length) g += `<path d="${line(days[last].hourlyOpened)}" class="today"/>`;
  return `<svg viewBox="0 0 ${W} ${Hh}" role="img" aria-label="Opens by hour, today against the last 7 days">${g}</svg>`;
}

function usagePage(u) {
  const t = u.days[u.days.length - 1], y = u.days[u.days.length - 2];
  const chg = (a, b) => { if (!b) return ""; const p = Math.round(100 * (a - b) / b); return `<span class="chg ${p >= 0 ? "up" : "down"}">${p >= 0 ? "+" : ""}${p}% vs yesterday</span>`; };
  const qs = u.questions.filter(q => q.avgPoints != null);
  const lo = qs.length ? Math.min(...qs.map(q => q.avgPoints)) : null, hi = qs.length ? Math.max(...qs.map(q => q.avgPoints)) : null;
  const rows = u.days.map((d, i) => `<tr class="${i === u.days.length - 1 ? "now" : ""}"><td>${esc(dayShort(d.day))}</td><td>${fmt(d.opened)}</td><td>${fmt(d.finished)}</td><td>${fmt(d.shared)}</td><td>${d.shareRate == null ? "–" : d.shareRate + "%"}</td><td class="muted">${fmt(d.fullDayOpened == null ? u.today.opened : d.fullDayOpened)}</td></tr>`).join("");
  const qlist = u.questions.map(q => `<li><b class="${q.avgPoints === lo ? "lo" : q.avgPoints === hi ? "hi" : ""}">${fmt(q.avgPoints)}</b> ${esc(short(q.text, 70)) || "Question " + q.q}<div class="muted small">Answer ${esc(fmt(q.answer))} ${esc(q.unit)} · typical guess ${esc(fmt(q.medianGuess))}${q.avgPoints === lo ? " · hardest" : q.avgPoints === hi ? " · easiest" : ""}</div></li>`).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta http-equiv="refresh" content="120"><meta name="robots" content="noindex,nofollow"><title>Ballpark today</title>
<style>
:root{--bg:#fff;--ink:#14161a;--muted:#6b7280;--line:#e6e8eb;--soft:#f3f5f7;--accent:#1d5fd1;--other:#9aa3ae;--up:#1a7f37;--down:#c0262d}
@media (prefers-color-scheme:dark){:root{--bg:#0e1013;--ink:#eef0f3;--muted:#99a1ab;--line:#262a30;--soft:#171a1f;--accent:#5b9dff;--other:#5d6570;--up:#3fb950;--down:#f0626a}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
main{max-width:720px;margin:0 auto;padding:max(16px,env(safe-area-inset-top)) max(16px,env(safe-area-inset-right)) 32px max(16px,env(safe-area-inset-left))}
h1{font-size:24px;margin:0;letter-spacing:-.01em}.asof{color:var(--muted);font-size:13px;margin:2px 0 16px}
h2{font-size:15px;margin:24px 0 8px}.muted{color:var(--muted)}.small{font-size:12.5px}
.kpis{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}@media(min-width:620px){.kpis{grid-template-columns:repeat(4,minmax(0,1fr))}}
.kpi{background:var(--soft);border-radius:12px;padding:10px 12px}.kpi b{display:block;font-size:26px;line-height:1.15;font-variant-numeric:tabular-nums}
.kpi span{display:block;color:var(--muted);font-size:12.5px}.chg{font-size:12.5px}.up{color:var(--up)}.down{color:var(--down)}
.wrap{overflow-x:auto}table{width:100%;border-collapse:collapse;font-size:14px;font-variant-numeric:tabular-nums}
th,td{padding:7px 5px;text-align:right;border-bottom:1px solid var(--line);white-space:nowrap}@media(max-width:420px){table{font-size:13px}th,td{padding:7px 3px}}th:first-child,td:first-child{text-align:left}
th{font-weight:600;color:var(--muted);font-size:12.5px}tr.now td{font-weight:700;color:var(--accent)}
svg{width:100%;height:auto;display:block}.grid{stroke:var(--line);stroke-width:1}.ax{fill:var(--muted);font-size:10px}
.other{fill:none;stroke:var(--other);stroke-width:1;opacity:.6}.lastweek{fill:none;stroke:var(--other);stroke-width:1.5;stroke-dasharray:4 3}
.today{fill:none;stroke:var(--accent);stroke-width:2.6;stroke-linejoin:round;stroke-linecap:round}
.key{display:flex;gap:14px;flex-wrap:wrap;font-size:12.5px;color:var(--muted);margin-top:4px}.key i{display:inline-block;width:16px;height:0;border-top:2.6px solid var(--accent);vertical-align:middle;margin-right:5px}
.key i.o{border-top:1.5px solid var(--other)}.key i.l{border-top:1.5px dashed var(--other)}
ol{padding-left:22px;margin:0}li{margin:0 0 10px}li b{font-variant-numeric:tabular-nums;margin-right:4px}b.lo{color:var(--down)}b.hi{color:var(--up)}
.err{background:var(--soft);border-left:3px solid var(--down);padding:8px 10px;border-radius:6px;font-size:13.5px;margin-bottom:12px}
footer{margin-top:28px;font-size:12px;color:var(--muted)}
</style></head><body><main>
<h1>Ballpark today</h1><div class="asof">As of ${esc(u.asOf)} · updates every 2 minutes</div>
${u.trafficError ? `<div class="err">Traffic numbers are missing: ${esc(u.trafficError)}. Scores below are still live.</div>` : ""}
<div class="kpis">
<div class="kpi"><span>Opened</span><b>${fmt(u.today.opened)}</b>${chg(t.opened, y.opened)}</div>
<div class="kpi"><span>Finished</span><b>${fmt(u.today.finished)}</b>${chg(t.finished, y.finished)}</div>
<div class="kpi"><span>Shared</span><b>${fmt(u.today.shared)}</b><span>${u.today.finished ? Math.round(100 * u.today.shared / u.today.finished) + "% of finished" : ""}</span></div>
<div class="kpi"><span>Average score</span><b>${fmt(u.average)}</b><span>${fmt(u.games)} games</span></div>
</div>
<h2>Same time of day (12am to ${hourName(u.hour)}), last 8 days</h2><div class="muted small" style="margin:-4px 0 6px">Day total = opens for the whole day (today: so far).</div>
<div class="wrap"><table><thead><tr><th>Day</th><th>Opened</th><th>Finished</th><th>Shared</th><th>Share</th><th>Day total</th></tr></thead><tbody>${rows}</tbody></table></div>
<h2>Opens by hour</h2>
${chartSvg(u.days)}
<div class="key"><span><i></i>Today</span><span><i class="l"></i>Same day last week</span><span><i class="o"></i>Other days</span></div>
<h2>Today's questions <span class="muted small">(${fmt(u.games)} games, average points out of 1,000)</span></h2>
<ol>${qlist || "<li class=muted>No games yet today.</li>"}</ol>
<footer>Opened, finished and shared come from GoatCounter (visitors); scores come from the Ballpark score server. Before 4am the questions are still the previous day's set. This page is private: don't share the link.</footer>
</main></body></html>`;
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, {status: 204, headers: cors(req)});

    // Setup check with no numbers in it: is the GoatCounter key working, and do its days line up with New York time?
    if (req.method === "GET" && url.pathname === "/usage/health") {
      if (!env.STATS_KEY) return new Response("Not found", {status: 404});
      const t = etNow(), gc = await traffic(env, addDays(t.day, -1));
      if (url.searchParams.get("probe")) {
        const base = "https://mattc471.goatcounter.com/api/v0/", st = etMidnight(addDays(t.day, -1)).toISOString().slice(0, 19) + "Z", out = {};
        for (const p of ["stats/hits?start=" + st + "&limit=100", "stats/hits", "stats/hits?limit=5", "stats/total?start=" + st, "me"]) {
          try {
            const r = await fetch(base + p, {headers: {"Authorization": "Bearer " + (env.GOATCOUNTER_TOKEN || ""), "Content-Type": "application/json"}});
            const txt = await r.text();
            let shape = "";
            try { const j = JSON.parse(txt); shape = r.ok ? "keys " + Object.keys(j).join(",") + (Array.isArray(j.hits) ? " hits " + j.hits.length : "") : txt.slice(0, 120); } catch (e) { shape = txt.slice(0, 80); }
            out[p.split("?")[0] + (p.includes("?") ? "?" + p.split("?")[1].split("&").map(x => x.split("=")[0]).join("&") : "")] = r.status + " " + shape;
          } catch (e) { out[p] = "fetch error"; }
        }
        return new Response(JSON.stringify(out), {headers: {"Content-Type": "application/json", "Cache-Control": "no-store"}});
      }
      const days = Object.keys(gc.days).sort();
      return new Response(JSON.stringify({goatcounter: gc.error || "ok", etDay: t.day, etHour: t.hour, daysReported: days,
        todayHoursReported: ((gc.days[t.day] || {}).opened || []).length, daysAheadOfNewYork: days.filter(d => d > t.day).length > 0}),
        {headers: {"Content-Type": "application/json", "Cache-Control": "no-store"}});
    }

    if (req.method === "GET" && (url.pathname === "/usage" || url.pathname === "/usage.json")) {
      if (!(await keyOk(url, env))) return new Response("Not found", {status: 404});
      const u = await usageData(env);
      const head = {"Cache-Control": "no-store", "X-Robots-Tag": "noindex", "Referrer-Policy": "no-referrer"};
      if (url.pathname === "/usage.json") return new Response(JSON.stringify(u), {headers: {"Content-Type": "application/json", ...head}});
      return new Response(usagePage(u), {headers: {"Content-Type": "text/html; charset=utf-8", ...head}});
    }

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
      return json(req, await questionStats(env, day, cc));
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
