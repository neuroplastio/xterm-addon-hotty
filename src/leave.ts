// A frame that leaves the document while a finger that began in it is down
// takes the page's touches with it. Chromium keeps that finger's pointer as
// down for good: a finger that later gets its number makes touch events and
// no pointer event, for the whole page, until the page is loaded anew. It
// is so with one finger that rests, with a frame that is moved to another
// parent, and with a frame that was hidden first; a mouse or a pen does not
// do it, and neither does an element that goes, in the frame or on the page
// (`tests/e2e/lost-fingers.spec.ts` has the browser alone, in three tests).
//
// So what holds such a frame is hidden where it is, and leaves when the
// finger is up. A lift can go unheard, when what the finger pressed left
// its document before: then the frame goes with the next finger that is the
// first one down, or with a touch that begins without its fingers. No clock
// takes it, as a finger can rest for long, and not the window's blur, which
// comes with fingers down. Where it must go at once, its pointers are let go
// first, which the browser takes as well: the page then hears their lift.

/** What holds a frame that waits for its fingers has this class. */
export const LEFT = "hotty-left";

/** What a frame that has left keeps to itself. */
const DEAF = [
  "pointerdown", "pointermove", "pointerup", "pointercancel", "pointerover", "pointerout", "pointerenter", "pointerleave",
  "gotpointercapture", "lostpointercapture", "touchstart", "touchmove", "touchend", "touchcancel",
  "mousedown", "mousemove", "mouseup", "click", "dblclick", "auxclick", "contextmenu", "wheel", "scroll", "scrollend",
  "keydown", "keyup", "input", "beforeinput", "change", "focus", "blur", "focusin", "focusout", "selectionchange",
];

/** How these listen: first, and never in the way of a scroll, on a page
 * that is the embedder's. None of them prevents anything. */
const HEAR = { capture: true, passive: true };

interface Held {
  frame: HTMLIFrameElement;
  /** Its touch pointers that are down, and what each pressed. */
  pointers: Map<number, Element>;
  /** Its touches that are down. */
  touches: Set<number>;
  /** It has left: nothing of it is heard. */
  left: boolean;
}

export class Leaving {
  /** The frames with a finger down. */
  private readonly down = new Set<Held>();
  /** What waits, hidden, for the fingers in its frames. */
  private readonly waiting = new Set<HTMLElement>();
  private abort: AbortController | null = null;

  /** Follows the fingers in `frame`, which a surface is about to listen in. */
  watch(frame: HTMLIFrameElement) {
    const win = frame.contentWindow;
    if (!win) return;
    this.page(frame.ownerDocument.defaultView!);
    const h: Held = { frame, pointers: new Map(), touches: new Set(), left: false };
    // On the window, in capture: these hear before the surface's own. A
    // frame gets one listener, and the rest with its first finger: most
    // frames are never touched.
    const on = <E extends Event>(type: string, heard: (e: E) => void) => win.addEventListener(type, heard as EventListener, HEAR);
    const up = (e: PointerEvent) => {
      if (h.pointers.delete(e.pointerId)) this.lifted(h);
    };
    const end = (e: TouchEvent) => {
      for (const t of Array.from(e.changedTouches)) h.touches.delete(t.identifier);
      this.lifted(h);
    };
    let touched = false;
    on<PointerEvent>("pointerdown", (e) => {
      if (e.pointerType !== "touch") return;
      if (e.isPrimary) this.first();
      h.pointers.set(e.pointerId, e.target as Element);
      this.down.add(h);
      if (touched) return;
      touched = true;
      on("pointerup", up);
      on("pointercancel", up);
      // This finger's own touchstart comes after its pointerdown.
      on<TouchEvent>("touchstart", (e) => {
        this.listed(e);
        for (const t of Array.from(e.changedTouches)) h.touches.add(t.identifier);
        this.down.add(h);
      });
      on("touchend", end);
      on("touchcancel", end);
    });
  }

  /** Takes `el` out of the document: now, or hidden until the fingers that
   * began in its frames are up. */
  out(el: HTMLElement) {
    let held = false;
    for (const h of this.down) {
      if (!el.contains(h.frame)) continue;
      held = true;
      this.deafen(h);
    }
    if (!held) return void el.remove();
    // Not moved, which would load its frames anew. Without a box, a frame's
    // document has no style, layout, paint or animation to pay for.
    el.style.display = "none";
    el.className = LEFT;
    delete el.dataset.surface;
    this.waiting.add(el);
  }

  /** Takes `el` out at once, with what waits in it: the page wants it back. */
  now(el: HTMLElement) {
    for (const h of this.down) {
      if (!el.contains(h.frame)) continue;
      h.left = true;
      this.release(h);
      this.down.delete(h);
    }
    for (const w of this.waiting) if (el.contains(w)) this.waiting.delete(w);
    el.remove();
  }

  /** Nothing waits any more, and the page is not listened to. */
  dispose() {
    for (const w of [...this.waiting]) this.now(w);
    this.abort?.abort();
    this.abort = null;
  }

  /** The frame has left: after what `watch` hears, nothing in it hears. */
  private deafen(h: Held) {
    if (h.left) return;
    h.left = true;
    for (const type of DEAF) h.frame.contentWindow?.addEventListener(type, (e) => e.stopImmediatePropagation(), HEAR);
  }

  private page(win: Window) {
    if (this.abort) return;
    this.abort = new AbortController();
    const opts = { ...HEAR, signal: this.abort.signal };
    win.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "touch" && e.isPrimary) this.first();
    }, opts);
    win.addEventListener("touchstart", (e) => this.listed(e), opts);
  }

  /** A finger is the first one down: every pointer before it is over,
   * heard or not. What goes for it lets its pointers go all the same. */
  private first() {
    for (const h of this.down) this.release(h);
    this.down.clear();
    this.settle();
  }

  /** A touch begins: a finger that its list does not hold is up. */
  private listed(e: TouchEvent) {
    if (!this.down.size) return;
    const there = new Set(Array.from(e.touches, (t) => t.identifier));
    for (const h of [...this.down]) {
      let gone = false;
      for (const id of [...h.touches]) if (!there.has(id)) gone = h.touches.delete(id);
      if (!gone) continue;
      if (!h.touches.size) this.release(h);
      this.lifted(h);
    }
  }

  private lifted(h: Held) {
    if (h.pointers.size || h.touches.size) return;
    this.down.delete(h);
    this.settle();
  }

  /** What waited for fingers that are up now goes. */
  private settle() {
    for (const el of [...this.waiting]) {
      let held = false;
      for (const h of this.down) held ||= el.contains(h.frame);
      if (held) continue;
      this.waiting.delete(el);
      el.remove();
    }
  }

  /** Forgets a frame's fingers, and lets go of the pointers of one that
   * has left, so that it can go under them. */
  private release(h: Held) {
    for (const [id, el] of h.left ? h.pointers : []) {
      try {
        el.releasePointerCapture(id);
      } catch {
        // The pointer is over, and nobody said so.
      }
    }
    h.pointers.clear();
    h.touches.clear();
  }
}
