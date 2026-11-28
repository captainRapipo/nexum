# Local test rig: the real Nexum window, next to an installed Nexum

`tools/dev` builds and drives the **devtest build**: the real Tauri app in a real WebView2
window (not the browser mock), made so that it can run on a PC where a released Nexum is
installed and running, without touching it and without a UAC prompt.

It exists for window and layout work: the window chrome (Nexum has no native title bar: the
toolbar is the title bar and the app draws the caption buttons, CONTRACT §4.6.1), window frame,
sizes, start-up, scrollbars, anything the headless-browser screenshots in `docs/screenshots`
cannot show.

## What the devtest build is

A debug build with the cargo feature `devtest` and the config override
[`tauri.devtest.conf.json`](tauri.devtest.conf.json). Everything it changes:

| | Released Nexum | devtest build |
|---|---|---|
| Executable | `Nexum.exe` | `NexumDevTest.exe` (debug profile) |
| Manifest | `requireAdministrator` | `asInvoker`: no UAC prompt, Nexum runs in limited mode |
| Identifier (single-instance key, settings folder, WebView2 profile) | `net.nexum.monitor` | `net.nexum.monitor.devtest` |
| Settings | `%APPDATA%\net.nexum.monitor` | `%APPDATA%\net.nexum.monitor.devtest` |
| WebView2 profile | `%LOCALAPPDATA%\net.nexum.monitor` | `%LOCALAPPDATA%\net.nexum.monitor.devtest` |
| History, cleanup logs, probe reports | `%LOCALAPPDATA%\Nexum` | `%LOCALAPPDATA%\NexumDevTest` |
| Sensor logs, reports, driver exports | `Documents\Nexum` | `Documents\NexumDevTest` |
| Logon task name | `Nexum` | `NexumDevTest` |
| Started elevated | yes | refuses (exit code 65) |
| "Restart as administrator" | UAC prompt | refused with a message, no prompt |
| `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` | removed at start | kept (DevTools port) |

Three environment variables, read only by the devtest build:

- `NEXUM_DEVTEST_SHOW=background` shows the window behind every other window and keeps it
  there; `noactivate` shows it without the keyboard focus, as high as Windows lets a program
  in the background go (under the active window). In both modes nothing Nexum does to its own
  window can take the focus (see "The focus guard" below). Unset: shown and focused like the
  released app.
