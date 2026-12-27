// The host's stylesheet (SPEC §8): the terminal's look, handed to every
// surface. It sits in a cascade layer, so any rule the program writes wins
// over it, as it would over a user-agent sheet.

import type { ITheme } from "@xterm/xterm";

export interface Metrics {
  /** Cell size in CSS pixels. */
  cellW: number;
  cellH: number;
  /** One device pixel, in CSS pixels (`--hotty-px`, SPEC §8). */
  px: number;
  fontFamily: string;
  fontSize: number;
  /** The directory of the font hosts ship (the `fonts` option), or "". */
  fonts?: string;
}

/** The monospace font hotty hosts ship, Regular, Bold, Italic and Bold Italic
 * (the package's `fonts/`). */
export const FONT_FAMILY = "AdwaitaMono Nerd Font Propo";
/** The sans hotty hosts ship, IBM Plex Sans at 400, 500 and 600 (the
 * package's `fonts/`), for the documents that name it, such as hotty-surf's
 * kit. It is not the terminal's font: `fontStack` leaves it out. */
export const SANS_FAMILY = "IBM Plex Sans";
const SANS_FACES = [
  ["IBMPlexSans-Regular.woff2", 400, "normal"],
  ["IBMPlexSans-Medium.woff2", 500, "normal"],
  ["IBMPlexSans-SemiBold.woff2", 600, "normal"],
] as const;
const FONT_FACES = [
  ["AdwaitaMonoNerdFontPropo-Regular.woff2", 400, "normal"],
  ["AdwaitaMonoNerdFontPropo-Bold.woff2", 700, "normal"],
  ["AdwaitaMonoNerdFontPropo-Italic.woff2", 400, "italic"],
  ["AdwaitaMonoNerdFontPropo-BoldItalic.woff2", 700, "italic"],
] as const;

/** The fonts' faces, from the directory `fonts`: none without it. The
 * browser fetches a face when a surface first draws text in it, once for
 * every surface. */
export function fontFaces(fonts: string): string[] {
  if (!fonts) return [];
  const faces = [
    ...FONT_FACES.map(([file, weight, style]) => [FONT_FAMILY, file, weight, style] as const),
    ...SANS_FACES.map(([file, weight, style]) => [SANS_FAMILY, file, weight, style] as const),
  ];
  return faces.map(
    ([family, file, weight, style]) =>
      `@font-face { font-family: "${family}"; src: url("${fonts}${file}") format("woff2"); font-weight: ${weight}; font-style: ${style}; font-display: swap; }`,
  );
}

// xterm.js's own defaults (src/browser/services/ThemeService.ts:23-24,
// src/browser/Types.ts:181), for themes that leave colours out.
const DEFAULT_FG = "#ffffff";
const DEFAULT_BG = "#000000";
const ANSI_KEYS = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white", "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite"] as const;
const DEFAULT_ANSI = ["#2e3436", "#cc0000", "#4e9a06", "#c4a000", "#3465a4", "#75507b", "#06989a", "#d3d7cf", "#555753", "#ef2929", "#8ae234", "#fce94f", "#729fcf", "#ad7fa8", "#34e2e2", "#eeeeec"];

export function palette(theme: ITheme | undefined) {
  const fg = theme?.foreground ?? DEFAULT_FG;
  const bg = theme?.background ?? DEFAULT_BG;
  const ansi = ANSI_KEYS.map((k, i) => theme?.[k] ?? DEFAULT_ANSI[i]!);
  return { fg, bg, ansi, dark: luminance(bg) < 0.5 };
}

/** The background of the menu's box, drawn over the cells: the theme's, a
 * tenth of the way to its foreground, a hair short of opaque. Chromium skips
 * drawing what an opaque box covers, and over xterm.js's canvas, with
 * surfaces placed, it has skipped the wrong place: the cells went missing in
 * the box's size at the top of the screen, and the terminal's own background
 * showed through. */
export function boxBackground(p: ReturnType<typeof palette>): string {
  return `color-mix(in srgb, color-mix(in srgb, ${p.fg} 10%, ${p.bg}) 99.5%, transparent)`;
}

/** The host stylesheet, the same for every surface. What scrolls is each
 * document's own (`scrollCss`). */
