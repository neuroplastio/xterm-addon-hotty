# Pod canvas in xterm.js

This is a local experiment on the pod-motion branch. It uses the same
layout, transcripts, VT output and MessagePack motion plans as the native
hotty-blitz example. It opts into the experimental `x-blitz-motion` and
`x-blitz-cells` features on Hotty 0.12. The proposed 0.13 cell surface
declaration is still a design item.

## Run

Install the repository's npm dependencies, Go with lib/wasm/wasm_exec.js,
Python 3 and Node. From the repository root run

```sh
examples/pod-canvas/run.sh
```

Open [the local page](http://127.0.0.1:8773/). Set `POD_PORT` to change the
port. The script builds the Go WASM controller and the page, then serves
only the demo files and the renderer on the loopback interface. Stop with
Ctrl+C. For this workspace it resolves these inputs automatically.

| Setting | Input |
| --- | --- |
| `POD_CLIENT` | hotty-blitz at 0648bf6, directory examples/pod_canvas |
| `HOTTY_DIR` | hotty checkout containing clients/python |
| `POD_CANVAS` | Trusted local pod-canvas fixture directory used by the native example |

The fixture adapter evaluates the local fixture files in Node. They are
not served to the browser. The main pane uses xterm.js's real DOM grid.
The web Shell sidecar is an in-memory console with echo, date, clear and
stty size. It cannot run commands on the host.

## Try it

1. Select **Ho**, then **Mo**. Browser Back closes the preview in one step.
   Forward restores Mo. Enter via the child header, then visit the parent
   via the left edge. Compare that visit with Back.
2. Select Ho and pin it. Drag the divider. Pull the Ho header halfway left,
   pause and reverse. Watch the clock in the native cells when releasing.
   No history step is added until a gesture commits.
3. Choose **Zoom out**, pan, then wheel into a card. Back recovers the
   camera. Try Forward, reload, a multi-step jump, or a new visit after Back.

With the server running, run the focused integration tests from this directory.

```sh
node test.mjs
node test.mjs firefox
```

They exercise the browser's real session history, including reload and
traversal during a drag. A delayed response checks that the local transition
finishes before the application answers. Chromium also exercises pen and
touch via emulated input.

## Ownership

- The opt-in addon stage projects the views and clips, resolves hit targets,
  captures pointers and drives gestures and animations locally. At rest an
  opening exposes xterm's cells. During a flight a clipped copy of the
  rendered rows moves with the scene while the live terminal keeps parsing.
  The experiment supports one full-screen stage with one active cell region
  and the DOM renderer. A repeated HTML source can require another sandboxed
  iframe. There is no shared GPU texture cache here.
- The Python adapter runs the native example's layout and action logic per
  tab. It receives the current and preceding visit to prepare routes. It
  has no independent navigation stack. A committed action can wait for
  confirmation at its endpoint. Drafts and sidecars live in the demo
  session. The page saves the split preferences in local storage.
- The Go WASM program registers restore, camera and result callbacks on
  the page object. The page supplies push, replace and go hooks. The
  History API stays outside the terminal protocol. Each entry uses
  `history.state.podCanvas`, preserving unrelated state. A floating
  selection pushes once and subsequent choices replace it. Pinning
  consumes the preview via traversal. A popstate restores the stored
  visit and invalidates outstanding navigation decisions. The latest
  pan is retained across an immediate traversal and adjusted for resize.
  This is a standalone integration example. No production page is modified.
