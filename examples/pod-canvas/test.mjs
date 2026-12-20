// Run with run.sh listening. Every gesture goes through the real addon.
// Test the browser's joint session history, including surrounding page state.
import { strict as assert } from "node:assert";
import { chromium, firefox } from "playwright";

const url = "http://127.0.0.1:" + (process.env.POD_PORT ?? 8773) + "/";
const engine = process.argv[2] === "firefox" ? firefox : chromium;
const browser = await engine.launch();
const errors = [];
const p = await browser.newPage({ viewport: { width: 1200, height: 760 } });
p.on("pageerror", (e) => errors.push(String(e)));
p.on("console", (m) => {
  if (m.type() === "error") errors.push(m.text());
});
const entry = () => p.evaluate(() => history.state.podCanvas);
const length = () => p.evaluate(() => history.length);
const rev = () => p.evaluate(() => Number(document.querySelector(".hotty-motion")?.dataset.rev ?? 0));
const ready = async (before = 0) => {
  await p.waitForFunction((n) => Number(document.querySelector(".hotty-motion")?.dataset.rev) > n, before, {
    timeout: 5000,
  });
  assert.equal(await p.locator("output").textContent(), "");
};
const change = async (f) => {
  const before = await rev();
  await f();
  await ready(before);
};
const click = (x, y) => change(() => p.mouse.click(x, y));
const back = () => change(() => p.goBack());
const forward = () => change(() => p.goForward());
const startDrag = async (x, y, a, b) => {
  await p.mouse.move(x, y);
  await p.mouse.down();
  await p.mouse.move(a, b, { steps: 6 });
};
const drag = async (...args) => {
  await startDrag(...args);
  await p.mouse.up();
};
const position = async (step, key, preview = "") => {
  const e = await entry();
  assert.deepEqual([e.step, e.visit.key, e.visit.preview || ""], [step, key, preview]);
};

