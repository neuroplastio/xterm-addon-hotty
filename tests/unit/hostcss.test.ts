// The font hosts ship: its faces from the `fonts` directory, and its place
// in the terminal's font list, just before `monospace`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { CLIP, fontFaces, fontStack, scrollCss, UNCLIPPED } from "../../src/hostcss.ts";

test("the font goes just before monospace, which ends every stack", () => {
  const ours = '"AdwaitaMono Nerd Font Propo"';
  assert.equal(fontStack("", true), `${ours}, monospace`);
  assert.equal(fontStack("monospace", true), `${ours}, monospace`);
  assert.equal(fontStack('"IBM Plex Mono", ui-monospace, monospace', true), `"IBM Plex Mono", ui-monospace, ${ours}, monospace`);
  assert.equal(fontStack("Iosevka", true), `Iosevka, ${ours}, monospace`);
  // ui-monospace is a family of its own, not monospace.
  assert.equal(fontStack("ui-monospace", false), "ui-monospace, monospace");
  assert.equal(fontStack("Iosevka, monospace", false), "Iosevka, monospace");
});

test("the faces are the package's files, in the directory given; none without one", () => {
  assert.deepEqual(fontFaces(""), []);
  const faces = fontFaces("https://example.com/f/");
  const want = [
    [400, "normal"], [700, "normal"], [400, "italic"], [700, "italic"],
    [400, "normal"], [500, "normal"], [600, "normal"],
  ] as const;
  assert.equal(faces.length, want.length);
  for (const [face, [weight, style]] of faces.map((f, i) => [f, want[i]!] as const)) {
    const file = /url\("https:\/\/example\.com\/f\/([^"]+)"\)/.exec(face)![1];
    assert.ok(existsSync(new URL(`../../fonts/${file}`, import.meta.url)), file);
    assert.match(face, new RegExp(`font-weight: ${weight}; font-style: ${style};`));
  }
});

test("IBM Plex Sans has its three weights, from the same directory; none without one", () => {
  assert.deepEqual(fontFaces("").filter((f) => f.includes("IBM Plex Sans")), []);
  const plex = fontFaces("https://example.com/f/").filter((f) => f.includes('font-family: "IBM Plex Sans"'));
  assert.deepEqual(
    plex.map((f) => [/url\("([^"]+)"\)/.exec(f)![1], /font-weight: (\d+)/.exec(f)![1], /font-style: (\w+)/.exec(f)![1]]),
    [
      ["https://example.com/f/IBMPlexSans-Regular.woff2", "400", "normal"],
      ["https://example.com/f/IBMPlexSans-Medium.woff2", "500", "normal"],
      ["https://example.com/f/IBMPlexSans-SemiBold.woff2", "600", "normal"],
    ],
  );
  for (const f of plex) assert.match(f, /font-display: swap;/);
  // Plex is what a document names, not the terminal's font.
  assert.ok(!fontStack("Iosevka", true).includes("Plex Sans"));
});

test("a document that scrolls one way clips the marked elements the other way, unless they are being read", () => {
  assert.match(scrollCss(1, false), new RegExp(`:root, :root:not\\(\\[${UNCLIPPED}\\]\\) \\[${CLIP}\\] \\{ overflow-x: hidden !important; \\}`));
  assert.match(scrollCss(2, false), /overflow-y: hidden !important/);
  for (const axes of [0, 3]) assert.doesNotMatch(scrollCss(axes, false), new RegExp(CLIP));
});

test("where a box that scrolls gives the pan back, a marked element keeps the root's touch-action while it is read, and gives way to the document's", () => {
  const held = (axes: number, pageScrolls: boolean) => new RegExp(`:root\\[${UNCLIPPED}\\] \\[${CLIP}\\] \\{ touch-action: ${axes === 1 ? (pageScrolls ? "manipulation" : "pan-y") : pageScrolls ? "manipulation" : "pan-x"}; \\}`);
  for (const axes of [1, 2]) {
    for (const pageScrolls of [false, true]) {
      assert.match(scrollCss(axes, pageScrolls, true), held(axes, pageScrolls));
      // Not important: the document's own value on the element stays.
      assert.doesNotMatch(scrollCss(axes, pageScrolls, true), /touch-action: [a-z -]+ !important/);
      // Elsewhere nothing is held: there it would change what nothing changed.
      assert.doesNotMatch(scrollCss(axes, pageScrolls), new RegExp(`\\[${UNCLIPPED}\\] \\[${CLIP}\\] \\{ touch-action`));
    }
  }
  for (const axes of [0, 3]) assert.doesNotMatch(scrollCss(axes, false, true), new RegExp(UNCLIPPED));
});
