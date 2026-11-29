#requires -Version 5.1
<#
.SYNOPSIS
  Pictures of the pages of Nexum Setup, without running the installer.

.DESCRIPTION
  The real installer asks for administrator rights and installs Nexum, so it cannot simply be
  started to look at a text change. This script compiles tools/installer/preview.nsi (a
  preview-only wizard with the same Modern UI settings, bitmaps, hooks.nsh and English.nsh, and
  no install section) with the makensis the Tauri bundler downloaded, starts it on a separate,
  never-displayed desktop of this session, and saves what each page draws:

    welcome.png  install-location.png  installed.png  finish.png   (the area below the title bar)

  What it does and does not do:
    * nothing appears on your desktop and nothing can take the keyboard: the wizard's window
      lives on a desktop that is never shown;
    * no keyboard or mouse input is sent. The pages are turned by posting the "Next" command
      to the preview wizard's own window, found by the process id this script started;
    * the preview wizard installs nothing and needs no administrator rights. This script
      refuses to run elevated;
    * on the Finish page it clears one style bit (WS_EX_TRANSPARENT) on the two text labels of
      the preview wizard, because PrintWindow leaves such labels out next to check boxes.

  The pictures show the 100 % layout of this PC's primary display scaling. They are real
  NSIS / Modern UI drawings of the preview wizard, not captures of the installer.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File tools/installer/preview.ps1 -OutDir C:\out\wizard