export function hostCss(theme: ITheme | undefined, m: Metrics): string {
  const p = palette(theme);
  const lines = [
    ...fontFaces(m.fonts ?? ""),
    "@layer hotty-host {",
    ":root {",
    `  color-scheme: ${p.dark ? "dark" : "light"};`,
    `  --hotty-fg: ${p.fg};`,
    `  --hotty-bg: ${p.bg};`,
    ...p.ansi.map((c, i) => `  --hotty-ansi-${i}: ${c};`),
    // The terminal's blue: plain blue is hard to read on a dark background.
    `  --hotty-accent: var(--hotty-ansi-${p.dark ? 12 : 4});`,
    `  --hotty-cell-w: ${m.cellW}px;`,
    `  --hotty-cell-h: ${m.cellH}px;`,
    `  --hotty-px: ${m.px}px;`,
    `  --hotty-font: ${fontStack(m.fontFamily, !!m.fonts)};`,
    "  font-family: var(--hotty-font);",
    `  font-size: ${m.fontSize}px;`,
    // An explicit line-height, so that `1rlh` is one terminal row.
    `  line-height: ${m.cellH}px;`,
    "  color: var(--hotty-fg);",
    "  background: var(--hotty-bg);",
    "  accent-color: var(--hotty-accent);",
    "}",
    "body { margin: 0; }",
    // Controls in the terminal's colours (SPEC §8), not the browser's: ansi-8
    // is the dim grey of borders, buttons, placeholders and what is disabled.
    // :where() keeps the base rule below the state rules after it, such as
    // :disabled.
    ":where(input:not([type=checkbox], [type=radio], [type=range]), textarea,",
    "       select, button) {",
    "  color: var(--hotty-fg);",
    "  background: var(--hotty-bg);",
    "  border: 1px solid var(--hotty-ansi-8);",
    "}",
    "button:enabled, input:is([type=button], [type=submit], [type=reset]):enabled {",
    "  background: var(--hotty-ansi-8);",
    "}",
    "::placeholder, :disabled { color: var(--hotty-ansi-8); }",
    // The ring is the controls' (SPEC §8): links, buttons, fields, selects,
    // a details element's summary, and an editing host, which is a text
    // field (§10.2). A focused container (an element with tabindex, a
    // scrolling region, a list) has none, not even the browser's own, which
    // its user-agent sheet gives every :focus-visible element.
    ":focus-visible { outline: none; }",
    ":is(a[href], button, input, select, textarea, summary, [contenteditable]):focus-visible {",
    "  outline: 1px solid var(--hotty-accent);",
    "}",
    ":any-link { color: var(--hotty-accent); }",
    "::selection { color: var(--hotty-bg); background: var(--hotty-accent); }",
    // An element that opts in to drags selects no text, whatever the
    // document's CSS (SPEC §9.1, §11): important in the host's layer, the
    // first, wins over every rule of the document's.
    "[data-on~=drag], [data-on~=drag] * { -webkit-user-select: none !important; user-select: none !important; }",
    // Mobile Safari only dispatches delegated `click` events on non-button
    // elements (divs, spans) that look clickable (`cursor: pointer`).
    "@media (pointer: coarse) { :where([data-on~=click]) { cursor: pointer; } }",
    // The rows a document needs are measured with no scrollbar of the root's
    // in the way (`r=auto`, `fit`, SPEC §5.2).
    `:root[${MEASURE}] { overflow: hidden !important; }`,
    "}",
  ];
  return lines.join("\n");
}

/** The host's own attribute on the root while the rows a document needs are
 * measured. Under the addon's vendor prefix: `data-hotty-*` is the spec's
 * (§15). */
export const MEASURE = "data-xterm-hotty-measure";

/** The host's own attribute on an element of a document that scrolls along
 * one axis, whose `overflow` along the other is `auto` or `scroll`: that
 * axis is clipped as `overflow: hidden` clips it (SPEC §5.3). */
export const CLIP = "data-xterm-hotty-clip";

/** Set on the root while the addon reads which elements need `CLIP`: the
 * values the document gives them, without the host's. Only the marked
 * elements differ while it is set, so only they are restyled. */
