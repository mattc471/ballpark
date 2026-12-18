// Ballpark usage in one browser_repl call. First call: let tg = await browser.tabs.create("https://mattc471.goatcounter.com/"); then run this file as the next script. Needs the Mac's built-in browser (signed in to GoatCounter).
// Prints: as-of time, same-time table for the last 8 days, chart series (hourly opens), today's scores.
const T = await tg.page.evaluate(() => {
  const now = new Date();
  const day = d => d.toLocaleDateString("en-CA", {timeZone: "America/New_York"});
  const hour = Number(new Intl.DateTimeFormat("en-US", {hour: "numeric", hourCycle: "h23", timeZone: "America/New_York"}).format(now));
  const asOf = now.toLocaleTimeString("en-US", {hour: "numeric", minute: "2-digit", timeZone: "America/New_York"});
  return {today: day(now), start: day(new Date(now.getTime() - 7 * 86400000)), hour, asOf};
});
await tg.page.goto(`https://mattc471.goatcounter.com/?period-start=${T.start}&period-end=${T.today}&daily=false`);
const raw = await tg.page.evaluate(() => [...document.querySelectorAll(".chart[data-stats]")].map(c => {
  const tr = c.closest("tr"); return {name: tr ? (tr.id || "").trim() : "", stats: c.getAttribute("data-stats")};
}));
const M = {"/": "opened", "game-started": "started", "game-finished": "finished", "shared": "shared"};
const days = {};
for (const r of raw) {
  if (!M[r.name]) continue;
  for (const d of JSON.parse(r.stats)) (days[d.day] = days[d.day] || {})[M[r.name]] = d.hourly;
}
const H = T.hour; // complete hours today = 0..H-1
const sum = (a, n) => (a || []).slice(0, n).reduce((x, y) => x + y, 0);
const WD = ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"], MO = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
const label = ds => { const t = new Date(ds + "T12:00:00Z"); return WD[t.getUTCDay()] + " " + MO[t.getUTCMonth()] + " " + t.getUTCDate(); };
const rows = Object.keys(days).sort().map(ds => {
  const d = days[ds], o = sum(d.opened, H), f = sum(d.finished, H), s = sum(d.shared, H);
  return {day: label(ds), opened: o, finished: f, shared: s, shareRate: f ? Math.round(100 * s / f) + "%" : "-",
          fullDay: ds === T.today ? null : sum(d.opened, 24)};
});
const todayD = days[T.today] || {};
console.log("AS OF", T.asOf, "| same-time window = 12am to " + H + ":00 | today so far: opened", sum(todayD.opened, 24), "finished", sum(todayD.finished, 24), "shared", sum(todayD.shared, 24));
console.log("TABLE", JSON.stringify(rows));
console.log("SERIES", JSON.stringify(Object.keys(days).sort().map(ds => ({name: label(ds), values: (days[ds].opened || []).concat(Array(24).fill(null)).slice(0, 24)}))));
await tg.page.goto("https://ballpark-scores.mattc471.workers.dev/stats?day=" + T.today);
console.log("SCORES", await tg.page.locator("body").innerText());
await tg.page.goto("https://ballpark-scores.mattc471.workers.dev/qstats?day=" + T.today);
console.log("QSTATS", await tg.page.locator("body").innerText());
