// What the host shows on an element of a surface (SPEC §9.11): custom
// properties in its inline style, `aria-busy` and `data-hotty-moving`. The document is the
// program's, so whatever reads or changes it runs with these lifted off
// (`lifted`), and sees only the program's.

import type { Resolver } from "./resolver.ts";

interface Shown {
  props: Map<string, string>;
  attrs: Attrs;
  /** The element's `style` attribute without the host's properties. */
  saved: string | null;
  /** The attributes the host set: the program had none of them. */
  own: Set<string>;
}

/** The host's attributes an element shows, by name. */
export type Attrs = ReadonlyMap<string, string>;

export class Live {
  private readonly shown = new Map<Element, Shown>();
  private readonly resolver: Resolver;
  private depth = 0;

  constructor(resolver: Resolver) {
    this.resolver = resolver;
  }

  /** Shows `props` and `attrs` on `el`, in place of what it showed; none
   * of either takes the element off. */
  set(el: Element, props: ReadonlyMap<string, string>, attrs: Attrs = new Map()) {
    let s = this.shown.get(el);
    if (!s) {
      if (!props.size && !attrs.size) return;
      s = { props: new Map(), attrs: new Map(), saved: el.getAttribute("style"), own: new Set() };
      this.shown.set(el, s);
    }
    const same = s.props.size === props.size && [...props.keys()].every((k) => s.props.has(k));
    if (!same) this.takeProps(el, s);
    const style = styleOf(el);
    if (style) for (const [k, v] of props) if (s.props.get(k) !== v || !same) style.setProperty(k, v, "important");
    s.props = new Map(props);
    s.attrs = attrs;
    this.setAttrs(el, s, attrs);
    if (!props.size && !attrs.size) this.shown.delete(el);
  }

  /** Runs `f` with the document as the program has it. */
  lifted<T>(f: () => T): T {
    if (this.depth++ === 0) {
      for (const [el, s] of this.shown) {
        this.takeProps(el, s);
        this.setAttrs(el, s, new Map());
      }
    }
    try {
      return f();
    } finally {
      if (--this.depth === 0) this.restore();
    }
  }

  clear() {
    for (const [el, s] of this.shown) {
      this.takeProps(el, s);
      this.setAttrs(el, s, new Map());
    }
    this.shown.clear();
  }

  /** What `el` shows of the property `name`; null where the host set none. */
  prop(el: Element, name: string): string | null {
    return this.shown.get(el)?.props.get(name) ?? null;
  }

  private restore() {
    for (const [el, s] of this.shown) {
      if (!el.isConnected) {
        this.shown.delete(el);
        continue;
      }
      s.saved = el.getAttribute("style");
      const style = styleOf(el);
      if (style) for (const [k, v] of s.props) style.setProperty(k, v, "important");
      this.setAttrs(el, s, s.attrs);
    }
  }

  private takeProps(el: Element, s: Shown) {
    if (!s.props.size) {
      s.saved = el.getAttribute("style");
      return;
    }
    // Read first: Chromium leaves `style=""` where it removes an attribute
    // it has not written out yet.
    el.getAttribute("style");
    if (s.saved === null) el.removeAttribute("style");
    else el.setAttribute("style", s.saved);
    s.props = this.depth ? s.props : new Map();
  }

  private setAttrs(el: Element, s: Shown, attrs: Attrs) {
    for (const name of s.own) {
      if (attrs.has(name)) continue;
      this.resolver.removeOwn(el, name);
      s.own.delete(name);
    }
    for (const [name, value] of attrs) {
      if (s.own.has(name) || this.resolver.get(el, name) !== null) continue;
      this.resolver.setOwn(el, name, value);
      s.own.add(name);
    }
  }
}

function styleOf(el: Element): CSSStyleDeclaration | null {
  return (el as HTMLElement).style ?? null;
}
