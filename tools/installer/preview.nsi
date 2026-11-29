; Preview-only wizard for looking at the pages of Nexum Setup (src-tauri/installer/README.md).
;
; This is NOT the installer and nothing here ships. It has the same Modern UI 2 settings as
; Tauri's NSIS template (header bitmap on the left, Welcome / Finish bitmap, hooks.nsh,
; English.nsh, the Finish page with its two check boxes), and:
;   * no install section: it writes no file, no registry value and no shortcut;
;   * RequestExecutionLevel user: no administrator rights, no UAC prompt;
;   * the two Finish-page actions do nothing.
; preview.ps1 compiles it into build/installer-preview and shows it on a hidden desktop.
;
; makensis is started in this folder with /DOUT=<exe> /DVERSION=<x.y.z>.

Unicode true
ManifestDPIAware true
ManifestDPIAwareness PerMonitorV2
SetCompressor /SOLID lzma

!include MUI2.nsh
!include "..\..\src-tauri\installer\hooks.nsh"

!define PRODUCTNAME "Nexum"
!define COPYRIGHT "Copyright © 2026 Nexum"

Name "${PRODUCTNAME}"
BrandingText "${COPYRIGHT}"
OutFile "${OUT}"
RequestExecutionLevel user
InstallDir "placeholder\${PRODUCTNAME}"

; hooks.nsh sets the company name; makensis wants the rest of the version block with it.
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "${PRODUCTNAME} Setup preview"
VIAddVersionKey "FileDescription" "${PRODUCTNAME} Setup preview (installs nothing)"
VIAddVersionKey "LegalCopyright" "${COPYRIGHT}"
VIAddVersionKey "FileVersion" "${VERSION}"

!define MUI_ICON "..\..\src-tauri\icons\icon.ico"
!define MUI_UNICON "..\..\src-tauri\icons\icon.ico"
!define MUI_WELCOMEFINISHPAGE_BITMAP "..\..\src-tauri\installer\sidebar.bmp"
!define MUI_HEADERIMAGE
!define MUI_HEADERIMAGE_BITMAP "..\..\src-tauri\installer\header.bmp"

; The pages of the template, in its order. The template's "already installed" page and its
; Start menu page (always skipped for Nexum) are left out, except that the skipped Start menu
; page stays: it is why the install-location page says Next and not Install.
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
Var AppStartMenuFolder
!define MUI_PAGE_CUSTOMFUNCTION_PRE Skip
!insertmacro MUI_PAGE_STARTMENU Application $AppStartMenuFolder
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_NOAUTOCLOSE
!define MUI_FINISHPAGE_SHOWREADME
!define MUI_FINISHPAGE_SHOWREADME_TEXT "$(createDesktop)"
!define MUI_FINISHPAGE_SHOWREADME_FUNCTION Nothing
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_FUNCTION Nothing
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_LANGUAGE "English"
LangString choowHowToInstall 0 ""
!include "..\..\src-tauri\installer\English.nsh"

Function .onInit
  ; Shown on the install-location page only. Nothing is written there.
  StrCpy $INSTDIR "$PROGRAMFILES64\${PRODUCTNAME}"
FunctionEnd

Function Skip
  Abort
FunctionEnd

Function Nothing
FunctionEnd

Section
  ; nothing is installed
SectionEnd
