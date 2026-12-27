// What may enter a surface's document, and what its URLs become.
//
// Everything the program sends is parsed inert (a <template>, or DOMParser
// for whole documents), cleaned and resolved here, and only then adopted
// (never cloned: the resolver remembers elements) into the live, sandboxed
// document. The sandbox and the CSP already stop
// scripts and requests; this is the first line, and it keeps the live DOM
// free of things that could navigate, load or steal focus.

import { directiveFor } from "./network.ts";
import { INVALID, isScriptUrl, isUrlAttr, type Store, type UrlContext } from "./resources.ts";

const XLINK_NS = "http://www.w3.org/1999/xlink";
const HTML_NS = "http://www.w3.org/1999/xhtml";

/** Elements that never enter a surface. */
const DROP = new Set(["script", "iframe", "frame", "frameset", "object", "embed", "applet", "base", "meta", "portal", "fencedframe"]);

/** Attributes that never enter a surface (besides `on*` handlers). */
const DROP_ATTRS = new Set(["srcdoc", "autofocus", "http-equiv", "ping", "nonce", "integrity"]);

export class Resolver {
  /** The program's value of each attribute the resolver rewrote. */
  private orig = new WeakMap<Element, Map<string, string>>();
  /** The program's text of each `<style>` whose CSS names a resource. */
  private css = new WeakMap<Element, string>();
  /** Elements that name resources, and which. Held weakly, as everything
   * here is: an element that has left its document goes with its tree as
   * soon as nothing else holds it, not when the next resource arrives. */
  private refs = new WeakMap<Element, Set<string>>();
  /** The elements in `refs`, to go through when a resource changes. */
  private named = new Set<WeakRef<Element>>();
  /** The size of `named` at which those whose element is gone are cleared out. */
  private clearAt = 64;
  /** Attributes the host set and the program did not write (a detached
   * surface's `disabled`, SPEC §5.5): live, never reported. */
  private own = new WeakMap<Element, Set<string>>();
  private readonly store: Store;
  /** The document's base URL and effective network policy (set per a=doc). */
  ctx: UrlContext | undefined;

  constructor(store: Store) {
    this.store = store;
  }

  /** Cleans and resolves an inert subtree, in place. */
  adopt(root: Node): void {
    const walk = (node: Node) => {
      if (node.nodeType === 1) {
        const el = node as Element;
        if (!this.allowed(el)) {
          el.remove();
          return;
        }
        this.cleanAttributes(el);
        if (el.localName === "style") this.setCss(el, el.textContent ?? "");
      }
      for (const child of Array.from(node.childNodes)) walk(child);
      if (node.nodeType === 1 && (node as Element).localName === "template") {
        walk((node as HTMLTemplateElement).content);
      }
    };
    walk(root);
  }

  private allowed(el: Element): boolean {
    const name = el.localName;
    if (DROP.has(name)) return false;
    if (name === "link") {
      const rel = (el.getAttribute("rel") ?? "").toLowerCase().split(/\s+/);
      return rel.includes("stylesheet");
    }
    return true;
  }

  private cleanAttributes(el: Element) {
    for (const a of Array.from(el.attributes)) {
      const n = a.name.toLowerCase();
      if (n.startsWith("on") || DROP_ATTRS.has(n)) {
        el.removeAttributeNode(a);
      } else if (isUrlAttr(n) || n === "style") {
        this.set(el, a.name, a.value);
      }
    }
  }

  /** An attribute as the program wrote it. */
  get(el: Element, name: string): string | null {
    if (this.own.get(el)?.has(name)) return null;
    return this.orig.get(el)?.get(name) ?? el.getAttribute(name);
  }

  /** Every attribute as the program wrote it, in order. */
  attributes(el: Element): [string, string][] {
    const o = this.orig.get(el);
    const own = this.own.get(el);
    const out: [string, string][] = [];
    for (const a of Array.from(el.attributes)) if (!own?.has(a.name)) out.push([a.name, o?.get(a.name) ?? a.value]);
    return out;
  }

