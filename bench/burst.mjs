// What it costs to show many new surfaces at once: a stage with 13 sources,
// as an overview opens, and 2 plain surfaces, as a swipe picks up.
//
//   node bench/burst.mjs [--rounds 8] [--slow 4] [--css file,file] [--arms "spares=0,spares=16"] [--engine webkit]
//
// Serves dist/ itself. Times are of the page's main thread, slowed `slow`
// times: `write` until the commands are applied, `drawn` until the frame
// after them has been laid out and painted, `long` the longest task. Only
// Chromium can be slowed, and tells of long tasks and memory.
import * as playwright from "@playwright/test";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { Control, encode } from "../src/wire.ts";
import { float, Writer } from "../src/msgpack.ts";

const arg = (k, d) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : d);
const rounds = Number(arg("--rounds", 8));
const slow = Number(arg("--slow", 4));
const arms = arg("--arms", "spares=0,spares=16").split(",");
const sheets = arg("--css", "").split(",").filter(Boolean).map((f) => readFileSync(f));
const engine = arg("--engine", "chromium");
// WebKit gives no idle periods: a spare is made every 100 ms.
const rest = engine === "webkit" ? 2400 : 900;
const port = 8799;
const cmd = (p, body = "") => encode(new Control(Object.entries(p)), body);
const server = spawn("python3", ["serve.py", "--port", String(port)], { stdio: "ignore" });
await new Promise((r) => setTimeout(r, 700));
const browser = await playwright[engine].launch();

const head = sheets.map((_, i) => `<link rel="stylesheet" href="cid:sheet${i}">`).join("");
const card = (n) => `${head}<div id="root"><div class="pc pc-head"><b>card ${n}</b><svg width="18" height="18"><path d="M1 1 17 17"/></svg></div>${Array.from({ length: 10 }, (_, i) => `<div>row ${i} of card ${n} <span style="color:#8a8">some text</span></div>`).join("")}</div>`;
let rev = 0;
const overview = (w, h) => {
  const views = Array.from({ length: 13 }, (_, i) => ({ id: `v${i}`, src: `src${i}`, r: [(i % 5) * 21 * w, Math.floor(i / 5) * 11 * h, 20 * w, 10 * h].map(float) }));
  return "\x1b[H" + cmd({ a: "doc", s: "scene" }, "<p></p>") +
    views.map((v, i) => cmd({ a: "doc", s: v.src, source: "scene", c: "20", r: "10" }, card(i))).join("") +
    cmd({ a: "place", s: "scene", c: "105", r: "33", C: "1", motion: "1" }, new Writer().body({ rev: ++rev, views }));
};
/** As `overview`, its sources sent at rest, before the plan. */
const ahead = (w, h) => {
  const all = overview(w, h);
  const cut = all.indexOf(all.slice(all.lastIndexOf("\x1b]")));
  return [all.slice(0, cut), all.slice(cut)];
};
const pickup = () => [0, 1].map((i) => cmd({ a: "doc", s: `film${i}` }, card(i)) + cmd({ a: "place", s: `film${i}`, c: "100", r: "30", C: "1" })).join("");
const gone = (names) => names.map((s) => cmd({ a: "del", s })).join("");

async function start(query) {
  const page = await browser.newPage({ viewport: { width: 1100, height: 700 } });
  await page.goto(`http://127.0.0.1:${port}/?pty=0&${query}`);
  await page.waitForFunction(() => window.hotty !== undefined);
  const write = (d) => page.evaluate((d) => window.hotty.write(d), d);
  await write("\x1b[?1049h\x1b[H" + cmd({ a: "q", v: "0.11,0.12,0.13" }) + sheets.map((b, i) => cmd({ a: "res", id: `sheet${i}`, type: "text/css" }, b)).join(""));
  const cell = await page.evaluate(() => {
    const r = document.querySelector(".xterm-screen").getBoundingClientRect();
    return { w: r.width / window.hotty.term.cols, h: r.height / window.hotty.term.rows };
  });
  if (engine === "chromium") {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: slow });
  }
  return { page, write, cell };
}

const timed = (page, data) => page.evaluate(async (d) => {
  let long = 0;
  const seen = new PerformanceObserver((l) => { for (const e of l.getEntries()) long = Math.max(long, e.duration); });
  if (PerformanceObserver.supportedEntryTypes.includes("longtask")) seen.observe({ type: "longtask" });
  await new Promise((r) => requestAnimationFrame(r));
  const t = performance.now();
  await window.hotty.write(d);
  const write = performance.now() - t;
  await new Promise((r) => requestAnimationFrame(() => { const c = new MessageChannel(); c.port1.onmessage = r; c.port2.postMessage(0); }));
  const drawn = performance.now() - t;
  await new Promise((r) => setTimeout(r, 150));
  seen.disconnect();
  return { write, drawn, long };
}, data);

const out = {};
const pages = [];
for (const a of arms) pages.push([a, await start(a)]);
for (let i = 0; i < rounds; i++) {
  for (const [a, p] of i % 2 ? [...pages].reverse() : pages) {
    await p.page.bringToFront();
    await p.page.waitForTimeout(rest);
    for (const [kind, data, names] of [
      ["overview", overview(p.cell.w, p.cell.h), ["scene", ...Array.from({ length: 13 }, (_, i) => `src${i}`)]],
      ["sent ahead", ahead(p.cell.w, p.cell.h), ["scene", ...Array.from({ length: 13 }, (_, i) => `src${i}`)]],
      ["pickup", pickup(), ["film0", "film1"]],
    ]) {
      let now = data;
      if (kind === "sent ahead") {
        await p.write(data[0]);
        await p.page.waitForTimeout(rest + 600);
        now = data[1];
      }
      const t = await timed(p.page, now);
      for (const [k, v] of Object.entries(t)) ((out[`${kind} ${a}`] ??= {})[k] ??= []).push(v);
      await p.write(gone(names));
      await p.page.waitForTimeout(rest);
    }
  }
}
// The first round has no frames ahead of it but for what the sources said.
for (const [k, r] of Object.entries(out).sort()) console.log("first", k.padEnd(24), Object.entries(r).map(([n, v]) => `${n} ${v.shift().toFixed(1)}`).join("  "));
const q = (v, f) => [...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.floor(v.length * f))].toFixed(1);
for (const [k, r] of Object.entries(out).sort()) console.log(k.padEnd(24), Object.entries(r).map(([n, v]) => `${n} ${q(v, 0.5)}/${q(v, 0.95)}`).join("  "), `n=${rounds - 1}`);
const mem = engine === "chromium" && await Promise.all(pages.map(async ([a, p]) => { const c = await p.page.context().newCDPSession(p.page); await c.send("HeapProfiler.collectGarbage"); await c.send("HeapProfiler.collectGarbage"); await c.send("Performance.enable"); const m = (await c.send("Performance.getMetrics")).metrics; return [a, ...["Documents", "Frames", "Nodes", "JSHeapUsedSize"].map((n) => `${n} ${m.find((x) => x.name === n).value}`)].join(" "); }));
if (mem) console.log(mem.join("\n"));
await browser.close();
server.kill();
