// The surface iframe's sandbox probe (WebKit bug 218086) and CSP.
import { test } from "node:test";
import assert from "node:assert/strict";
import { probeDocumentSandbox } from "../../src/frames.ts";
import { csp } from "../../src/surface.ts";

function fakeDoc(opts: { deliverEvent?: boolean; throwOnDispatch?: boolean }) {
  const { deliverEvent = true, throwOnDispatch = false } = opts;
  const listeners = new Map<string, Set<() => void>>();
  const doc = {
    addEventListener(type: string, fn: () => void) {
      let set = listeners.get(type);
      if (!set) listeners.set(type, (set = new Set()));
      set.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev: Event) {
      if (throwOnDispatch) throw new Error("boom");
      if (deliverEvent) for (const fn of listeners.get(ev.type) ?? []) fn();
      return true;
    },
  } as unknown as Document;
  return {
    doc,
    remaining: () => listeners.get("hotty-probe")?.size ?? 0,
  };
}

test("csp always blocks scripts and objects explicitly, even with network grants", () => {
  const policy = csp({
    "img-src": ["https://img.example"],
    "media-src": ["https://media.example"],
    "font-src": ["https://font.example"],
    "style-src": ["https://style.example"],
  }, "https://host.example/fonts/");
  const parts = policy.split("; ");
  assert.ok(parts.includes("default-src 'none'"), policy);
  assert.ok(parts.includes("script-src 'none'"), policy);
  assert.ok(parts.includes("object-src 'none'"), policy);
  assert.ok(parts.includes("form-action 'none'"), policy);
});

test("probeDocumentSandbox keeps strict sandbox when parent listeners run", () => {
  const f = fakeDoc({ deliverEvent: true });
  assert.equal(probeDocumentSandbox(f.doc), "allow-same-origin allow-forms");
  assert.equal(f.remaining(), 0);
});

test("probeDocumentSandbox adds allow-scripts only when the engine drops parent listeners", () => {
  const f = fakeDoc({ deliverEvent: false });
  assert.equal(probeDocumentSandbox(f.doc), "allow-same-origin allow-forms allow-scripts");
  assert.equal(f.remaining(), 0);
});

test("probeDocumentSandbox fails closed (null) when probing throws", () => {
  const f = fakeDoc({ throwOnDispatch: true });
  assert.equal(probeDocumentSandbox(f.doc), null);
  assert.equal(f.remaining(), 0);
});