  /** Sets an attribute of the host's own, which the program does not see. */
  setOwn(el: Element, name: string, value: string): void {
    el.setAttribute(name, value);
    let own = this.own.get(el);
    if (!own) this.own.set(el, (own = new Set()));
    own.add(name);
  }

  /** Gives an attribute the program wrote a live value of the host's,
   * while the program's stays the one reported, until `unmask`. */
  mask(el: Element, name: string, live: string): void {
    const value = this.get(el, name);
    if (value === null) return;
    let o = this.orig.get(el);
    if (!o) this.orig.set(el, (o = new Map()));
    o.set(name, value);
    el.setAttribute(name, live);
  }

  /** The program's value again, after `mask`. */
  unmask(el: Element, name: string): void {
    const o = this.orig.get(el);
    const value = o?.get(name);
    if (value === undefined) return;
    o!.delete(name);
    el.setAttribute(name, value);
  }

  /** Removes an attribute, if it is the host's own. */
  removeOwn(el: Element, name: string): void {
    if (!this.own.get(el)?.delete(name)) return;
    el.removeAttribute(name);
  }

  /** Sets an attribute to the program's value, resolving URLs and CSS. */
  set(el: Element, name: string, value: string): void {
    const n = name.toLowerCase();
    if (n.startsWith("on") || DROP_ATTRS.has(n)) return;
    const names = new Set<string>();
    let live = value;
    if (n === "style") live = this.store.rewriteCss(value, names, this.ctx);
    else if (isUrlAttr(n)) {
      const d = directiveFor(el.localName, n, el.getAttribute("rel") ?? "");
      live = n === "srcset" ? this.srcset(value, names) : this.store.resolveUrl(value, names, this.ctx, d);
    }
    // Links keep their href, resolved by the browser against the document's
    // base, so they show and copy as the links they are. They never navigate:
    // clicks are events (SPEC §9), and the sandbox has no allow-popups.
    // Script schemes are still replaced with `about:invalid` in the live DOM
    // as defence in depth when the iframe carries `allow-scripts` (WebKit
    // bug 218086); `remember` keeps the program's value for `click` events.
    if ((el.localName === "a" || el.localName === "area") && n === "href") live = isScriptUrl(value) ? INVALID : value;
    // A style sheet link that names a resource the host does not have, or
    // not yet (SPEC §7.1), is given an empty href, which no browser loads.
    // `about:invalid` there is a load the frame's policy refuses, a message
    // in the console and an error for the link, in every document that links
    // a sheet its program may send later. A resource of another type and a
    // URL the network policy refuses keep `about:invalid`: that message is
    // for the program's author.
    const absent = live === INVALID && el.localName === "link" && n === "href" && names.size > 0 && ![...names].some((name) => this.store.has(name));
    if (absent) live = "";
    try {
      // WebKit keeps a stylesheet whose link goes on to a URL that fails,
      // and so may any browser one whose link goes on to no URL.
      if ((live === INVALID || absent) && el.localName === "link" && n === "href") el.removeAttribute(name);
      if (n === "xlink:href" && el.namespaceURI !== HTML_NS) el.setAttributeNS(XLINK_NS, name, live);
      else el.setAttribute(name, live);
    } catch {
      return; // an invalid attribute name from the parser's point of view
    }
    this.own.get(el)?.delete(n); // the program's now
    this.remember(el, name, value, live, names);
  }

  remove(el: Element, name: string): void {
    const n = name.toLowerCase();
    if (n === "xlink:href" && el.namespaceURI !== HTML_NS) el.removeAttributeNS(XLINK_NS, "href");
    el.removeAttribute(name);
    this.orig.get(el)?.delete(name);
    this.own.get(el)?.delete(n);
  }

