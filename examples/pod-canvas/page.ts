import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { browserKeys, HottyAddon } from "../../src/addon.ts";
import { Control, decodeAll, encode } from "../../src/wire.ts";
import { Float, read } from "../../src/msgpack.ts";

type Visit = { key: string; preview?: string; camera?: number[]; peer?: number };
type Entry = { visit: Visit; step: number; previous?: Visit; viewport?: number[] };
type Result = {
  session: string;
  wire: string;
  rev: number;
  op: string;
  push: boolean;
  visit: Visit;
  pref: object;
  selected: object;
};
type Request = {
  tick?: boolean;
  key?: string;
  action?: string;
  detail?: Detail;
  camera?: number[];
  restore?: boolean;
  ack?: string;
};
type Detail = { rev: number; camera?: number[] };
type Hooks = {
  restore(entry?: Entry): void;
  result(result: Result | { op: string }): void;
  camera(camera: number[]): void;
};
declare class Go {
  importObject: WebAssembly.Imports;
  run(instance: WebAssembly.Instance): Promise<void>;
}

const host = document.querySelector("main")!;
const term = new Terminal({
  fontSize: 14,
  fontFamily: '"JetBrains Mono", monospace',
  lineHeight: 1.1,
  scrollback: 0,
  theme: { background: "#17181a", foreground: "#eeeef2" },
});
const fit = new FitAddon();
const addon = new HottyAddon({
  maxSurfaces: 512,
  browserKeys: (e) => browserKeys(e) || (e.altKey && ["ArrowRight", "ArrowLeft"].includes(e.key)),
});
term.loadAddon(fit);
term.loadAddon(addon);
term.open(host);
fit.fit();
term.focus();

let current: Entry,
  session = "",
  rev = 0,
  epoch = 0,
  ack = "";
let work = Promise.resolve(),
  busy = 0;
let cell: number[];
let restoring = false;
let cameraTimer = 0;
// popstate arrives after the outgoing entry has ceased to be writable.
const cameras = new Map<number, Entry>();
function dimensions() {
  return [term.cols * cell[0], term.rows * cell[1]];
}
function center(entry: Entry) {
  const size = dimensions(),
    prior = entry.viewport ?? size;
  const c = entry.visit.camera;
  if (!c?.length) return;
  c[0] += (size[0] - prior[0]) / 2;
  c[1] += (size[1] - prior[1]) / 2;
  entry.viewport = size;
}
function flushCamera() {
  clearTimeout(cameraTimer);
  const c = addon.motionCamera;
  if (!restoring && c && current.visit.camera?.length) page.camera(c);
}
/** A body's floats as plain numbers. */
function numbers(v: unknown): unknown {
  if (v instanceof Float) return v.value;
  if (Array.isArray(v)) return v.map(numbers);
  return v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, numbers(x)])) : v;
}
const write = (stream: string) => new Promise<void>((resolve) => term.write(stream, resolve));
const fail = (err: unknown) => {
  console.error(err);
  document.querySelector("output")!.textContent = String(err);
};
const preferences = () => JSON.parse(localStorage.getItem("pod-layout") ?? "{}");

function send(request: Request) {
  const generation = epoch;
  busy++;
  work = work
    .then(async () => {
      if (generation !== epoch) return;
      if (request.detail && request.detail.rev !== rev) {
        addon.cancelMotion();
        return;
      }
      const response = await fetch("/render", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          session,
          entry: current,
          cell,
          size: [term.cols, term.rows],
          ...preferences(),
          ...request,
        }),
      });
      if (!response.ok) throw Error("Render failed " + response.status);
      const result: Result = await response.json();
      session = result.session;
      rev = result.rev;
      // Keep source generations synchronized even when a popstate supersedes
      // this reply. Only the current generation can publish a visit.
      if (result.wire) await write(result.wire);
      if (generation !== epoch || request.tick || request.camera) return;
      if (request.restore) {
        restoring = false;
        return;
      }
      localStorage.setItem("pod-layout", JSON.stringify({ pref: result.pref, selected: result.selected }));
      if (result.op || result.push) page.result(result);
    })
    .catch(fail)
    .finally(() => {
      busy--;
    });
}

