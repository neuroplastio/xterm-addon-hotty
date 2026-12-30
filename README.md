# xterm-addon-hotty: hotty for xterm.js

A [hotty](https://github.com/neuroplastio/hotty) host as an addon for
xterm.js, where the **browser is the engine**. Every surface is a real
document in a sandboxed iframe. It shares no code with hotty-blitz, the
other implementation, and passes the same conformance vectors. The hotty
repository's example programs run unchanged in a browser tab.

On **Safari and iOS/iPadOS browsers (WebKit)**, WebKit suppresses parent-attached
event listeners on a document inside an iframe sandboxed without `allow-scripts`
([WebKit bug 218086](https://bugs.webkit.org/show_bug.cgi?id=218086)). The addon
probes its first surface frame once and adds `allow-scripts` only on engines that
exhibit the bug; the sanitizer and the iframe's parser-inserted
`script-src 'none'` CSP remain as two independent script barriers (see Security).

```
npm install @neuroplastio/xterm-addon-hotty @xterm/xterm
```

The package is an ES module with its TypeScript declarations, for xterm.js
6, and has no dependencies. A release also installs from git by its tag
(`github:neuroplastio/xterm-addon-hotty#v0.8.0`), and a commit not yet
released by its hash (`#<commit>`): npm builds it as it installs it
(`prepare`).

It implements hotty 0.13 and speaks 0.12 and 0.11 as well (SPEC §15, HOST.md
§5). A query lists the program's versions (`a=q:n=1:v=0.11,0.12,0.13`, SPEC §4), and
gets the highest shared version's capabilities (`v`, `cellcss`, `scale`,
`scheme`, `mod`, `features`, `limits`, `net`, `edit`, `host`, `version`).
A query sharing none gets `EVERSION`, with detail `0.11,0.12,0.13`, so the
program falls back to text. The session speaks the version last answered
until RIS ends it. Motion stages, cells surfaces, variable ink, a pan's
gain and input zones (below) need a query answered in 0.13. A 0.11 session has no local feedback (below): no
`translation`, `velocity` or `origin`, no view margin, and a gesture's turn
is `angle` rather than `rotation` (HOST.md §5).
A query (`a=q` or `a=hit`) is always answered unless `q` says otherwise;
other commands are quiet unless they carry `n` or `q=0`.

0.13.x speaks hotty 0.13, 0.12 and 0.11; the patch number is this repository's own.

```ts
import { Terminal } from "@xterm/xterm";
import { HottyAddon } from "@neuroplastio/xterm-addon-hotty";

const term = new Terminal({
  // Optional: key releases for programs that need them (games), SPEC §10.3.
  vtExtensions: { kittyKeyboard: true },
});
term.loadAddon(new HottyAddon());
term.open(element);
// term.onData → your pty, as usual: replies and events travel that way too.
```

### Links and the network

A surface fetches nothing from the network unless the page grants it, and
the document asks for it (SPEC §7.2):

```ts
new HottyAddon({
  // The host's half of the network policy: directive → origins, or "https:".
  network: { "img-src": ["https://example.com"] },
});
```

- A document asks with `<meta name="hotty-network" content="img-src
  https://example.com">` and gets what both allow; its `<base href>` sets
  its base URL, so relative images and links resolve (§7.3). The capability
  reply reports the grant as `net`.
- **Links** show, hover and copy as the links they are. A click is a
  `click` event for the program, with `href` (the program's value) and
  `url` (resolved), whether the link has an `id` or not. The addon never
  opens one itself (§9). The context menu's own "open in new tab" and "copy
  link" work as on any page.
- **Hyperlinks**, links with `target="_blank"` and a `url`, are the
  terminal's, as OSC 8 links are (§9). One without a `url` (a relative
  `href` with no base, say) is the program's, as any other link. They go where xterm.js sends an OSC 8 link: the
  terminal's `linkHandler` (`activate`, `hover`, `leave`, with the link's
  cells as the range), or xterm.js's confirm-then-open default. Only
  `http` and `https` go through, unless the handler sets
  `allowNonHttpProtocols`. The program hears nothing of them.
- The page's own CSP must allow the granted origins too (below).

### The font hosts ship

hotty hosts ship two families. AdwaitaMono Nerd Font Propo (Regular, Bold,
Italic and Bold Italic) is there so that Nerd Font icons and symbols draw
without an installed font, and italic is the font's own rather than Regular
slanted. IBM Plex Sans at 400, 500 and 600 is for the documents that name it:
hotty-surf's kit draws its Compact and Roomy densities in it, and on a machine
without Plex they would fall back to another sans. Neither is in the spec: a
document can't count on them on another host. The package carries both in
`fonts/` (the same three Plex files hotty-blitz ships, so one directory can
serve both); serve that directory and name it:

```ts
new HottyAddon({ fonts: "/static/xterm-addon-hotty/fonts/" });
```

- The URL resolves against the page. Each surface's CSP allows that
  directory for fonts, and the page's own CSP must too (below).
- The font goes into the host stylesheet's `--hotty-font` (SPEC §8): the
  terminal's `fontFamily`, then ours, then `monospace`. What the terminal's
  font lacks draws from it. A document's own `font-family: monospace`
  stays the browser's.
- Plex Sans is not in `--hotty-font` or the terminal's stack: it is for a
  document that names it (`font-family: "IBM Plex Sans", sans-serif`), and
  then it draws in the web font whatever the system has.
- The browser fetches a face (about 1.35 MB for AdwaitaMono, about 65 KB for
  each Plex weight) the first time a surface draws text in it, once for every
  surface, and caches it as any other file.
- Serve the fonts with a long cache life, for example
  `Cache-Control: public, max-age=31536000, immutable`, under a path that
  changes with their version. Every surface is a document of its own. With
  such a header they share one copy in memory; with `no-cache` or no cache
  header each keeps its own, several megabytes, for as long as it lives.
- Without the option, surfaces use the terminal's fonts and `monospace`.

## Local feedback

On a surface placed with `pace=1` in a 0.12 or later session, the addon shows drags,
gestures, coasts and wheel moves itself until the program answers
([SPEC §9.11](https://github.com/neuroplastio/hotty/blob/main/SPEC.md#911-local-feedback)); `features` lists `feedback`.

- **A document says** where a drag's release settles (`data-release`:
  `stay`, `coast`, `coast(fast)`, `return`, `grid(n)`, `dismiss(…)`,
  `snap(…)`), what bounds a scale (`data-zoom`, with `bounce` and
  `snap(…)`), that the wheel moves an element (`data-wheel="move"`, or
  `"move hold"` to hold its moves until `wheelend` is answered), that a
  drag draws a stroke (`data-ink`), and how far ahead `view` reports
  (`data-view-margin`).
- **In a 0.13 session** `data-ink="variable"` draws each part of the stroke
  as wide as the pen presses there, or as the pointer is slow without a pen,
  and `data-pan-gain` (0.1 to 10) says how far a touchpad's pan of an
  element with `data-wheel="move"` goes, its `dx` and `dy` reported so.
- **The addon writes** `--hotty-translate-x`, `--hotty-translate-y`,
  `--hotty-scale`, `--hotty-rotate`, `--hotty-origin-x` and
  `--hotty-origin-y` on the element, with `data-hotty-moving` while it moves
  and `aria-busy` while it waits. The program's document sees none of it.
- **The program hears** `translation`, `velocity`, `origin`, `offset` and
  `to` on the events that end a move, and `wheelend`, `coastcancel` and
  `aim`.

`:active` is the browser's own: it lasts to the release, a drag cut short
included.

## Motion stages

In a 0.13 session a program can hand the addon its views and where each
gesture takes them ([SPEC §5.6, §9.12](https://github.com/neuroplastio/hotty/blob/main/SPEC.md#56-motion-stages-and-native-cells)):
the addon moves them itself, under the hand, and tells the program once the
user has chosen. `features` lists `motion`, and `cells` while xterm.js draws
with its DOM renderer: the WebGL renderer's cells can't be copied, and its
pages get the program's fallback.

- **A source** (`a=doc` with `source`) is a surface in the stage, drawn with
  a CSS transform, `inert`, and never laid out again for its size on it. A
  second view of one source is a second iframe with the same document, the
  same sandbox and the same deltas. There are at most `maxSurfaces` of those,
  and a view past them isn't drawn.
- **Live cells** (`a=cells`) are a hole in the stage, over which xterm.js
  has the pointer as anywhere. While a gesture or a move is under way, the
  stage shows a copy of the rows as they were painted, and the terminal goes
  on underneath.
- **The wheel over a stage** is the stage's, but over live cells the
  terminal's. Ctrl and the wheel, as a touchpad's pinch comes, is the
  stage's over live cells too where the plan has a camera or a `reveal`.
- **`prefers-reduced-motion`** has each move done at once.
- **For the page**: `addon.cancelMotion()` takes a gesture or a move under
  way back to the plan's own views, as a page's Back wants: where a pointer
  held the camera, the program hears that it rests with `cut`, as for a
  pointer the browser cancels. `addon.motionCamera` is where the user has
  the camera now, which the last `camera` event may be behind.

[`examples/pod-canvas`](examples/pod-canvas/README.md) puts a stage's visits
in the browser's history, from Go in WebAssembly.

## Try it

Clone [neuroplastio/hotty](https://github.com/neuroplastio/hotty) next to
this repository (or set `HOTTY_DIR`), then:

```
npm ci && npm run build
python3 serve.py --examples      # /?run=card, /?run=dash, /?run=form, /?run=grid, /?run=bubbros
python3 serve.py -- python3 ../hotty/examples/dash.py   # any program, at /
```

`serve.py` is the test bridge: an HTTP server for `dist/` and a WebSocket to a
pty. It uses the standard library only, and listens on 127.0.0.1 because it
runs programs for whoever connects.

## How it works

| piece | file | what it does |
| --- | --- | --- |
| wire | `src/wire.ts` | OSC 7279 control parsing, chunk reassembly, base64, zlib through `DecompressionStream`, and reply encoding |
| bodies | `src/msgpack.ts` | SPEC §3.3: replies' and events' bodies as msgpack maps, each field as its type; a float field (`scale`, `cellcss`'s `w` and `h`) goes in a `Float`, even when whole. A field with nothing is left out, never nil, and a map is a plain object, keyed by strings, each written once |
| addon | `src/addon.ts` | OSC handler, replies through `term.input(…, false)`, placement, synchronized output, RIS, the alternate screen, zoom and theme, and keys a surface does not use, through xterm.js's own keyboard handling |
| surface | `src/surface.ts` | one sandboxed iframe per surface; events, focus and key routing |
| keys | `src/keys.ts` | SPEC §10.2, §10.4: key names, the keys in what the terminal sends, keymaps (`data-keys` and `data-keys-inner`), the `prefix` action, and the actions on a field's text |
| deltas | `src/delta.ts` | SPEC §6, §6.1: a delta body checked whole, then its ops and morph; a failure names the first failing op (`i`) |
| fields | `src/field.ts` | SPEC §6.4: an `a=field` body checked as far as it can be without the control, and positions between bytes of UTF-8 and the DOM's code units, an end inside a grapheme cluster moved to its start (`Intl.Segmenter`) |
| menus | `src/menu.ts` | SPEC §10.7: reading a program's `a=menu` body, the level a sequence reaches, and the entries a page's own palette lists |
| touch | `src/touch.ts` | SPEC §9, §9.1, §9.6: a finger's drag as wheel events and its fling, a tap, a drag a surface claims, and reading the areas a program names in the cells |
| zones | `src/zones.ts` | SPEC §9.13: reading `a=zones`, the zone that takes an input at a cell, and the swipe and gesture events a zone is sent |
| reveal and view | `src/view.ts` | SPEC §6.1, §9.5: the boxes that hold an element, scrolling it into view in them, and whether some of it is shown |
| resources | `src/resources.ts`, `src/resolver.ts` | `cid:` as `blob:` URLs; sanitizing everything before it reaches a live document |
| motion | `src/plan.ts`, `src/stage.ts` | SPEC §5.6, §9.12: a plan checked whole, then its views drawn, moved and picked, the gestures that scrub them, and the cells frozen while they move |
| host stylesheet | `src/hostcss.ts` | §8 from `term.options` (theme, font, cell size), in a cascade layer: the palette, `--hotty-accent`, and controls, their focus ring, links and selection in the terminal's colours; a focused container has no ring, not even the browser's |

- **Placement.** On the normal buffer a surface hangs from a marker, which is
  public API (decorations need `allowProposedApi`). It scrolls with the text,
  stays visible while any of its rows is, and dies when its line leaves the
  scrollback. On the alternate buffer, where markers do not work, it sits on
  fixed cells and dies with the screen. The iframe never
  moves in the DOM, since that would reload it; only its box moves.
- **Windows and hiding** (SPEC §5.2, §5.4). The iframe keeps the surface's
  whole size inside a box the size of the window, offset by the window's
  corner, so a new window moves the iframe and lays nothing out. A hidden
  surface's box is `display: none`: its document stays, and the browser
  skips its style, layout and paint until it is placed again.
- **A transparent document shows the cells beneath it.** The frame's
  colour scheme is the document's (the theme's, as the host stylesheet
  declares it): were they to differ, the browser would paint the frame an
  opaque canvas.
- **Stacking** (SPEC §5.2). A placement's `z` is its box's `z-index`, and
  the boxes stand in the layer in the order their surfaces were created,
  so overlapping placements stack as the spec says, and the browser gives
  the pointer to the topmost.
- **The keyboard** (SPEC §10.1). A click takes it only by focusing an
  element that takes focus: an `input`, `select`, `textarea` or `button`, a
  link with an `href` that is not a hyperlink, a details' first `summary`,
  an editing host, or a `tabindex` of 0 or more (a `label` counts as its
  control). A click on anything else, a hyperlink included, sends no
  `focus`, and on a surface that had the keyboard it sends `blur`. The browser focuses the frame on any click; once the press
  is done, the addon gives that focus back to the terminal, so text
  selection works as usual. A right click leaves focus where the browser
  put it, so the context menu's Copy copies the surface's selection.
- **Keeping the keyboard** (`keep=1` on a placement, SPEC §5.2, §10.1; a
  query answered in 0.13 lists `keep`). While a text field or an editing
  host in such a surface has the focus, a finger's or a pen's press
  elsewhere moves no focus, commits nothing and sends no `blur`: on the cells, on
  another surface, on a stage, or in the surface itself on what takes no
  focus. A button, a link, a `summary`, a checkbox, a radio button and an
  element with only a `tabindex` do what a click on them does without the
  focus; another text field, a `select` or a slider takes it as ever. The
  press is otherwise what it is, a mouse report or a `click`. So a phone's
  on-screen keyboard stays as it is, up or put away.
  - The browser's default for the press's `mousedown` is what would move
    the focus, and that is prevented: in a surface, and on the cells,
    where xterm.js's own focusing of its textarea is held off for that
    press too.
  - A mouse's press takes the keyboard as without `keep`.
  - A label is its control: a press on a checkbox's label ticks it. The
    label's own click is prevented, which would focus the control, and
    the control is clicked in its place.
  - `a=blur` moves the browser's focus from the control straight to the
    terminal's textarea, with no moment in which no field has it: a
    phone's keyboard would close in such a moment.
- **A text field's keys** (SPEC §10.2, §10.4) are the program's keymap.
  A key that types no text (not a character, or a character with `ctrl`
  or `super`) is offered first as pressed, named from the DOM's event by
  its physical key (`code`: `ctrl+key_w`) and the character it types
  (`key`: `ctrl+w`), the physical one looked up first, before xterm.js
  translates it: on a Mac, Option+Left is `alt+arrow_left`, not the ESC b
  the program would read. A modifier tapped on its own is named on its
  release (`shift_left`, `shift`), which matters to a key bound to
  `prefix`. Otherwise the key goes through xterm.js's
  keyboard handling, with what it would send the program kept back, and
  is named from that, so a field sees the key the program would read, in
  the encoding the program enabled. The field's keymap starts from the default, reads its ancestors'
  `data-keys-inner` from the root down, and reads its own `data-keys` last.
  The resulting binding decides: an action, which the addon does itself on the field's
  text with the editing commands, so the browser sends `input` and
  `change` as for typing; a character, which the browser types; or the
  program's, which gets what xterm.js encoded. Details:
  - Enter that submits, in an `input`, is the browser's own: it commits
    the field (`change`, in a form or not) and then submits its form, if
    it is in one. Another key bound to `submit`, or Enter bound to it in a
    textarea, does the same: the addon commits the field, then submits
    through the form's default button, or the form. A field committed so
    sends no second `change` as focus leaves it.
  - A textarea's rows are as it wraps them: a hidden copy of its text,
    with the same width and font, measures where each position is.
  - An email or number field, whose caret the browser keeps to itself, is
    `text` while focused (inspection still reports its type, and
    `inputmode` keeps the on-screen keyboard), and a number field types
    only what a number holds. CSS that selects on `[type=email]` or
    `[type=number]` does not match it while it is focused.
  - An editing host's actions use the selection's moves, a character at a
    time where the words and lines need to see the text.
- **Tab and default** (hotty 0.8, SPEC §10.2). A text field may give Tab
  to the program with `tab=program`; Shift+Tab
  still moves focus back and Escape still reaches the program. A binding to
  `default` stops a farther binding of that key: a field uses the host's
  default keymap or types the character, and other elements use the browser's
  own action, then scrolling, then ordinary terminal input. `tab=default`
  restores focus traversal inside a container that gives Tab to the program.
- **Keys for the program** (SPEC §10.2). The focused element reads its
  ancestors' `data-keys-inner` and its own `data-keys`. With nothing
  focused, the surface reads the root's and body's `data-keys-inner`, then
  the body's `data-keys`. Fields accept editing actions. Other elements
  accept scroll actions. An element keeps the keys it uses unless its own
  keymap gives them to the program. A `program` or `prefix` key reaches
  the program as a command if the program took that edit shortcut (§10.6),
  or as xterm.js input otherwise.
- **Focus fixup** (SPEC §10.1). If the focused element disappears or
  stops taking focus, the surface keeps the keyboard. An edited control
  that stays in the document commits with `change`. With nothing focused,
  Tab and Shift+Tab start at the first and last focusable element.
- **Scrolling keys** (SPEC §10.2). Outside a text field, a key the focused
  element does not use and its keymap binds to a scroll action
  (`scroll-down`, `scroll-page-up`, `scroll-half-page-down`, `scroll-end`,
  …) scrolls, along an axis the document asked for: the nearest box from
  the element outward that can still move that way, as a wheel goes, up to
  the root and never the terminal; with nowhere to go, it does nothing and
  the program hears nothing. The addon scrolls as Chromium's keys do: 40
  CSS pixels for a line, 87.5% of the box for a page, half of it for a half
  page, and to the end for `scroll-start` and `scroll-end`. Along an axis
  the document did not ask for, the key goes on as if unbound. A text
  field's keymap leaves scroll actions out, so a field inside a box that
  scrolls with `j` still types `j`.
- **Scroll ops** (hotty 0.8, SPEC §6.1). A delta's `scroll` op takes the
  same step through `scrollBox`, starting from `t` or the root where it is
  empty. CSS smooth scrolling keeps a destination per box so counted ops
  and rapid keys accumulate; the browser still chooses the snap position.
  It takes no focus, moves nothing beyond the root, and sends no
  event of its own; `view` reports once the scroll comes to rest. An
  unplaced surface, or an axis its document did not request, moves nothing.
- **Selects** (SPEC §10.2) are the browser's own: its keys pick, each pick
  is heard at once (`input` with `data-on~=input`, then `change`, one
  `rev` for both), and its
  native list opens past the surface. While the list is open it has every
  key: Chromium's keeps them from the document, and where one reaches it
  (`:open`), the addon leaves it to the list.
- **Drags** (SPEC §9.1). A mouse's or a
  pen's primary press on an element with `drag` in its `data-on` and an id
  reports `dragstart`, then `drag` each time the element under the pointer
  changes (each cell while there is none), then `dragend`, with the
  surface's cell and the keys held. The frame's root element captures the
  pointer (`setPointerCapture`) until the release, so the moves keep coming
  over the cells, other surfaces and outside the page, and none reach
  xterm.js's mouse reporting; the root is never replaced, so deltas do not
  lose the capture. The browser clicks the root on a captured release, so
  the drag reports the click itself when it ends where it began. The host
  stylesheet makes the elements that opt in unselectable, important in its
  layer, whatever the document's CSS.

  A touch drags such an element only where its `touch-action` allows no
  pan along the touch's first move past 8 px (the larger delta; a tie is a
  pan where the value allows a pan along either axis, and a drag where it
  allows none). The value is the element's own, met with its ancestors' up to the
  nearest one that scrolls, both included, as Pointer Events have it; the
  host's own `touch-action` on the root (below) is not the document's. The
  touch then reports `press` and `dragstart` at the cell where it began,
  and drags from there as a mouse does; the lift reports `dragend`, and the
  click where it began. A long press, or Alt held at the touch, never
  drags. Any other touch pans as below.

  With `hold` in the element's `data-drag`, a long press drags it too
  (SPEC §9.1): held within the 8 px slop for 500 ms, or until the
  browser's own long press if that comes first, the touch reports `press`
  and `dragstart` and is the drag's to its lift, which is no click. The
  long press is then no `contextmenu`, unless an element with
  `contextmenu` is nearer the touched one. A lone finger's only, as every
  long press here; before it, the touch pans or drags as above. A 0.11
  session reads no `data-drag`.

  Each finger is decided on its own, while every other finger down drags
  or is still undecided (hotty 0.10, SPEC §9.1): it taps, long-presses or
  drags, and never pans. Each touch drag's events carry `finger`, the
  lowest number no finger down holds (`0` for the first). A finger beside
  others that lifts before the slop is a tap: a press and a click of what
  it touched, which the addon makes, since the browser makes none. Once a
  finger pans, a second one ends what the first began, and nothing more is
  heard until every finger lifts. A `dragend` that no lift made (a second
  finger, a gesture, a new document) has `cut: true` and no target.

  An element that also has `data-steps="<x> [<y>]"` (whole numbers up to
  2^53 − 1, 0 for none along that axis) says where in it the pointer is:
  every event of a drag of it carries `x` and `y`, the pointer's step
  along its border box (`getBoundingClientRect`, as it is at each move),
  rounded to the nearest and clamped to 0 and the count, wherever the
  pointer or the finger is.
  A `drag` also goes out each time the step changes. The counts are read
  when the drag starts; once the element has left the document, the step
  stays as it last was, as it does in a `dragend` that ends a drag early.
  The capabilities report `steps: true`.

  With `path` in its `data-on` too (hotty 0.11, SPEC §9.1), each `drag`
  and the `dragend` carry `pts`, every point since the event before as
  `[x, y, ms]`: the steps (0 on an axis without), and the whole
  milliseconds since the press on the browser's event clock
  (`timeStamp`). A mouse's or a pen's move gives each point the browser
  coalesced into it (`getCoalescedEvents`), a finger's each `touchmove`.
  A release where the pointer moved since the last point adds it, so the
  last point is the event's `x` and `y`. A pen's points carry `pressure`,
  one float each.
- **Steps on clicks** (hotty 0.11, SPEC §9). A pointer's `click`, `press`,
  `auxclick` and `contextmenu` on an element with `data-steps` carry `x`
  and `y`, the pointer's step in it, measured as a drag's are: a press's
  and a context menu's where the button went down, a click's and an
  auxclick's where it came up. The keyboard's carry none.
- **Hover** (SPEC §9.4, `v=1` on `a=place`; `features` lists `hover`).
  On each move of a mouse or a pen with no button held, the window that
  takes the pointer (as for `passthrough`, below) hears `hover` when the
  nearest element with an id under it differs from what the program last
  heard, and the window it left hears `out` first. It loses the pointer to
  the cells, another window, a part that lets it through, the page outside
  the terminal, or a press with Alt. From a press on a surface to its
  release no window hears any; after the release's own events, the
  window pressed reports where the pointer is. `v` holds across
  placements until `v=0`, and turned on starts from out; a hidden or
  detached surface sends none and goes on from what the program heard.
- **Move** (hotty 0.11, SPEC §9.4). Over an element with `move` in its
  `data-on` and an id, or one inside it, with no button held, each move
  of a mouse or a pen sends `move` with the cell, the keys held, the kind
  of pointer and, with `data-steps`, the step. A modifier key down or up
  sends it again with the new keys. Leaving the element (onto another, the
  cells, another window or out of the terminal), or a press, sends `move`
  with `out`. It needs no `v`. The browser sends at most one `pointermove`
  a frame, and so one `move`.
- **Gestures** (hotty 0.10, SPEC §9). Two fingers that touch inside an
  element with `gesture` in its `data-on` and an id, once one moves past
  the slop, are a gesture: `gesturestart`, `gesture` at most once a frame,
  and `gestureend`, with `scale` (the first two fingers' spread over the
  spread at the start), `rotation` (their turn since the start, in degrees,
  clockwise), `fingers`, and the cell of the fingers' centre (with
  `data-steps`, its `x` and `y`). A first finger's drag ends first, with
  `cut`. A second finger that lifts before the slop is a tap. A third
  joins, and one that lifts leaves, with `scale` and `rotation` going on from
  where they were.
- **The wheel for an element** (hotty 0.10, SPEC §9). Over an element with
  `wheel` in its `data-on` and an id, nothing scrolls, Ctrl and the wheel
  included: the program hears `wheel` with the CSS pixels it would have
  scrolled (`dx`, `dy`: lines as the cell's height, pages as the element's),
  summed and sent at most once a frame, the pointer's cell and step, the
  keys held, and `precise`, whether the device scrolls by pixels (a
  touchpad) or by a wheel's notches. The browser does not say which, so
  the addon guesses as pages do: lines are notches; a move across, or a
  `wheelDeltaY` that is no multiple of 120, is a touchpad. A gesture keeps
  its first guess to its end.
- **A touchpad's pinch** reaches a page as Ctrl and the wheel, so in the
  browser it is never a gesture. Over an element with `wheel`, it is a
  `wheel` with `ctrl` in `mods`: a canvas zooms on it. Anywhere else,
  Ctrl and the wheel are the browser's, its page zoom. A touchscreen's two
  fingers are a gesture as above.
- **A bounce and a coast** (SPEC §5.3). A finger's pan coasts on after a
  fling, slowing as it goes. Nothing bounces at an edge.
- **The kind of pointer** (hotty 0.10, SPEC §9). A `click`, `press`,
  `contextmenu`, `dragstart`, `gesturestart` and `wheel` carry `pointer`:
  `"mouse"`, `"pen"` or `"touch"`, as the browser's `pointerType` names
  it; none from the keyboard. Once the program has queried, the terminal's
  `pointer` event tells it the kind whenever a press, a touch or a scroll,
  over the cells or a surface, comes from another kind than the last, and
  before what that input sends. A move alone counts for nothing. The CSS
  media features (`pointer`, `hover`, and their `any-`) are the browser's
  own.
- **Presses** (SPEC §5.2, §9: `p=1` on `a=place`). Every primary press of a
  mouse or a pen in the window reports `press` on its pointerdown, before
  the drag and the focus it causes; a tap reports it on the mousedown the
  browser makes for it, and a touch that drags when it becomes a drag. A
  touch that pans presses nothing. A press on a hyperlink is the terminal's.
- **Context menus and other buttons** (SPEC §9, §9.1, §9.2). An element
  with `contextmenu` receives the platform's menu gesture, including a
  touch held still for 500 ms and the menu key when that key would reach
  the program. An element with `aux` receives an `auxclick` when the
  pointer releases the middle, back or forward button over it.
  `rightbutton` takes the mouse's secondary button the same way. The
  nearest `contextmenu` or `rightbutton` decides which takes a secondary
  press. When the same element has `drag`, movement past the drag
  threshold starts a drag with `button` in `dragstart`. Back and forward
  are handled in Chromium, where native cancellation is verified. On
  Linux, a middle press on a text field uses the browser's primary
  selection unless the field itself opts into `aux`.
- **Hit** (hotty 0.8, SPEC §9.7). `a=hit:s:c:r` answers as a query,
  with `{t, tx, ty}` for what a drag would name at that cell's centre.
  It uses the surface's own document beneath anything drawn above it,
  `elementFromPoint`, the drag target walk and the drop target's steps.
  Outside its window, hidden or not placed, it answers an empty map; it
  changes no focus or hover and sends no event.
- **Session resources** (SPEC §7.1, §12). Each addon has its own store.
  RIS ends the session: resources and their blob URLs, quota usage and
  unfinished messages are cleared, so the next session cannot resolve
  the old names. Disposing the addon clears them too.
- **Reduced motion** (SPEC §8, HOST.md §4). The browser already applies
  `prefers-reduced-motion` to every surface iframe and updates their CSS
  when the preference changes. The addon needs no forwarding code;
  `hostcss.spec.ts` checks both settings and live changes in both browsers.
- **Resources** (SPEC §7.1). Resending identical bytes with the same id
  and type keeps the current blob URL, including for animated images.
  Only a `text/css` resource applies as a stylesheet. The type comparison
  for stylesheets ignores case and parameters.
- **Fit** (SPEC §5.2, §9: `f=1` on `a=place`). The program hears `fit`
  with the rows the document needs at the placement's width whenever they
  differ from the rows it heard last, starting from the placement's own;
  the placement keeps its size. The rows are measured as for `r=auto`: the
  frame is laid out at that width and 1px high, then restored in the same
  task. A check waits for the next frame, so a frame sends one `fit` at
  most, with the rows it draws. Each of these asks for a check:
  - a document or a delta;
  - a resource arriving or changing;
  - the host stylesheet changing (cell size, font);
  - an image, a stylesheet or a font loading, whether a `cid:` resource or
    one from the network;
  - the root's or the body's box changing size (a `<details>` the user
    opens, say).

  A surface out of view checks once it is shown again. A check lays the
  document out a second time, so only placements with `f=1` pay for it.
- **Presses with Alt** (SPEC §9.2) are the program's. The frame cancels the
  press's mousedown (no focus, selection, drag or hyperlink), reports
  nothing, and captures the pointer on its root until the release; the
  addon replays the press on xterm.js's screen and the moves and release on
  its document, where xterm.js listens, as it replays wheels: a mouse report
  with Alt, or with reporting off, xterm.js's rectangular selection. A
  surface that had the keyboard gives it back first (`blur`). The browser's
  click on the release is not the surface's. Firefox drops the pressed
  element's `:hover` only at the next move.
- **Detached surfaces** (SPEC §5.5: `a=detach`, or `d=1` on `a=doc`) send no
  events and never take the keyboard. Their `input`, `select`, `textarea`
  and `button` elements carry a `disabled` of the addon's own, which
  inspection and morphs do not see, and which a delta cannot remove. Hover,
  selection, `<details>` and hyperlinks work as before. Only a hyperlink
  shows the hand, whatever the document's `cursor`; other links show the
  text pointer.
- **The browser's keys stay the browser's** (the `browserKeys` option):
  - reload (F5, and Ctrl or Cmd with R);
  - zoom (Ctrl or Cmd with +, − or 0);
  - full screen (F11);
  - the developer tools (F12, and Ctrl+Shift with I, J or C);
  - on a Mac, everything with Cmd.

  Neither the terminal nor a surface holding the keyboard sends them to the
  program, and the browser acts on them. A terminal cannot know which keys
  a program binds, so these are the browser's own. The addon installs
  xterm.js's custom key handler for this, so a page passes its own list
  here, not to xterm.js. The default is exported, so a page can add keys
  of its own:

  ```ts
  import { HottyAddon, browserKeys } from "@neuroplastio/xterm-addon-hotty";

  new HottyAddon({ browserKeys: (e) => browserKeys(e) || (e.ctrlKey && e.key === "k") });
  ```
- **Copying** (SPEC §10.2, §11): a surface's selection is copied by its
  keymap, `mod+c` by default (Cmd+C on a Mac, Ctrl+C elsewhere: `mod` is
  `super` or `ctrl`, the platform's, §10.4), and neither the surface nor the
  program hears the key. A document selection reads the default copy keys,
  `program` and `prefix` from the root's and body's `data-keys-inner`,
  and the body's own bindings. A focused field copies its
  selection, never a password field's. With nothing selected the key goes
  where it would: Ctrl+C interrupts. The cells' selection is copied by the
  `copyKeys` option (default: the exported `copyKeys`, Ctrl+C and Cmd+C;
  `() => false` turns it off). There is one selection: a press on the
  cells, or a selection made there, drops a surface's, and a press in a
  surface drops the others'. The browser's own Copy menu copies what is
  selected whatever the keymaps say.
- **Cutting, pasting and undo** (SPEC §10.2): in a surface's focused text
  field, by its keymap, Ctrl+X cuts (to `navigator.clipboard`), Ctrl+V is the browser's
  own paste (an `input` drops line breaks, as HTML's does), and Ctrl+Z,
  Ctrl+Shift+Z and Ctrl+Y undo and redo, each field with its own history,
  kept by the addon so that every browser groups edits as the spec does.
  A key a document binds to `paste` that the browser does not paste with
  reads `navigator.clipboard`. A cut with nothing selected, or in a password
  field, reaches the program. On a Mac, Cmd keys stay the browser's
  (`browserKeys`), its own cut, paste and undo.
- **Fields and revisions** (SPEC §6.4, §9, §10.2). Each control counts
  the user's changes from when it enters the document: each edit of a text
  field (an undo and a redo too), each toggle, check and pick. A radio
  group shares one count, and a morph keeps it. `input` and `change` carry
  it as `rev`; in a text field with `data-on~=caret`, `input` carries the
  selection too (`sel`, its anchor then its caret, in bytes of UTF-8), and
  each move of the user's sends `caret` with both, at most one a frame and
  before the field's other events. A field keeps its selection while it is
  not focused, `a=focus` gives it back, and the caret starts at the end of
  the value, as it goes there when a delta sets the value. `a=field`
  changes a control as the program says, focused or not, if `rev` is still
  the control's and no input method is composing in it; otherwise it is
  `ESTALE` with the control's `rev`, and checked whole first in the spec's
  order (`EDETACHED`, `ENOTARGET`, `EINVAL`, `ESTALE`). In a focused field
  its text goes in as a paste does (`execCommand("insertText")`), so the
  browser's undo and its commit on blur see one edit; the addon reports no
  `input` or `change` for it, and Enter or focus leaving a field that only
  `a=field` changed sends no `change`. It is one edit of the field's
  history, ending a run of typing. A value goes in as a script sets it
  (sanitized by the input's type), `checked` checks or unchecks (a radio
  button unchecks its group), and a select's value picks the first option
  with it, disabled or not.
- **Prefix** (SPEC §10.5): a key a keymap binds to `prefix` is the
  program's, and while it is on every key, Tab and Escape included, goes to
  the program. It ends when the program focuses (`a=focus`, with no `t` too)
  or blurs, when the surface loses the keyboard or is hidden, or on a press
  in the surface. The browser's own keys (`browserKeys`) stay the browser's.
- **The program's menu** (SPEC §10.7): `a=menu` with a body sets the
  program's menu, a tree of items (`key`, `label`, `name`, `enabled`,
  `items`) nested at most eight deep, and `a=menu` with none leaves it none;
  a body of another shape is `EINVAL`. The addon keeps one for each screen:
  leaving the alternate screen drops its menu, RIS both. `a=menu:show=1`
  shows the level its `seq` reaches (the items that have a key, each shown
  as myelin key names §6 shows it: `←` `→` `↑` `↓`, `⇥` and `⇧⇥`, and
  every other key as its canonical name) at the
  bottom right of the screen, on whole cells, for the cells and a surface
  alike; a menu sent meanwhile shows the same keys' level of the new one.
  `show=0`, Escape, a key the level does not list (typed to the cells or to
  a surface), another screen, or RIS hides it. `shownMenu()` returns the
  level shown (`{key, label, group, enabled}[]`, or null), for tests.
- **A pick, from the page's own palette** (SPEC §10.7): the addon draws no
  palette, since xterm.js has none and a host adds none for a program's
  menu. A page that has a command palette lists a program's actions in it
  and runs them. `menuItems()` returns the items of the active screen's
  menu that have a name, in the menu's order, each `{name, label, keys,
  enabled}` (the exported `MenuEntry`): `label` is its groups' labels and
  its own joined with `" › "` (`Leader › File › New file`; the name where it
  has no label), and `keys` the keys that reach it, space-separated, with
  `mod` read as the platform's, in myelin key names (`ctrl+x f n`; empty
  when no key does; `displayKey()` shows one as §6 does, with `←` for
  `arrow_left`).
  `pick(name)` runs one: `command` with `{name}` and no key, or for `copy`
  with text selected on the cells, the selection copied and nothing sent,
  and for `paste` the clipboard's text with it. It returns false, and
  sends nothing, for a disabled item, an unknown name, or no menu. Both
  follow the active screen and the last `a=menu`, so a page reads
  `menuItems()` each time its palette opens.
- **Touch in the cells** (SPEC §9.6): `a=touch` names cells of the screen
  where a finger drags, `{"areas": [{"c", "r", "w", "h", "drag"}]}`, kept
  per screen as `a=edit` is: leaving the alternate screen drops its areas,
  RIS both, and `a=touch` with no body leaves none. While the program reads
  the mouse (`term.modes.mouseTrackingMode` is not `none`) and the terminal
  shows the screen, not its scrollback, a touch that begins in an area
  without Alt, and whose first move past 8 px goes a way the area drags (the
  larger delta; a tie pans), is the mouse's primary button. The addon
  replays it on the cells as a mouse's press, moves and release, as it
  replays a press with Alt on a surface, so xterm.js reports them in the
  program's own mode and encoding, with Ctrl, Alt and Meta as held, never
  Shift (with a press, xterm.js would select instead). A tap there is a
  click, as on any cell; a long press never drags; a second finger, or a
  touch the browser loses, releases on the last cell. Areas do nothing with
  `touch: false`, with `scroll: "page"`, where the cells' touches are the
  browser's, or with xterm.js's `mouseEventsRequireAlt`. In Chromium, a
  touch that lands within about 10 px of a surface is the surface's: the
  browser's touch adjustment gives it to the frame.
- **A pen on the cells** while the program reads the mouse (as for areas,
  above) is the mouse's primary button wherever it presses: the addon
  replays its press, moves and release, so the program hears them even
  where the browser makes no mouse events of a pen's drag (iPadOS's Apple
  Pencil), and once where it does. It cancels the press's `pointerdown`,
  and a compatibility mouse event that still comes to the terminal, during
  the press or for 500 ms after unless a mouse presses first, goes nowhere.
  A cancelled pen, a lost capture, a move with the tip up, the page's focus
  or the mouse's reporting lost, or disposal releases on the last cell, as
  a finger in an area does. Shift selects, `mouseEventsRequireAlt` keeps a
  pen without Alt the page's, another button or a second pen is left alone,
  a pen on a surface is the surface's, and the touches WebKit sends beside
  a pen neither scroll nor drag an area nor swipe a zone.
- **Input over cells** (SPEC §9.13): in a 0.13 session the answer's
  `features` names `zones` (not with `scroll: "page"`), and `a=zones` then
  names rectangles of cells, `{"areas": [{"id", "c", "r", "w", "h",
  "swipe", "gesture", "wheel"}]}`, kept per screen. A list replaces the
  last whole; a bad one (an id twice or not `[A-Za-z0-9_-]{1,64}`, more
  than 256 zones, a zone that asks for nothing, a wheel mask outside
  1..15) is `EINVAL` and changes nothing. Zones work while the program
  reads the mouse, without `mouseEventsRequireAlt`, and the terminal shows
  the screen; their events go on the terminal's stream, unpaced, as
  `a=ev:e=<kind>:t=<id>`.
  - **swipe**: an unmodified finger that begins in the zone sends
    `swipestart` at zero, a `swipe` each frame it moves (CSS pixels from
    the press, signed, a return to zero included) and one `swipeend` at
    the lift, all with the cell it began in. It sends no mouse, scrolls
    nothing and is offered to no `onCellSwipe`. A modified finger, one
    outside every zone, and a touch area's drag keep their old paths.
  - **gesture**: two fingers that both land in the zone and move before
    either lifts send `gesturestart`, `gesture` and `gestureend` as SPEC
    §9.8, with the current centre's cell; a swipe the second finger grows
    from ends with `cut`. A surface element with `data-on` gesture keeps
    its own; elsewhere over a surface the zone beneath takes them.
  - **wheel**: a wheel or touchpad with exactly a listed mask of held
    modifiers (1 Shift, 2 Alt, 4 Ctrl, 8 Super) sends `wheel` as SPEC
    §9.9 instead of the terminal's report. A burst (each event within
    150 ms, the same modifiers and precision) stays with the zone it
    began in, even off it or over a stage opened under it. A zone that
    goes, or a cut, drains the rest of the burst to nowhere.

  A zone no longer asking, a screen change, losing mouse reporting or the
  page's focus, or a cancelled touch ends a swipe or gesture with `cut`;
  RIS ends it unsaid. A touchpad's swipe is not offered (`padswipe` is not
  in `features`).
- **Page swipes** (`onCellSwipe`) are deprecated: a program's swipe zone
  (above) is the protocol's way. They keep working through 0.13 for pages
  that have not moved, and a zone that takes a finger comes first.
  Set `onCellSwipe` on the addon to claim
  a finger drag in the cells outside the program's touch areas. After 8 CSS
  pixels of travel the callback gets a `CellSwipe` with `phase: "start"`,
  the starting screen cell (`col`, `row`, from zero) and zero `dx`, `dy`.
  Return `true` then to take the swipe. Otherwise the drag scrolls as usual.
  The first `update` includes the travel so far. All displacements are CSS
  pixels from the press, positive right and down, including a return to
  zero. Only `end` reports a lift. A second finger, interrupted touch,
  focus loss, resize, screen switch, reset or disposal sends `cancel` with
  the last displacement. A claimed swipe never emits mouse or wheel input.
  The page decides what to do on release. No hotty messages are added.
- **Commands in the cells** (SPEC §10.6): `a=edit` is kept per screen, and
  a key of a command taken goes to the program as `command`, after the
  cells' selection is copied (`copyKeys`). A paste brings the text of the
  browser's own paste where the key makes one, as on the cells; from a
  surface it reads `navigator.clipboard`, and keys typed while that reads
  can reach the program first. With `pace=1` on `a=edit` (hotty 0.11), the
  terminal's stream is paced as a surface is (below): a held key's
  repeats (`keydown` with `repeat`) are held while a round is out and
  merged into one `command` with `times`; any other press goes at once.
- **Pacing** (hotty 0.11, SPEC §9.10, `pace=1` on `a=place`). A paced
  surface counts the events it sends from the `a=doc` that creates it;
  the terminal's stream counts from each query's reply. The program
  answers with `ack`, on `a=ready` or on any command, and the addon
  pairs each answer with the round it sent, as HOST.md §6 estimates the
  window: from the last 32 round trips and the program's last 8 paces, at
  most 16 rounds out, and one a frame once another is out. While the
  window is full, a drag, `move`, `wheel`, gesture, `hover`, `caret`,
  view, `fit` or `input` is held and merged into the newest held event of
  its kind, element and keys (a drag's points concatenated, a wheel's
  deltas summed, a caret folded into a held input's `sel`); a `hover` or
  a `move` with `out` is never held. Anything else the addon sends, its
  replies and the terminal's keys, pastes and mouse reports included,
  sends what is held first. Frames are the browser's
  (`requestAnimationFrame`). `pace=0` sends what is held at once. The
  `paceWindow` option keeps the window at that many rounds, as a test
  needs (SPEC §16; the demo's `?pace-window=1`).
- **Nothing in a surface scrolls unless its document asks** (SPEC §5.3, §9):
  - It shows no scrollbars, and pans nothing on a touch
    (`touch-action: none`). Any scroll offset the browser sets goes back to
    zero, except a text field's own text.
  - A wheel over a surface goes to the terminal, and so does a touch that
    pans, as wheel events at the finger. After the finger lifts, the drag keeps
    going and slows down.
  - Taps and long presses stay the surface's.
  - On the cells, the addon handles touch too (the `touch` option, on by
    default), in place of xterm.js's own. A drag scrolls as over a surface.
    A tap is a click for the program: a press and a release at the finger.
    xterm.js 6.1's own touch handling sends wheel reports with no position
    (`NaN`, which a program reads as typing) and turns taps into nothing.
  - Ctrl and the wheel stay the browser's zoom.
  - A wheel or a touch drag never turns into arrow keys. xterm.js sends
    them on the alternate screen when the program takes no mouse reports;
    the addon lets it only while alternate scroll is on (`CSI ? 1007 h`),
    which is off until a program sets it and off again after RIS, as in
    hottyterm. Over a surface, arrow keys would reach a hotty program as
    typing. The addon attaches xterm.js's custom wheel handler for this, so
    a page cannot attach its own.
  - xterm.js's scrollable reads the legacy `wheelDeltaY` where browsers have
    it, so a forwarded wheel carries one, worked out from the drag: on a
    constructed event the browser's own has the wrong sign in Chromium 15x.
  - A drag is measured in the page, not in the surface, which moves as the
    terminal scrolls.
  - **A page that scrolls itself** (`scroll: "page"`): for a page that shows
    a program's output whole, with the terminal as tall as what it shows,
    such as a document printed by a program. Wheels and touch drags over
    the surfaces and the cells are left to the browser, which scrolls the
    page natively, with its own momentum, and the program hears no wheel.
    xterm.js never sees them, since it would take a drag for its
    scrollback. Surfaces pan on a touch
    (`touch-action: manipulation`), and over an element of the document
    that the browser would scroll instead (`overflow: auto`), the addon
    scrolls the page itself.

    ```ts
    new HottyAddon({ scroll: "page" });
    ```
- **A document that scrolls** (`scroll=1`, `2` or `3` on `a=doc`, SPEC
  §5.1, §5.3; the capabilities say `"scroll": true`):
  - Along the axes it asked for, the browser scrolls it as it scrolls a
    page: the root and every `overflow: auto` or `scroll` element, with
    the browser's scrollbars, which take pixels inside the frame, never
    cells. The root pans on a touch along those axes (`touch-action:
    pan-y`, `pan-x`).
  - Along an axis it did not ask for, the root and every element whose
    `overflow` there is `auto` or `scroll` are `overflow: hidden`, important
    in the host's layer: no scrollbar, and nothing the user does moves it.
    CSS cannot select by a computed value, so the addon reads it after each
    document, delta and host stylesheet, and marks those elements with an
    attribute of its own, which inspection and morphs do not see.
  - **Gestures.** Each axis of a wheel gesture keeps the route of its first
    event. The larger delta decides which route carries the entire event,
    with ties going vertical. On the alternate screen with mouse tracking
    off, a wheel or touch drag past the edge stays in the document along
    an axis it scrolls. On the main screen it chains to the terminal's
    scrollback, subject to CSS `overscroll-behavior`.
  - **Keys.** While the surface has the keyboard, the keys a browser
    scrolls with that the focused element neither uses nor gives the
    program (SPEC §10.2) scroll the innermost box, from the focused
    element outward, that can move that way: the arrows by 40 pixels, Page
    Up and Page Down, Space and Shift+Space by seven eighths of the box,
    Home and End to the ends. The addon scrolls the box itself, since the
    browser's own action may be the element's (a radio button's arrows).
    Where nothing can move that way, the key goes on to the program, as any
    key the surface does not use.
  - Focus scrolls an element into view, as the browser does, and so does
    `reveal` (below). The program hears of scrolling only through `view`
    (below). A delta keeps the offsets, and so do hiding
    and placing again; a new document starts at the top left. `r=auto` and
    `fit` measure the document with its root clipped, so the root's
    scrollbar does not make its lines wrap.
  - Where the page scrolls (`scroll: "page"`), the browser chains a
    gesture from the document to the page natively.
- **Where an element is** (SPEC §9: `area` on `click`, `press` and
  `view`): the cells of its bounding box in the frame, as the user sees it,
  scrolled included, divided by the cell size. An edge within half a device
  pixel of a cell's counts as on it, since layout rounds positions to
  fractions of a pixel. A press with no id carries none.
- **Reveal** (SPEC §6.1: `op=reveal`, the capabilities' `ops` list it)
  scrolls the boxes that hold the target, innermost first and the root
  last, as `scrollIntoView` would with `start`, `end` or `nearest`, but
  only those the document scrolls (`overflow: auto` or `scroll` along an
  axis it asked for, and the root), and never one outside the document:
  the browser's own `scrollIntoView` would scroll the box that shows the
  window, xterm.js's and the page too, and `overflow: hidden` boxes. A box
  holds the target where its containing blocks pass through it, as CSS has
  it: an absolutely positioned element leaves the boxes between it and its
  containing block. Each box's offset is worked out from where the target
  will be once the boxes inside have moved, so all scroll at once, and the
  document's `scroll-behavior: smooth` animates them. A surface not placed
  scrolls nothing; one out of view is laid out unseen for it, as `r=auto`
  measures, and keeps the offsets.
- **View** (SPEC §9.5). The elements
  with `view` in `data-on` and an id are in view where some of their border
  box, as `getBoundingClientRect` has it (transforms included), lies inside
  the window, within the viewport's scrollbars, and inside the scrollport
  of each box that holds and clips it (overflow other than `visible`, or
  paint containment), by more than half a device pixel. An element thinner
  than that, an empty one, is in view where it lies inside, as a cell's top
  edge is the cell's. One `display: none`, `visibility: hidden`, or inside
  a closed `<details>` is not (`checkVisibility`). `end` is the root's
  `scrollTop` within a pixel of its end. When:
  - A check waits for the next frame, so a frame sends one `view` at most,
    and it goes out only when what it carries differs from what the
    program heard last. Each of these asks for one: a placement, a
    document, a delta, a resource, the host stylesheet, an image, a
    stylesheet or a font loading, a `<details>` toggled, a transition or
    an animation ending, the root, the body or an element that reports
    changing size (`ResizeObserver`), and an element that reports coming
    into the window or leaving it (`IntersectionObserver`, with the window
    as its margins).
  - A scroll holds checks until every box it moves has come to rest: its
    `scrollend`, or, where the browser has none, 150 ms without a scroll
    (600 ms stands for a `scrollend` that never came). A gesture's
    momentum and a smooth scroll send one `view`, where they end.
  - Each `a=place` is a new placement, whose first `view` goes out once it
    is drawn, whatever the program heard before; `a=hide` stops them, and
    a placement out of view checks once it is shown again. A new document
    sends one once laid out. A detached surface sends none.
  - Two elements with one id report as one: the first in view.
- **Cursor.** After `a=place` the cursor moves below the surface, as in the
  native host. xterm.js has no public API for that, so the addon uses the same
  private calls as the official image addon.
- **Synchronized output** (SPEC §6.3): the addon holds a batch's commands
  until it ends. A placement in it still goes where the cursor is as it
  comes, and moves the cursor then; only its drawing waits. One with
  `r=auto` that moves the cursor needs its document laid out as it comes,
  so the commands held before it are applied then, and may be drawn before
  the batch ends.
- **What xterm.js sends for a key** a text field names (SPEC §10.4) is read
  from its core service's `triggerDataEvent`, also private, which the addon
  holds back while the key goes through xterm.js's keyboard handling.
- **Cell size** comes from xterm's render service (also private), with a
  measured fallback.
- **xterm.js 6.1** is needed for the kitty keyboard protocol
  (`vtExtensions.kittyKeyboard`); the addon itself works with 6.0.

## Security

Program markup is untrusted: it may come from `cat`, or from a server on the
far side of SSH. Two independent layers stand between it and the page, and a
test checks each one (`tests/e2e/hostile.spec.ts`):

1. **The sanitizer** (`resolver.ts`) works on inert parses. It removes
   `script`, `iframe`, `object`, `embed`, `base`, `meta` and any `link` that
   is not a stylesheet. It also removes `on*`, `srcdoc`, `autofocus` and
   `ping`, and rewrites `javascript:`/`vbscript:` link `href`s (including
   namespaced `xlink:href` and control-character obfuscations) to
   `about:invalid` in the live DOM while keeping the program's value for
   events. URL attributes resolve to `blob:` for `cid:`, stay as they are for
   `data:`, become absolute URLs where the network policy allows them (the
   page's grant and the document's request, both), and fail closed as
   `about:invalid` for everything else. A stylesheet link to a resource the
   host does not hold, which may come later, gets an empty `href` instead,
   which no browser loads: nothing is asked for and nothing refused until
   the resource is there. A document's `<base>` and
   `<meta name="hotty-network">` are read before they are removed.
2. **The iframe:**
   - `sandbox="allow-same-origin allow-forms"`: no scripts, popups or
     navigation. `allow-forms` is there only so that `submit` fires; the
     submission is cancelled. On engines affected by
     [WebKit bug 218086](https://bugs.webkit.org/show_bug.cgi?id=218086)
     (detected once by probing the first surface frame; fails closed), the addon
     adds `allow-scripts` so parent-attached listeners can run, keeping all
     other sandbox restrictions intact and relying on the sanitizer and CSP as
     the two independent script barriers.
   - A CSP `<meta>` written by the parser before any program markup:
     `default-src 'none'`, `script-src 'none'`, `object-src 'none'`, with
     `data:` and `blob:` allowed for images, media and fonts, and the page's
     `network` grant; inline styles allowed, and `form-action 'none'`. It holds
     both script blocking and the page's grant on its own: a script or
     reference the sanitizer misses cannot run or reach anything the page did
     not grant. Network URLs inside `cid:` stylesheets are not fetched (a
     stylesheet resource serves surfaces with different policies); a `<link>`
     to the stylesheet on the network, or a `<style>`, is.

With the CSP removed, 9 requests get through, all from CSS (`@import`, `url()`
and `@font-face`). With the sanitizer passing URLs through, the CSP alone
stops everything. `position: fixed` stays inside the surface's own viewport.

**The embedding page's CSP applies inside the surfaces too** (about:blank
iframes inherit it, and it can only be narrowed). A page that embeds xterm.js
already has to allow inline styles, because xterm's DOM renderer sets them.
For hotty it must also allow `data:` and `blob:` images, fonts and media,
whatever origins it grants in `network`, and the `fonts` directory (`'self'`
covers one on the page's own origin). This is the recommended policy (with
no network grant), and `tests/e2e/embedder.spec.ts` checks it:

```
default-src 'self'; style-src 'self' 'unsafe-inline';
img-src 'self' data: blob:; font-src 'self' data: blob:; media-src 'self' data: blob:
```

## Differences from hotty-blitz

- **Pixels differ.** The browser renders, so text, form controls and
  antialiasing look like the browser's. The cell footprint is the same (§9).
- **Zoom and fonts.** A zoom or a change of display scale updates
  `--hotty-px` in the host stylesheet (SPEC §8) and sends nothing; a font
  change that moves the cell sends `caps` with the new `cellcss` to programs
  that asked for caps. The browser also gives
  native `<select>`, IME and spellcheck.
- **The pointer passes through** where a surface takes none (§9.3,
  `passthrough`): where CSS hit testing finds no element for it, as with
  `html { pointer-events: none }`.
  - A mouse or a pen: on each move with no button held, the addon finds
    the topmost window under the pointer whose document takes it there,
    and makes the windows above it `pointer-events: none`. The browser's
    own hit testing then sends the next press there, or to the cells,
    where xterm.js handles it as its own: a report to the program, a
    selection, the pointer's shape. A press with no move before it is
    replayed on the cells, as a press with Alt is. Nothing changes while
    a button is held, so a gesture stays where its press was.
  - A touch has no move before its press, so it is decided where it lands.
    Where the surface takes none, its events are replayed on the
    terminal's element, where the addon's touch on the cells takes them:
    a drag scrolls, a tap is a click for the program. The surface hears
    nothing of it. Where a window below takes the pointer there, they are
    made again in that window instead, and the touch is its own.
  - A finger after a mouse or a pen: a window stays let through while
    that pointer rests, its content too, and the browser has hit-tested
    the finger before the addon hears of it. So a touch that lands on the
    cells, or in a window below, where a window that is let through takes
    the pointer is made again in that window, whole, to its last finger's
    lift. Every window then takes the pointer again, until the mouse's
    next move.
  - A touch made again in a window is the addon's, not the browser's. It
    pans by the surface's own scroll, also where the browser would pan
    natively: a page that scrolls (`scroll: "page"`) and a box that snaps.
    Its tap focuses a field within the finger's lift, by the addon's own
    call. That a phone opens its keyboard on that focus is not shown.
- **Not here yet:**
  - §9's text in xterm's buffer (search, serialize, and a selection across a
    surface);
  - following content that scrolls on the alternate screen;
  - the embedder's web fonts inside surfaces (system fonts work);
  - backdrops (§5.2, `b=1` on `a=place`): `features` does not list
    `backdrop`, so the addon ignores `b` and draws the surface above the
    cells, as SPEC §4 says of a host without it, and the vectors that
    require it are skipped. A program that checks the feature draws in
    the cells instead. It would take a layer under xterm.js's canvas.

## Costs

Measured 2026-09-29 in headless Chromium 153 (`bench/`):

- **A surface** takes 4.7 ms to create and place, 8.7 ms of main-thread time
  with its first frame, and 1.2 MB of memory.
- **Many surfaces at once** cost less in frames made ahead. In a session with
  motion the addon keeps empty frames, unseen until a surface takes one: as
  many as the program has shown at one go or has sent as sources, at most 16
  in the stage and 4 beside the cells. They are made while nothing moves, and
  a hidden page lets them go. A program that shows a surface at a time has
  none. The option `spareFrames` is the most per place, 0 for none. Measured
  2026-12-23, with the CPU slowed 4 times: a stage with 13 sources takes 38 ms
  of script instead of 163, two new surfaces 9 instead of 27
  (`bench/burst.mjs`).
- **The dashboard** costs 4.9 ms of main-thread time per frame at 10 Hz.
- **Large documents** cost Chrome more per frame as they grow: its PrePaint
  walks the tree. A one-cell delta costs 8.4 ms of main-thread time per frame
  at 4,096 cells and 46 ms at 262,144. CSS containment brings the latter to
  30 ms; hotty-blitz does it in about 0.1 ms.
- **Bub-n-Bros** (`examples/bubbros.py`) costs about 4 ms per frame: deltas to
  seven sprites out of about 380.

## Tests

By default, the vectors come from the hotty checkout at the commit
`tests/hotty.ts` pins (`HOTTY_REF`, as CI does), whose input-zone vectors
are not yet in a tag.
Set `HOTTY_DIR` explicitly to test the vectors, examples and reference
client from a specific checkout, including an untagged development
checkout. `npm run check` runs:

- the typecheck, the build and the declarations (what `npm pack` ships);
- the unit tests (`node --test`: the wire, the pacer, keys, the keys any focused
  element gives the program, decoding the reference Python client, the
  msgpack bodies, as the reference client reads them, the tests' reader
  against the SDKs' decode vectors, and the conformance vectors' wire,
  keys, keymap and edit sections);
- the Playwright tests, against Chromium (and Firefox once installed:
  `npx playwright install firefox`; WebKit with `HOTTY_BROWSERS=webkit`,
  where a distribution it isn't built for can run it in Playwright's
  container):
  - the protocol and the conformance vectors, with a paced surface's
    window kept at one round (`?pace-window=1`, SPEC §16). Every body the addon sends
    is read as an SDK reads it, so a nil, a key that is not a string or is
    given twice in one map, or an int past 2^53 − 1 anywhere fails the test
    (SDK.md §3.9), and with its fields' types (`tests/msgpack.ts`); the
    vectors' numbers keep theirs: `720.0` is a float, `720` an int;
  - interaction, with `form.py` through the bridge;
  - text fields' keymaps beyond the vectors (`fields.spec.ts`);
  - a pen on the cells (`pen.spec.ts`), with Chromium's own pen by CDP;
  - input zones beyond the vectors (`zones.spec.ts`): the upgrade and RIS,
    the modifier filters, a burst's owner, drain and its expiry, a stage
    and a surface under a burst, the fallbacks, and a native Chromium
    touch screen (WebKit with `HOTTY_BROWSERS=webkit`);
  - the hostile page and the embedder's CSP;
  - the frames made ahead (`frames.spec.ts`);
  - Bub-n-Bros with kitty keys (skipped unless the game is fetched).

`bench/measure.mjs`, `bench/trace.mjs` and `bench/burst.mjs` produce the cost
numbers.

## Licence

Apache-2.0 ([LICENSE](LICENSE)). xterm.js itself is MIT.

The fonts in `fonts/` are OFL-1.1. AdwaitaMono's licence is
[fonts/OFL.txt](fonts/OFL.txt); its Nerd Fonts icon sets keep their own
licences, listed with their texts in [fonts/NOTICE.txt](fonts/NOTICE.txt).
IBM Plex Sans (v6.4.0, IBM's files unchanged, Reserved Font Name "Plex") has
[fonts/IBM-Plex-OFL.txt](fonts/IBM-Plex-OFL.txt), and its source and checksums
are in NOTICE.txt too. A page that serves the fonts serves these files beside
them.