  /** A `<style>`'s CSS as the program wrote it. */
  cssOf(el: Element): string {
    return this.css.get(el) ?? el.textContent ?? "";
  }

  setCss(el: Element, text: string): void {
    const names = new Set<string>();
    const live = this.store.rewriteCss(text, names, this.ctx);
    if (el.textContent !== live) el.textContent = live;
    // The program's text stands (SPEC §7.1) whenever resolving changed it.
    if (live !== text) this.css.set(el, text);
    else this.css.delete(el);
    if (names.size > 0) this.track(el, names);
  }

  /** Gives `copy`, a deep copy of `node`, the program's own attributes and
   * CSS, without the host's. */
  unresolve(node: Node, copy: Node): void {
    if (node.nodeType === 1) {
      const [el, to] = [node as Element, copy as Element];
      for (const name of this.own.get(el) ?? []) to.removeAttribute(name);
      // By its node: an `xlink:href` keeps its namespace.
      for (const [name, value] of this.orig.get(el) ?? []) {
        const a = to.getAttributeNode(name);
        if (a) a.value = value;
      }
      const css = this.css.get(el);
      if (css !== undefined) to.textContent = css;
      if (el.localName === "template") this.unresolve((el as HTMLTemplateElement).content, (to as HTMLTemplateElement).content);
    }
    for (let a = node.firstChild, b = copy.firstChild; a && b; a = a.nextSibling, b = b.nextSibling) this.unresolve(a, b);
  }

  /** Re-resolves everything that names one of `names` (a resource changed);
   * whether anything did. `sheet`: a style sheet's source changed, a
   * link's or one a style element imports; `href` is where a link loads it
   * from now, null where it loads nothing or is no link. */
  refresh(names: Set<string>, sheet: (el: Element, href: string | null) => void): boolean {
    let any = false;
    for (const ref of Array.from(this.named)) {
      const el = ref.deref();
      const uses = el && this.refs.get(el);
      if (!el || !uses || !el.isConnected) {
        this.named.delete(ref);
        if (el) this.refs.delete(el);
        continue;
      }
      if (![...uses].some((u) => names.has(u))) continue;
      any = true;
      // What it names now is what resolving it again finds.
      uses.clear();
      const o = this.orig.get(el);
      if (o) for (const [attr, value] of Array.from(o)) {
        const before = el.getAttribute(attr);
        this.set(el, attr, value);
        const after = el.getAttribute(attr);
        if (el.localName === "link" && attr === "href" && after !== before) sheet(el, after?.startsWith("blob:") ? after : null);
      }
      const css = this.css.get(el);
      if (css !== undefined) {
        this.setCss(el, css);
        if (/@import/i.test(css)) sheet(el, null);
      }
    }
    return any;
  }

  private srcset(value: string, names: Set<string>): string {
    return value
      .split(",")
      .map((part) => {
        const [url, ...rest] = part.trim().split(/\s+/);
        return [this.store.resolveUrl(url ?? "", names, this.ctx, "img-src"), ...rest].join(" ");
      })
      .join(", ");
  }

  private remember(el: Element, name: string, value: string, live: string, names: Set<string>) {
    let o = this.orig.get(el);
    if (value !== live) {
      if (!o) this.orig.set(el, (o = new Map()));
      o.set(name, value);
    } else {
      o?.delete(name);
    }
    if (names.size > 0) this.track(el, names);
  }

  private track(el: Element, names: Set<string>) {
    let uses = this.refs.get(el);
    if (!uses) {
      this.refs.set(el, (uses = new Set<string>()));
      this.named.add(new WeakRef(el));
      // A program may send its resources once and documents for hours:
      // nothing but this clears the refs of elements that are gone.
      if (this.named.size >= this.clearAt) {
        for (const ref of this.named) if (!ref.deref()) this.named.delete(ref);
        this.clearAt = Math.max(64, this.named.size * 2);
      }
    }
    for (const n of names) uses.add(n);
  }
}

export { INVALID };
