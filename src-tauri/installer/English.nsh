; Nexum Setup: the English texts of Tauri's own installer pages and messages
; (bundle > windows > nsis > customLanguageFiles, CONTRACT §7 item 20).
;
; This file REPLACES the English.nsh built into the Tauri bundler, so it must define every
; LangString the bundler's file defines: a missing one is an empty text in the installer.
; .github/scripts/check-installer.mjs compares the two lists with the Tauri CLI that is
; installed. The texts started as a copy of tauri-bundler 2.10.6 (MIT / Apache-2.0).
;
; Changed against the bundler's texts:
;   * a running Nexum is "closed", not "killed";
;   * "Reinstall Nexum" instead of "Add/Reinstall components" (Nexum has no components);
;   * the check box of the uninstaller says what it removes: the settings. The drive history
;     and cleanup logs in %LOCALAPPDATA%\Nexum and the files in Documents\Nexum stay.
;
; {{product_name}} is filled in by the installer at run time; ${PRODUCTNAME} and ${VERSION} by
; makensis. The copy rules of CONTRACT §4.8 apply.

LangString addOrReinstall ${LANG_ENGLISH} "Reinstall ${PRODUCTNAME}"
LangString alreadyInstalled ${LANG_ENGLISH} "Already Installed"
LangString alreadyInstalledLong ${LANG_ENGLISH} "${PRODUCTNAME} ${VERSION} is already installed. Select the operation you want to perform and click Next to continue."
LangString appRunning ${LANG_ENGLISH} "{{product_name}} is running. Close it, then try again."
LangString noPermissionToCloseApp ${LANG_ENGLISH} "Setup could not close {{product_name}}. Close it, then try again."
LangString appRunningOkKill ${LANG_ENGLISH} "{{product_name}} is running.$\nClick OK to close it and continue."
LangString chooseMaintenanceOption ${LANG_ENGLISH} "Choose the maintenance option to perform."
LangString chooseHowToInstall ${LANG_ENGLISH} "Choose how you want to install ${PRODUCTNAME}."
LangString createDesktop ${LANG_ENGLISH} "Create desktop shortcut"
LangString dontUninstall ${LANG_ENGLISH} "Do not uninstall"
LangString dontUninstallDowngrade ${LANG_ENGLISH} "Do not uninstall (installing an older version over a newer one is disabled for this installer)"
LangString failedToKillApp ${LANG_ENGLISH} "Setup could not close {{product_name}}. Close it, then try again."
LangString installingWebview2 ${LANG_ENGLISH} "Installing WebView2..."
LangString newerVersionInstalled ${LANG_ENGLISH} "A newer version of ${PRODUCTNAME} is already installed. Installing an older version over it is not recommended. If you really want this older version, uninstall the current version first. Select the operation you want to perform and click Next to continue."
LangString older ${LANG_ENGLISH} "older"
LangString olderOrUnknownVersionInstalled ${LANG_ENGLISH} "An $R4 version of ${PRODUCTNAME} is installed on this PC. It is recommended that you uninstall the current version before installing. Select the operation you want to perform and click Next to continue."
LangString silentDowngrades ${LANG_ENGLISH} "Installing an older version over a newer one is disabled for this installer. Run the installer without the silent option instead.$\n"
LangString unableToUninstall ${LANG_ENGLISH} "Unable to uninstall."
LangString uninstallApp ${LANG_ENGLISH} "Uninstall ${PRODUCTNAME}"
LangString uninstallBeforeInstalling ${LANG_ENGLISH} "Uninstall before installing"
LangString unknown ${LANG_ENGLISH} "unknown"
LangString webview2AbortError ${LANG_ENGLISH} "WebView2 could not be installed. ${PRODUCTNAME} cannot run without it. Try running the installer again."
LangString webview2DownloadError ${LANG_ENGLISH} "Error: downloading WebView2 failed - $0"
LangString webview2DownloadSuccess ${LANG_ENGLISH} "WebView2 bootstrapper downloaded successfully"
LangString webview2Downloading ${LANG_ENGLISH} "Downloading WebView2 bootstrapper..."
LangString webview2InstallError ${LANG_ENGLISH} "Error: installing WebView2 failed with exit code $1"
LangString webview2InstallSuccess ${LANG_ENGLISH} "WebView2 installed successfully"
LangString deleteAppData ${LANG_ENGLISH} "Also delete the settings of ${PRODUCTNAME}"