try {
  await p.addInitScript(() => {
    if (window === window.top && !history.state) history.replaceState({ outside: 7 }, "");
  });
  await p.goto(url);
  await ready();
  await position(0, "api");
  const base = await length();
  assert.equal(await p.evaluate(() => history.state.outside), 7);
  assert.ok(
    await p
      .locator(".xterm-screen > .xterm-rows")
      .textContent()
      .then((t) => t.includes("Native cells")),
  );
  assert.ok(
    await p.evaluate(
      () =>
        !!document.elementFromPoint(160, 170).closest(".xterm-rows, .xterm-screen") &&
        !document.elementFromPoint(160, 170).closest(".hotty-motion"),
    ),
  );
  await click(1150, 148);
  await position(1, "api", "host");
  await click(1150, 202);
  await position(1, "api", "model");
  assert.equal(await length(), base + 1);
  await back();
  await position(0, "api");
  await forward();
  await position(1, "api", "model");
  await click(1150, 148);
  await click(900, 103);
  await position(2, "host");
  await click(24, 350); // parent is a fresh visit
  await position(3, "api");
  await back();
  await position(2, "host");
  await back();
  await position(1, "api", "host");
  await click(1060, 99); // pin consumes preview
  await position(0, "api");
  assert.equal(await p.evaluate(() => JSON.parse(localStorage.getItem("pod-layout")).pref.pin), true);
  await change(() => drag(722, 368, 650, 368));
  assert.ok(await p.evaluate(() => JSON.parse(localStorage.getItem("pod-layout")).pref.columns > 0.42));
  await startDrag(925, 104, 550, 104);
  const frozen = p.locator(".hotty-frozen");
  const text = await frozen.textContent();
  assert.ok(text.includes("Native cells"));
  await p.waitForTimeout(1250);
  assert.equal(await frozen.textContent(), text);
  assert.notEqual(await p.locator(".xterm-screen > .xterm-rows").textContent(), text);
  await p.mouse.move(922, 104, { steps: 5 });
  await p.mouse.up();
  await frozen.waitFor({ state: "detached" });
  await position(0, "api");
  // Hold back the renderer. The host must finish before the reply.
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  await p.route("**/render", async (r) => {
    if (r.request().postDataJSON().action === "enter.host") await gate;
    await r.continue();
  });
  const old = await rev();
  await drag(910, 98, 600, 98);
  await p.waitForTimeout(420);
  assert.equal(await rev(), old);
  assert.ok(
    await p
      .locator('[data-surface^="pane-host-"]:visible')
      .evaluateAll((nodes) => nodes.some((n) => n.getBoundingClientRect().left < 80)),
  );
  release();
  await ready(old);
  await p.unroute("**/render");
  await position(1, "host");
  assert.equal(await length(), base + 1); // former forward branch discarded
  await p.reload();
  await ready();
  await position(1, "host");
  await back();
  await position(0, "api");
  await change(() => drag(300, 112, 300, 35));
  await position(1, "ux");
  assert.equal((await entry()).visit.peer, 1);
  await back();
  await position(0, "api");
  await click(1110, 26);
  await startDrag(550, 360, 485, 401);
  await p.waitForTimeout(140); // deliberately settle without inertia
  await p.mouse.up();
  await p.waitForTimeout(410);
  const camera = (await entry()).visit.camera;
  assert.equal(camera.length, 3);
  assert.equal(await length(), base + 1);
  await change(async () => {
    await p.mouse.move(447, 410);
    await p.mouse.wheel(0, -120);
  });
  await position(2, "api");
  assert.deepEqual((await entry()).previous.camera.slice(-1), [1.5]);
  await back();
  const saved = (await entry()).visit.camera;
  assert.equal(saved[2], 1.5);
  await forward();
  await position(2, "api");
  await change(() => p.evaluate(() => history.go(-2)));
  await position(0, "api");
  await forward();
  assert.deepEqual((await entry()).visit.camera, saved);
  await forward();
  await startDrag(800, 94, 550, 94);
  await back();
  await p.mouse.up();
  assert.deepEqual((await entry()).visit.camera, saved);
  assert.equal(await p.locator(".hotty-frozen").count(), 0);
  assert.equal(await p.evaluate(() => history.state.outside), 7);
  // A fast Back and Forward during a pan must keep the last local pose,
  // even when a coalesced camera event has not fired yet.
  await p.mouse.move(436, 388);
  await p.mouse.wheel(9, 8);
  await p.waitForTimeout(38);
  await back();
  await forward();
  const moved = (await entry()).visit.camera;
  assert.ok(moved[0] < saved[0] && moved[1] < saved[1]);
  await change(() => p.setViewportSize({ width: 955, height: 660 }));
  const smaller = (await entry()).visit.camera;
  assert.ok(Math.abs(moved[0] - smaller[0] - 122.5) < 9);
  await back();
  await position(0, "api");
  await forward();
  assert.deepEqual((await entry()).visit.camera, smaller);
  await change(() => p.setViewportSize({ width: 1200, height: 760 }));
  await click(28, 30);
  await position(0, "api");
  await forward();
  await change(() => p.keyboard.press("Escape"));
  await position(0, "api");
  if (engine === chromium) {
    const c = await p.context().newCDPSession(p);
    await c.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 3 });
    const touch = (type, ...points) =>
      c.send("Input.dispatchTouchEvent", { type, touchPoints: points.map(([x, y], id) => ({ x, y, id })) });
    await c.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1150, y: 145, pointerType: "pen" });
    await p.locator('[data-surface="tip-host"]:visible').waitFor({ timeout: 2000 });
    await touch("touchStart", [1150, 144]);
    await p.waitForTimeout(460);
    await touch("touchMove", [1150, 207]);
    await change(() => touch("touchEnd"));
    const square = p.locator('[data-surface="tile-host-1"]:visible');
    assert.equal((await square.boundingBox()).y, 178);
    await touch("touchStart", [305, 110]);
    await touch("touchMove", [60, 110]);
    await touch("touchCancel");
    await p.waitForTimeout(350);
    await position(0, "api");
    await touch("touchStart", [200, 105], [850, 105]);
    await touch("touchMove", [365, 105], [641, 105]);
    await change(() => touch("touchEnd"));
    assert.equal((await entry()).visit.camera.length, 3);
    await back();
    await p.reload();
    await ready();
    assert.equal((await square.boundingBox()).y, 124); // session-local order
    console.log("Chromium pen hover, touch reorder, pointer cancellation and pinch passed");
  }
  assert.deepEqual(errors, []);
  console.log(
    engine.name(),
    "passed visits, replacement, traversal, pin, resize, frozen cells, latency, branch, reload, peer, zoom and cancellation",
  );
} catch (error) {
  console.error(error, errors);
  if (!p.isClosed()) console.error(await entry(), await rev());
  throw error;
} finally {
  await browser.close();
}
