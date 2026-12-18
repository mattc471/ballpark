// Ballpark safety check. Run before every push:  node tools/check.js
// 1) Validates every question set in index.html.
// 2) Plays a full game in headless Chromium for today and each upcoming set
//    (with the clock set to that day), and fails on any page error.
// Exits with code 1 and prints FAIL lines if anything is wrong; prints "CHECK PASSED" otherwise.
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const file = path.join(__dirname, "..", "index.html");
const html = fs.readFileSync(file, "utf8");
const fails = [];
const fail = m => fails.push(m);

// --- 1. Script parses and SETS is valid ---
const m = html.match(/<script>\n([\s\S]*?)\n<\/script>/);
if (!m) { console.log("FAIL: main <script> block not found"); process.exit(1); }
try { new vm.Script(m[1]); } catch (e) { console.log("FAIL: script does not parse: " + e.message); process.exit(1); }

const start = m[1].indexOf("const SETS = {");
const end = m[1].indexOf("\n};", start);
let SETS;
try { SETS = vm.runInNewContext("(" + m[1].slice(start + "const SETS = ".length, end + 2) + ")"); }
catch (e) { console.log("FAIL: could not read SETS: " + e.message); process.exit(1); }

const etToday = new Date(Date.now() - 4 * 3600 * 1000).toLocaleDateString("en-CA", {timeZone: "America/New_York"});
const seen = new Map();
for (const [key, qs] of Object.entries(SETS)) {
  if (key !== "default" && !/^\d{4}-\d{2}-\d{2}$/.test(key)) fail(`set "${key}": bad date key`);
  if (!Array.isArray(qs) || qs.length !== 10) { fail(`set ${key}: has ${qs && qs.length} questions, needs 10`); continue; }
  qs.forEach((q, i) => {
    const at = `set ${key} #${i + 1}`;
    for (const k of ["sport", "q", "unit", "src", "url"]) if (typeof q[k] !== "string" || !q[k].trim()) fail(`${at}: missing ${k}`);
    if (typeof q.a !== "number" || !isFinite(q.a) || q.a <= 0) fail(`${at}: answer must be a positive number`);
    if (/percent|%/i.test(q.unit || "") && (q.a < 1 || q.a > 100)) fail(`${at}: store a percent as a whole number from 1 to 100 (48, not .48), so typed guesses like 48 and .48 both work`);
    if (q.url && !/^https:\/\//.test(q.url)) fail(`${at}: url must start with https://`);
    if (key !== "default" && key >= etToday && i > 0 && qs[i - 1].sport === q.sport) fail(`${at}: same sport as the round before`);
    if (key >= etToday && key !== "default") {
      const sig = q.q.toLowerCase().replace(/[^a-z0-9]/g, "");
      if (seen.has(sig)) fail(`${at}: same question as ${seen.get(sig)}`);
      seen.set(sig, at);
    }
  });
}
// No repeats, ever: every question in today's and upcoming sets must differ from every
// question in every other set (past days and the default set included), word for word
// AND in substance (same key words, e.g. the same player and stat with different phrasing).
const STOP = new Set("a an the of in on at to for by with and or was were is are did does do how many much what whats which who his her their its he she they it that this as from into during ever all time times career regularseason total number".split(" "));
const words = q => new Set(q.toLowerCase().replace(/[’']/g, "").replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter(w => w && !STOP.has(w)).map(w => w.length > 3 ? w.replace(/s$/, "") : w));
const allQs = [];
for (const [key, qs] of Object.entries(SETS)) if (Array.isArray(qs)) qs.forEach((q, i) => allQs.push({key, i, q: q.q, w: words(q.q)}));
for (const a of allQs) {
  if (a.key === "default" || a.key < etToday) continue;
  for (const b of allQs) {
    if (b === a || (b.key === a.key && b.i > a.i)) continue;
    if (b.key !== "default" && b.key >= etToday && b.key > a.key) continue; // each pair once
    const inter = [...a.w].filter(x => b.w.has(x)).length, union = new Set([...a.w, ...b.w]).size;
    const sim = union ? inter / union : 0;
    if (sim >= 0.6) fail(`set ${a.key} #${a.i + 1} repeats set ${b.key} #${b.i + 1}: "${a.q}" ~ "${b.q}"`);
  }
}
const upcoming = Object.keys(SETS).filter(k => /^\d{4}-\d{2}-\d{2}$/.test(k) && k >= etToday).sort();
if (!upcoming.includes(etToday)) fail(`no set for today (${etToday}); players would see an old set`);

// --- 2. Play a full game for today and each upcoming day ---
(async () => {
  let chromium;
  try { ({chromium} = require("playwright")); } catch (e) { fail("playwright not available: " + e.message); }
  if (chromium) {
    const browser = await chromium.launch();
    for (const day of upcoming) {
      const page = await browser.newPage({viewport: {width: 390, height: 844}});
      const errs = [];
      page.on("pageerror", e => errs.push(e.message));
      // Noon ET on that day.
      const ms = Date.parse(day + "T17:00:00Z");
      await page.addInitScript(t => { const D = Date, real = D.now.bind(D), off = t - real();
        window.Date = class extends D { constructor(...a) { super(...(a.length ? a : [real() + off])); } static now() { return real() + off; } }; }, ms);
      await page.route(/goatcounter|gc\.zgo\.at|fonts\.(googleapis|gstatic)/, r => r.abort());
      await page.goto("file://" + file);
      try {
        for (let i = 0; i < 10; i++) {
          const q = await page.textContent("h2.q", {timeout: 3000});
          if (q.trim() !== SETS[day][i].q.trim()) throw new Error(`round ${i + 1} shows the wrong question`);
          await page.fill("#guess", String(SETS[day][i].a));
          await page.click("#lock, form button");
          await page.click(".reveal", {timeout: 3000}).catch(() => {}); // skip the animation
          await page.click("button#next", {timeout: 3000});
        }
        await page.waitForSelector(".modal #copy", {timeout: 4000});
        const big = await page.textContent(".pop .big");
        if (!/10,000/.test(big)) throw new Error(`perfect game scored "${big.trim()}", expected 10,000`);
        await page.click("#audit");
        await page.waitForSelector("table", {timeout: 3000});
      } catch (e) { fail(`play-through ${day}: ${e.message}`); }
      if (errs.length) fail(`play-through ${day}: page error: ${errs[0]}`);
      await page.close();
    }
    // Past days: play the most recent earlier day via ?day=, then open the Past days list.
    const html2 = fs.readFileSync(file, "utf8");
    const pastDays = Object.keys(SETS).filter(k => /^\d{4}-\d{2}-\d{2}$/.test(k) && k < etToday).sort();
    if (html2.includes("function pastDays") && pastDays.length) {
      const day = pastDays[pastDays.length - 1];
      const page = await browser.newPage({viewport: {width: 390, height: 844}});
      const errs = [];
      page.on("pageerror", e => errs.push(e.message));
      await page.route(/goatcounter|gc\.zgo\.at|fonts\.(googleapis|gstatic)|workers\.dev/, r => r.abort());
      await page.goto("file://" + file + "?day=" + day);
      try {
        await page.waitForSelector(".pastbar", {timeout: 3000});
        for (let i = 0; i < 10; i++) {
          const q = await page.textContent("h2.q", {timeout: 3000});
          if (q.trim() !== SETS[day][i].q.trim()) throw new Error(`round ${i + 1} shows the wrong question`);
          await page.fill("#guess", String(SETS[day][i].a));
          await page.click("#lock, form button");
          await page.click(".reveal", {timeout: 3000}).catch(() => {});
          await page.click("button#next", {timeout: 3000});
        }
        await page.waitForSelector("#pastbtn", {timeout: 4000});
        await page.click("#pastbtn");
        const rows = await page.locator("a.prow").count();
        const expect = Object.keys(SETS).filter(k => /^\d{4}-\d{2}-\d{2}$/.test(k) && k <= etToday).length;
        if (rows !== expect) throw new Error(`Past days lists ${rows} days, expected ${expect}`);
      } catch (e) { fail(`past day ${day}: ${e.message}`); }
      if (errs.length) fail(`past day ${day}: page error: ${errs[0]}`);
      await page.close();
    }
    await browser.close();
  }
  if (fails.length) { fails.forEach(f => console.log("FAIL: " + f)); console.log(`CHECK FAILED (${fails.length})`); process.exit(1); }
  console.log(`CHECK PASSED: ${Object.keys(SETS).length} sets valid; played ${upcoming.join(", ")}`);
})();
