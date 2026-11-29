# The setup wizard: artwork and texts

What the downloaded `Nexum_<version>_x64-setup.exe` shows, on top of Tauri's own NSIS template
(CONTRACT §7 item 20). Wired in `../tauri.conf.json` under `bundle > windows > nsis`.

| File | What it is | Where it shows |
|---|---|---|
| `sidebar.bmp` | 164 x 314, 24-bit BMP: the mark, the wordmark and the line "Sensors, drives and drivers in one clear view." | left side of the Welcome and Finish pages (`sidebarImage`) |
| `header.bmp` | 150 x 57, 24-bit BMP: the horizontal lockup | top left of every other page, in the installer and the uninstaller (`headerImage`) |
| `hooks.nsh` | title and text of the Welcome and Finish pages, and the company name of the setup program | `installerHooks` |
| `English.nsh` | the English texts of the template's own pages and messages | `customLanguageFiles` |
| `../icons/icon.ico` | the icon of the setup program and of the uninstaller | `installerIcon`, `uninstallerIcon` |

Neither `.nsh` file contains code. `hooks.nsh` may hold page texts and the company name and
nothing else; `.github/scripts/check-installer.mjs` enforces that, checks every text against
the copy rules of CONTRACT §4.8, and compares both files with the NSIS template inside the
installed Tauri CLI (a CLI update that changes the template fails that check, not a release).

## Changing the artwork

```
npm ci
node tools/installer/make-art.mjs           # draws both bitmaps into this folder
node tools/installer/make-art.mjs --check   # draws them again and compares with the files here
```

The script reads the mark and the wordmark from `docs/design/logo` and sets the line in Inter
(from `node_modules/@fontsource/inter`, OFL). It needs Microsoft Edge or Chrome, which it runs
headless. Commit the two `.bmp` files it writes.

### Why these sizes, and what happens on a scaled display

NSIS lays its pages out in dialog units. On a 100 % display the two picture areas are exactly
164 x 314 and 150 x 57 pixels, so the bitmaps are shown pixel for pixel.

The Tauri bundler has one bitmap per place and no high-DPI variant, and NSIS (Modern UI 2,
`FitControl`) stretches a bitmap to its area with `user32!LoadImage`, which repeats or drops
whole pixels. Measured on Windows 11:

| Display scaling | Sidebar area | Header area | Result |
|---|---|---|---|
| 100 % | 164 x 314 | 150 x 57 | exact |
| 125 % | 218 x 386 | 200 x 70 | pixels repeated; about 8 % wider than tall |
| 150 % | 245 x 483 | 225 x 88 | pixels repeated |
| 175 % | 300 x 579 | 275 x 105 | pixels repeated |
| 200 % | 327 x 603 | 300 x 109 | pixels doubled |

So on a scaled display the pictures are the right size and a little blocky, like in every
NSIS installer. A larger bitmap would not help: on a 100 % display every second pixel would be
dropped and the small text would break up. The format is the one NSIS loads without
conversion: `BITMAPINFOHEADER`, 24 bits per pixel, no alpha, no compression.

## Changing a text

Edit `hooks.nsh` or `English.nsh`, then look at the pages:

```
powershell -ExecutionPolicy Bypass -File tools/installer/preview.ps1 -OutDir C:\out\wizard
```

That compiles `tools/installer/preview.nsi`, a preview-only wizard with the same settings,
bitmaps and texts and **no install section**, and saves `welcome.png`, `install-location.png`,
`installed.png` and `finish.png`. It needs no administrator rights, shows no window (the
wizard runs on a desktop that is never displayed) and sends no keyboard or mouse input. It
needs `makensis.exe`, which the Tauri bundler downloads on the first `npm run tauri -- build`.

The pictures are real NSIS drawings of the preview wizard, not of the installer. Pages only
the real installer has (the "already installed" page, the uninstaller) are not in it.

Room for text: a line holds about 55 characters; the Welcome text has 16 lines, the Finish
text 5 (the two check boxes follow it).

## What is checked where

- `node .github/scripts/check-installer.mjs` (policy job): the wiring in `tauri.conf.json`,
  size and format of both bitmaps, no code and no banned word in the two `.nsh` files, and the
  NSIS template of the installed Tauri CLI.
- `node .github/scripts/check-installer.mjs --built …` (build job): the built setup program and
  `Nexum.exe` carry the icon and the file properties (product, description, company, copyright,
  version), and the bitmaps inside the unpacked installer are byte for byte the ones here.