#>
param(
  [Parameter(Mandatory = $true)][string] $OutDir,
  # makensis.exe; default: the copy the Tauri bundler keeps (present after one `tauri build`).
  [string] $Makensis = (Join-Path $env:LOCALAPPDATA 'tauri\NSIS\makensis.exe')
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if (([Security.Principal.WindowsPrincipal]$identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Start this from a normal shell, not an elevated one.'
}
if (-not (Test-Path -LiteralPath $Makensis)) {
  throw "makensis.exe not found at $Makensis. Run 'npm run tauri -- build' once (the bundler downloads NSIS), or pass -Makensis."
}

$here = $PSScriptRoot
$root = (Resolve-Path (Join-Path $here '..\..')).Path
$version = (Get-Content -LiteralPath (Join-Path $root 'src-tauri\tauri.conf.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw "unexpected version '$version' in src-tauri/tauri.conf.json" }

$buildDir = Join-Path $root 'build\installer-preview'
New-Item -ItemType Directory -Force $buildDir | Out-Null
$exe = Join-Path $buildDir 'nexum-setup-preview.exe'
Remove-Item -LiteralPath $exe -ErrorAction Ignore

# The bundler runs makensis without these two variables as well.
Remove-Item Env:NSISDIR, Env:NSISCONFDIR -ErrorAction Ignore
Push-Location $here
try {
  & $Makensis -INPUTCHARSET UTF8 -OUTPUTCHARSET UTF8 -V2 "/DOUT=$exe" "/DVERSION=$version" preview.nsi
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $exe)) { throw "makensis failed (exit $LASTEXITCODE)" }
} finally {
  Pop-Location
}

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public sealed class NexumWizardPage { public string Name; public int Width, Height; public byte[] Pixels; public string Title; public List<string> Texts = new List<string>(); }

public static class NexumWizardPreview {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct STARTUPINFO { public int cb; public string lpReserved, lpDesktop, lpTitle; public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags; public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError; }
  [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] struct BITMAPINFOHEADER { public int biSize, biWidth, biHeight; public short biPlanes, biBitCount; public int biCompression, biSizeImage, biXPelsPerMeter, biYPelsPerMeter, biClrUsed, biClrImportant; }
  delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);

  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateDesktopW(string name, IntPtr device, IntPtr devmode, int flags, uint access, IntPtr security);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("user32.dll", SetLastError = true)] static extern bool SetThreadDesktop(IntPtr desktop);
  [DllImport("user32.dll")] static extern bool EnumDesktopWindows(IntPtr desktop, EnumProc callback, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, EnumProc callback, IntPtr lParam);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out int pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr hwnd, out RECT rect);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr hwnd, StringBuilder text, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr hwnd, StringBuilder text, int max);
  [DllImport("user32.dll")] static extern IntPtr GetDlgItem(IntPtr hwnd, int id);
  [DllImport("user32.dll")] static extern int GetWindowLongW(IntPtr hwnd, int index);
  [DllImport("user32.dll")] static extern int SetWindowLongW(IntPtr hwnd, int index, int value);
  [DllImport("user32.dll")] static extern bool RedrawWindow(IntPtr hwnd, IntPtr rect, IntPtr region, uint flags);
  [DllImport("user32.dll")] static extern bool PostMessageW(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr hwnd, IntPtr dc, uint flags);
  [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
  [DllImport("gdi32.dll")] static extern IntPtr CreateDIBSection(IntPtr dc, ref BITMAPINFOHEADER info, uint usage, out IntPtr bits, IntPtr section, uint offset);
  [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr dc, IntPtr obj);
  [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr obj);
  [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr dc);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CreateProcessW(string app, StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string directory, ref STARTUPINFO startup, out PROCESS_INFORMATION info);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
  [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr handle, uint code);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr handle, out uint code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

  const int NextButton = 1, TitleLabel = 1201, TextLabel = 1202;

  static string ClassOf(IntPtr hwnd) { StringBuilder s = new StringBuilder(64); GetClassNameW(hwnd, s, 64); return s.ToString(); }
  static string TextOf(IntPtr hwnd) { StringBuilder s = new StringBuilder(2048); GetWindowTextW(hwnd, s, 2048); return s.ToString(); }

  // The wizard: the visible dialog of the process this script started, on the hidden desktop.
  static IntPtr FindWizard(IntPtr desktop, int pid) {
    IntPtr found = IntPtr.Zero;
    EnumDesktopWindows(desktop, delegate(IntPtr hwnd, IntPtr l) {
      int owner; GetWindowThreadProcessId(hwnd, out owner);
      if (owner == pid && IsWindowVisible(hwnd) && ClassOf(hwnd) == "#32770") { found = hwnd; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }

  static IntPtr InnerPage(IntPtr wizard) {
    IntPtr found = IntPtr.Zero;
    EnumChildWindows(wizard, delegate(IntPtr child, IntPtr l) {
      if (IsWindowVisible(child) && ClassOf(child) == "#32770") { found = child; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }

  static NexumWizardPage Capture(IntPtr wizard, string name) {
    NexumWizardPage page = new NexumWizardPage();
    page.Name = name;
    page.Title = TextOf(wizard);
    EnumChildWindows(wizard, delegate(IntPtr child, IntPtr l) {
      string text = TextOf(child);
      if (IsWindowVisible(child) && text.Length > 0) page.Texts.Add(ClassOf(child) + ": " + text.Replace("\r\n", " / "));
      return true;
    }, IntPtr.Zero);
    RECT r; GetClientRect(wizard, out r);
    page.Width = r.R; page.Height = r.B;
    BITMAPINFOHEADER info = new BITMAPINFOHEADER();
    info.biSize = Marshal.SizeOf(typeof(BITMAPINFOHEADER)); info.biWidth = r.R; info.biHeight = -r.B; info.biPlanes = 1; info.biBitCount = 32;
    IntPtr bits;
    IntPtr dc = CreateCompatibleDC(IntPtr.Zero);
    IntPtr dib = CreateDIBSection(dc, ref info, 0, out bits, IntPtr.Zero, 0);
    IntPtr old = SelectObject(dc, dib);
    bool ok = PrintWindow(wizard, dc, 1 /* PW_CLIENTONLY */);
    page.Pixels = new byte[r.R * r.B * 4];
    Marshal.Copy(bits, page.Pixels, 0, page.Pixels.Length);
    SelectObject(dc, old); DeleteObject(dib); DeleteDC(dc);
    if (!ok) throw new Exception("PrintWindow failed for the " + name + " page");
    return page;
  }

  public static List<NexumWizardPage> Run(string exe, string desktopName, out uint exitCode) {
    List<NexumWizardPage> pages = new List<NexumWizardPage>();
    IntPtr desktop = CreateDesktopW(desktopName, IntPtr.Zero, IntPtr.Zero, 0, 0x10000000 /* GENERIC_ALL */, IntPtr.Zero);
    if (desktop == IntPtr.Zero) throw new Exception("CreateDesktop failed: " + Marshal.GetLastWin32Error());
    STARTUPINFO startup = new STARTUPINFO();
    startup.cb = Marshal.SizeOf(typeof(STARTUPINFO));
    startup.lpDesktop = "WinSta0\\" + desktopName;
    PROCESS_INFORMATION process;
    if (!CreateProcessW(exe, null, IntPtr.Zero, IntPtr.Zero, false, 0, IntPtr.Zero, System.IO.Path.GetDirectoryName(exe), ref startup, out process)) {
      int error = Marshal.GetLastWin32Error();
      CloseDesktop(desktop);
      throw new Exception("the preview wizard could not be started: " + error);
    }
    Exception failure = null;
    // Windows of a desktop can only be reached from a thread that is on that desktop.
    Thread worker = new Thread(delegate() {
      try {
        if (!SetThreadDesktop(desktop)) throw new Exception("SetThreadDesktop failed: " + Marshal.GetLastWin32Error());
        IntPtr wizard = IntPtr.Zero;
        for (int i = 0; i < 100 && wizard == IntPtr.Zero; i++) { Thread.Sleep(200); wizard = FindWizard(desktop, process.dwProcessId); }
        if (wizard == IntPtr.Zero) throw new Exception("the preview wizard showed no window");
        string[] names = { "welcome", "install-location", "installed", "finish" };
        for (int i = 0; i < names.Length; i++) {
          Thread.Sleep(1500);
          if (names[i] == "finish") {
            IntPtr inner = InnerPage(wizard);
            foreach (int id in new int[] { TitleLabel, TextLabel }) {
              IntPtr label = GetDlgItem(inner, id);
              if (label != IntPtr.Zero) SetWindowLongW(label, -20 /* GWL_EXSTYLE */, GetWindowLongW(label, -20) & ~0x20 /* WS_EX_TRANSPARENT */);
            }
            RedrawWindow(wizard, IntPtr.Zero, IntPtr.Zero, 0x0185 /* invalidate, erase, all children, update now */);
            Thread.Sleep(500);
          }
          pages.Add(Capture(wizard, names[i]));
          // WM_COMMAND from the Next / Finish button. On the last page the wizard closes itself.
          PostMessageW(wizard, 0x0111, (IntPtr)NextButton, GetDlgItem(wizard, NextButton));
        }
      } catch (Exception e) { failure = e; }
    });
    worker.Start();
    worker.Join(90000);
    if (WaitForSingleObject(process.hProcess, 10000) != 0) {
      // Only ever the process started above, by its handle.
      TerminateProcess(process.hProcess, 1);
      WaitForSingleObject(process.hProcess, 5000);
      if (failure == null) failure = new Exception("the preview wizard did not close by itself and was stopped");
    }
    GetExitCodeProcess(process.hProcess, out exitCode);
    CloseHandle(process.hThread); CloseHandle(process.hProcess);
    CloseDesktop(desktop);
    if (failure != null) throw failure;
    return pages;
  }
}
'@

Add-Type -AssemblyName System.Drawing
New-Item -ItemType Directory -Force $OutDir | Out-Null
$OutDir = (Resolve-Path -LiteralPath $OutDir).Path

$exitCode = [uint32]0
$pages = [NexumWizardPreview]::Run($exe, "NexumSetupPreview$PID", [ref]$exitCode)
foreach ($page in $pages) {
  $file = Join-Path $OutDir "$($page.Name).png"
  $bitmap = New-Object System.Drawing.Bitmap $page.Width, $page.Height, ([System.Drawing.Imaging.PixelFormat]::Format32bppRgb)
  $area = New-Object System.Drawing.Rectangle 0, 0, $page.Width, $page.Height
  $data = $bitmap.LockBits($area, [System.Drawing.Imaging.ImageLockMode]::WriteOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppRgb)
  [Runtime.InteropServices.Marshal]::Copy($page.Pixels, 0, $data.Scan0, $page.Pixels.Length)
  $bitmap.UnlockBits($data)
  $bitmap.Save($file, [System.Drawing.Imaging.ImageFormat]::Png)
  $bitmap.Dispose()
  Write-Host "$file  ($($page.Width) x $($page.Height), window title '$($page.Title.Trim())')"
  foreach ($text in $page.Texts) { Write-Host "    $text" }
}
if ($exitCode -ne 0) { throw "the preview wizard ended with exit code $exitCode" }
Write-Host "Done: $($pages.Count) pages. The preview wizard has closed (exit code 0); nothing was installed."