- `NEXUM_DEVTEST_QUIT_FILE=<absolute path>`: Nexum quits through its normal quit path (the
  tray's Quit) once that file exists.
- `NEXUM_DEVTEST_LOG=<absolute path>`: diagnostics (stderr) go to that file.

Not changed: the sensor service is the normal sidecar. Without administrator rights it reads
what it can, never writes to hardware and never deletes the fan flag. It reads
`%ProgramData%\Nexum\fan-manual.flag` like any other start, so a fan notice of the installed
Nexum also shows in the test build.

### Why it cannot ship

- The Rust module (`src-tauri/src/devtest.rs`) has a `compile_error!` for builds without
  debug assertions, and `build.rs` refuses the feature in any profile but `debug`.
- The devtest build stops at start (exit code 64) if its identifier is not
  `net.nexum.monitor.devtest`.
- CI never passes cargo features and never names this folder. `.github/scripts/check-devtest.mjs`
  fails the policy job otherwise, and in the build job it reads the built `Nexum.exe` and fails
  unless its manifest says `requireAdministrator` and nothing of the devtest build is in it
  (CONTRACT §7 item 19).

## Rules for whoever uses it

- Start it from a **normal** shell. Never elevated.
- Drive it through the scripts here. They send no keyboard or mouse input to Windows, never
  take the focus and only ever stop the process they started (by process id and start time).
- A live capture shows the real computer name in the sidebar. Keep live captures out of the
  repository. `docs/screenshots` is made from the mock (`?rig=owner&caption=1`) with a headless
  browser.
- Opening **Clean caches** starts a real dry run (measuring only, nothing is deleted). On a
  PC with a very large `%TEMP%` it runs for minutes; it ends when the build is stopped.
- Do not turn on "Launch Nexum on Windows startup", frame capture or the sensor log in the
  test build unless that is what you are testing.

## Recipe

Needs Node.js 22+, Rust (stable, MSVC), the .NET 8 SDK or newer, PowerShell 7 (`pwsh`).
All commands from the repository root. `CARGO_TARGET_DIR` is honoured if set.

```powershell
pwsh tools/dev/devtest.ps1 build      # sidecar + frontend + NexumDevTest.exe (debug, no installer)
pwsh tools/dev/devtest.ps1 start      # behind the other windows, no focus; waits until the UI is ready
pwsh tools/dev/devtest.ps1 again      # a second launch: the running instance shows its window (tray "Show Nexum" path)
pwsh tools/dev/devtest.ps1 status     # processes, window geometry and state, data folders (JSON)
pwsh tools/dev/devtest.ps1 goto sensors
pwsh tools/dev/devtest.ps1 shot  C:\out\sensors.png         # page content (DevTools protocol)
pwsh tools/dev/devtest.ps1 frame C:\out\sensors-frame.png   # whole window incl. title bar
pwsh tools/dev/devtest.ps1 resize -Width 1280 -Height 800   # client size, no focus change
pwsh tools/dev/devtest.ps1 capture -OutDir C:\out -Sizes default,1280x800   # all eight views
pwsh tools/dev/devtest.ps1 stop       # normal quit, then checks that no process is left
pwsh tools/dev/devtest.ps1 clean      # delete the test build's own data folders (first-run state)
```

More:

- `build -SkipSidecar` reuses the sidecar from an earlier build.
- `start -Minimized` passes `--minimized`: the window exists and stays hidden in the tray.
  `again` then shows it; `again -Minimized` must leave it as it is. `again` reports the second
  process (it must exit by itself, exit code 0) and the status of the first.
- `start -Show noactivate` shows the window without the focus, under the active window.
  `start -Port 9444` uses another DevTools port. `start -StartupFrames 60 -OutDir C:\out` also takes 60 window
  frames back to back from the moment the window appears (`startup-NNN-<ms>ms.png` and
  `startup-frames.json` with sample pixels), to look for flashes at start.
- `goto <view> -SettleMs 6000` waits longer after the view is shown. Views: `dashboard`,
  `sensors`, `system`, `storage`, `cooling`, `drivers`, `gaming`, `cleaner`.
- `eval "<JavaScript>"` and `info` (viewport, device pixel ratio, fonts, scrollbar width).
- `capture` first opens every view once (so slow first reads have started), then writes
  `<view>-<size>.png` (content), `<view>-<size>-frame.png` (window), `window-<size>.json`
  (geometry) and `page-<size>.json` per size, and `capture.json`, which lists every shot and
  any "…" line a view still showed (`stillLoading`). It restores the size at the end.

State and the log of a run are in `build/devtest/` (`run.json`, `nexum.log`), which is
gitignored. The executable is `target/debug/NexumDevTest.exe` under `CARGO_TARGET_DIR` or
`src-tauri/target`.

`node tools/dev/cdp.mjs <command> --port 9333` is the DevTools part on its own (`wait`, `info`,
`goto`, `press`, `shot`, `eval`), plus what the window chrome needs:

- `click "<css selector>"`: a pointer press and release at the centre of the element, as an
  event inside the WebView (`Input.dispatchMouseEvent`). The real pointer does not move and no
  other window sees it, but the page hit-tests it like a real press, so it also proves that
  nothing lies on top of the element. Example: `click "button[aria-label=Maximize]"`, then read
  `window.maximized` in `status`. It **refuses a point inside a window drag area**: a press
  there starts the system's move loop, which would follow the real pointer until a real click.
- `hover "<css selector>"`: a pointer move to the element (hover looks for a screenshot).
- `dragmap [y,y,…]`: along horizontal lines of the page, what a press would do at each x: `DRAG`
  (moves the window), `control: <name>` or `no drag`. It applies Tauri's own rule for
  `data-tauri-drag-region` to `elementFromPoint`, so overlays count. Default lines: 2, 16, 26,
  40, 50 and 60 px from the top.
- `draghandler`: whether Tauri's drag handler is installed on the document.
- `media forced-colors active`: emulates a CSS media feature. It lasts for that one DevTools
  session only; to look at the result, set it and take the picture in one script.

What still needs a person: dragging, resizing by an edge, Snap, Alt+F4, Alt+Space and the
active look of the caption buttons. A key event sent through DevTools reaches the page but not
Windows, and the window is never the active one.

## How it works, and what that means for what you see

- **Start.** `start` checks first that the shell is not elevated and that the exe really is
  the devtest build (manifest `asInvoker`, test identifier), then starts it with
  `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=<port>` (127.0.0.1 only). In
  `background` and `noactivate` mode it adds `--disable-backgrounding-occluded-windows
  --disable-renderer-backgrounding --disable-background-timer-throttling`, so the page keeps
  rendering while other windows cover it. These switches change no layout.
- **Ready** means: document loaded, the eight sidebar rows exist, one is current, no
  "Loading …" placeholder, web fonts loaded. Data may still be arriving: that is what
  `-SettleMs` is for (System reads its details for several seconds on first use).
- **Navigation** is a DOM click on the sidebar row. No pointer event precedes it, so the
  browser treats the following focus change like keyboard use: a focus ring can show (for
  example on a dialog's close button) where a mouse user would not see one.
- **`shot`** is the page as the WebView renders it (`Page.captureScreenshot`), in device
  pixels, without the window frame.
- **`frame`** is `PrintWindow` with `PW_RENDERFULLCONTENT`, cropped to the frame DWM draws.
  It works while the window is covered and never needs the focus. Limits: the 1 px window
  border comes out black, rounded corners and the shadow are not in it, and the call waits
  for a fresh frame, so it cannot show what is on screen *during* a resize.
- **The focus guard.** In `background` and `noactivate` mode the test build answers every
  position change of its own window (`WM_WINDOWPOSCHANGING`) by adding "do not activate", and
  in `background` mode "stay behind every other window". Showing, maximising, restoring and a
  second launch therefore run the released code (Tauri, then `ShowWindow`) and only lose the
  activation at the last step. The window is shown through Tauri (`window.show()`), never
  behind its back: a window the window library believes hidden is hidden again by the next
  maximise.
- The window is never the foreground window, so the caption buttons are always in their
  **inactive** (grey) look, and `document.hasFocus()` still answers `true` (WebView2 is told it
  has the focus). The active look cannot be captured without taking the focus.
- **`resize`** is the one call that changes another process's window: `SetWindowPos` with
  `SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOMOVE` on the test window. The **minimum size does not
  apply to it**: Windows asks a window for its minimum only while a person drags an edge, and
  the window library answers position changes itself. Asking for less than 1280x800 gives a
  window no user can produce. The command warns when the result differs from the request.
- **`status`** reads only: `GetWindowRect`, `GetClientRect`, `IsZoomed`, `IsIconic`,
  `IsWindowVisible`, `GetWindowLongPtr`, `DwmGetWindowAttribute`, `GetDpiForWindow`,
  `GetForegroundWindow`. `window.nonClient.top` is what DWM draws above the client area (1 px
  of border now that there is no native title bar; 31 px with one),
  `foreground` should always be `false`, `installedSettings.unchanged` compares the time stamp
  of an installed Nexum's settings file with the one taken at start (it is never opened).
- **`stop`** creates the quit file, waits for the process to exit, then waits for its children
  (sensor service, WebView2). Only if something is still there after the wait is it ended by
  process id. The result lists `stillRunning` (must be empty).

If the sidebar labels or the view list change, update `VIEWS` in `cdp.mjs` and `$AllViews` in
`devtest.ps1`.