export const UNCLIPPED = "data-xterm-hotty-unclipped";

/**
 * What scrolls in a document (SPEC §5.1, §5.3): the axes it asked for, a
 * bitmask (1 vertically, 2 horizontally). `pageScrolls`: the page scrolls,
 * not the terminal (the addon's `scroll` option), and the browser pans it
 * from a surface.
 *
 * - **None:** a surface is a fixed rectangle of cells, and nothing in it
 *   scrolls: what does not fit is clipped. The browser pans nothing on a
 *   touch (a drag is the terminal's, SPEC §9; the surface forwards it),
 *   unless the page scrolls, which the browser pans as from the cells.
 *   Nothing shows a scrollbar, even with `overflow: auto`.
 * - **Along the axes asked for,** the document scrolls as a page does, with
 *   the browser's scrollbars, inside the frame: they take pixels, never
 *   cells. The browser pans those axes on a touch.
 * - **Along an axis not asked for,** the root and every element `CLIP`
 *   marks are `overflow: hidden` there, important in the host's layer, so
 *   that the document's CSS cannot undo it: no scrollbar, and nothing the
 *   user does moves it.
 *
 * `regains`: the browser gives everything inside a box that scrolls the pan
 * along its axis back, whatever the root's `touch-action` took (Chromium's
 * effective touch action). There, a marked element that scrolls across
 * again while the marks are read (`UNCLIPPED`) would have every element
 * inside it restyled, and again when the mark holds once more: the whole
 * list, where the list's scroller is marked. The host then holds the
 * marked elements' `touch-action` for that moment. Not elsewhere: in WebKit
 * nothing inside changes without it, and everything inside does with it.
 */
export function scrollCss(axes: number, pageScrolls: boolean, regains = false): string {
  if (!axes) {
    return [
      "@layer hotty-host {",
      `:root { overflow: hidden; touch-action: ${rootTouchAction(axes, pageScrolls)}; }`,
      "* { scrollbar-width: none !important; }",
      "::-webkit-scrollbar { display: none !important; }",
      "}",
    ].join("\n");
  }
  const lines = ["@layer hotty-host {", `:root { touch-action: ${rootTouchAction(axes, pageScrolls)}; }`];
  if (axes !== 3) {
    const clipped = axes === 1 ? "overflow-x" : "overflow-y";
    lines.push(`:root, :root:not([${UNCLIPPED}]) [${CLIP}] { ${clipped}: hidden !important; }`);
    if (regains) {
      // With the root's own value on the marked element for that moment,
      // nothing inside it changes. Not important, so that a `touch-action`
      // the document gives the element stays: the host's would change what
      // is inside it then, where nothing changed before. Nothing is touched
      // or drawn while it holds.
      lines.push(`:root[${UNCLIPPED}] [${CLIP}] { touch-action: ${rootTouchAction(axes, pageScrolls)}; }`);
    }
  }
  lines.push("}");
  return lines.join("\n");
}

/**
 * The `touch-action` the host gives a surface's root (`scrollCss`), for the
 * browser's own panning: not the document's, so it does not decide whether
 * a touch drags an element (SPEC §9.1).
 */
export function rootTouchAction(axes: number, pageScrolls: boolean): string {
  if (pageScrolls) return "manipulation";
  return axes === 3 ? "pan-x pan-y" : axes === 1 ? "pan-y" : axes === 2 ? "pan-x" : "none";
}

/** The terminal's font list, ending in `monospace`, with the font hosts
 * ship just before it when there is one (`ours`): what the terminal's fonts
 * lack, such as a Nerd Font icon, draws from it. */
export function fontStack(family: string, ours = false): string {
  const f = family.trim().replace(/(^|,)\s*monospace\s*$/, "");
  return [f, ours ? `"${FONT_FAMILY}"` : "", "monospace"].filter(Boolean).join(", ");
}

/** Relative luminance of a `#rrggbb` (or `#rgb`) colour; 0 for anything else. */
function luminance(color: string): number {
  let hex = color.trim().replace(/^#/, "");
  if (hex.length === 3) hex = hex.replace(/./g, (c) => c + c);
  if (!/^[0-9a-f]{6}/i.test(hex)) return 0;
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
