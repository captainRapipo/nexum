; Nexum Setup: the texts of the Welcome and Finish pages and the company name of the setup
; program (CONTRACT §7 item 20).
;
; Tauri's NSIS template includes this file (bundle > windows > nsis > installerHooks) right
; after MUI2.nsh and before it declares any page, so the Modern UI settings below are in place
; when the Welcome and Finish pages are declared. Modern UI uses a setting that already exists
; and only falls back to its own text otherwise.
;
; Rules for this file:
;   * Texts and file properties only. No Function, no Section, no NSIS_HOOK_* macro: nothing
;     here runs while Nexum is being installed, updated or removed.
;   * Never define a name the template defines itself (MUI_ICON, MUI_HEADERIMAGE*,
;     MUI_WELCOMEFINISHPAGE_BITMAP, MUI_FINISHPAGE_RUN*, MUI_FINISHPAGE_SHOWREADME*,
;     MUI_FINISHPAGE_NOAUTOCLOSE, MUI_PAGE_CUSTOMFUNCTION_*): makensis stops on a second
;     !define. .github/scripts/check-installer.mjs compares this file with the template inside
;     the installed Tauri CLI.
;   * The copy rules of CONTRACT §4.8 apply. Say only what Nexum does.
;
; A label holds about 55 characters per line. The Welcome text has room for 16 lines, the
; Finish text for 5 (the two check boxes follow it).

!define MUI_WELCOMEPAGE_TITLE "Welcome to Nexum"
!define MUI_WELCOMEPAGE_TEXT "Nexum shows what your PC is doing:$\r$\n$\r$\n  •  Temperatures, fan speeds and load, live$\r$\n  •  Drive health and wear$\r$\n  •  A full driver list, with export and backup$\r$\n  •  Frame rates in games, if you turn it on$\r$\n  •  Cache cleanup with a dry run first$\r$\n$\r$\nNo accounts, no telemetry. Nexum goes online only for its own updates from GitHub, and only after you agree.$\r$\n$\r$\nClick Next to continue."

!define MUI_FINISHPAGE_TITLE "Nexum is installed"
!define MUI_FINISHPAGE_TEXT "Windows asks for administrator rights when you start Nexum. Nexum needs them to read hardware sensors.$\r$\n$\r$\nClick Finish to close Setup."

; File properties of the setup program (Explorer > Properties > Details). The template sets
; ProductName, FileDescription, LegalCopyright, FileVersion and ProductVersion; the company
; is the one field it leaves out. Same value as bundle.publisher in tauri.conf.json.
VIAddVersionKey "CompanyName" "Nexum"