// The only browser API boundary. No OSC opcode, iframe or raw terminal
// input can choose a URL, a history index or a history.state object.
function save(entry: Entry, push: boolean) {
  if (push) {
    // A new visit discards any old forward branch, including its camera.
    for (const step of cameras.keys()) if (step >= entry.step) cameras.delete(step);
  }
  if (entry.visit.camera?.length) entry.viewport = dimensions();
  current = entry;
  const state = { ...history.state, podCanvas: entry };
  if (push) history.pushState(state, "");
  else history.replaceState(state, "");
}
const page = {
  push: (entry: Entry) => save(entry, true),
  replace: (entry: Entry) => save(entry, false),
  go(delta: number, op: string) {
    ack = op === "consume" ? "pin" : op === "forward" ? "" : op;
    history.go(delta);
  },
  render(entry: Entry) {
    restoring = true;
    center(entry);
    current = entry;
    if (entry.visit.camera?.length) save(entry, false);
    send({ restore: true, ack });
    ack = "";
  },
  ready() {
    window.addEventListener("popstate", (e) => {
      if (!e.state?.podCanvas) return;
      clearTimeout(cameraTimer);
      const c = addon.motionCamera;
      if (!restoring && c && current.visit.camera?.length) {
        current.visit.camera = c;
        cameras.set(current.step, current);
      }
      epoch++;
      if (!ack) addon.cancelMotion();
      const entry = e.state.podCanvas;
      page.restore(cameras.get(entry.step) ?? entry);
      cameras.delete(entry.step);
    });
    window.addEventListener("pagehide", flushCamera);
    page.restore(history.state?.podCanvas);
    let resize = 0;
    window.addEventListener("resize", () => {
      clearTimeout(resize);
      resize = window.setTimeout(() => {
        flushCamera();
        fit.fit();
        if (current.visit.camera?.length) {
          center(current);
          save(current, false);
        }
        send({});
      }, 80);
    });
    setInterval(() => {
      if (!busy && !document.hidden) send({ tick: true });
    }, 1000);
  },
} as unknown as Hooks;
Object.assign(window, { podPage: page });

async function start() {
  const go = new Go();
  const { instance } = await WebAssembly.instantiateStreaming(fetch("/visits.wasm"), go.importObject);
  await go.run(instance);
}

async function input(data: string) {
  if (!data.startsWith("\x1b]7279;")) {
    if (current && !restoring) {
      if (current.visit.camera?.length) flushCamera();
      send({ key: data });
    }
    return;
  }
  for (const { control: c, payload } of await decodeAll(data)) {
    if (c.get("a") === "err") throw Error(JSON.stringify(read(payload)));
    if (c.get("re") === "q" || c.get("e") === "caps") {
      const caps = numbers(read(payload)) as { features: string[]; cellcss: { w: number; h: number } };
      if (!caps.features.includes("cells")) throw Error("Missing cell support");
      const first = !cell;
      cell = [caps.cellcss.w, caps.cellcss.h];
      if (first) void start().catch(fail);
      continue;
    }
    const kind = c.get("e");
    if (!current || (kind !== "motion" && kind !== "camera")) continue;
    const detail = numbers(read(payload)) as Detail;
    if (detail.rev !== rev || restoring) continue;
    if (kind === "camera") {
      // Keep navigation API calls out of high-rate pan bursts. The latest
      // pose is also flushed on commit, traversal and pagehide.
      clearTimeout(cameraTimer);
      cameraTimer = window.setTimeout(flushCamera, 160);
      send({ camera: detail.camera });
    } else {
      clearTimeout(cameraTimer);
      if (detail.camera?.length === 3) page.camera(detail.camera);
      const action = c.get("t");
      if (action === "back" || action === "close") {
        if (current.step) page.result({ op: action });
        else addon.cancelMotion();
      } else send({ action, detail });
    }
  }
}
term.onData((d) => void input(d).catch(fail));
term.write(encode(Control.parse("a=q:v=0.13:n=1")));
