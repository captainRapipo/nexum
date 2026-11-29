#requires -Version 7
<#
.SYNOPSIS
  Local test rig for the real Nexum window (Tauri + WebView2), next to an installed Nexum.

.DESCRIPTION
  Builds, starts, drives, captures and stops the "devtest" build of Nexum. Read
  tools/dev/README.md first. In short, the devtest build:
    * is a debug build with the cargo feature `devtest` and tools/dev/tauri.devtest.conf.json;
    * runs as a standard user (asInvoker manifest), never elevated, never a UAC prompt;
    * has its own identifier, single-instance key and data folders;
    * is driven through the WebView2 DevTools port only. This script sends no keyboard or
      mouse input and never touches a process it did not start;
    * must not take the keyboard focus. In the background and noactivate modes it is started
      outside this shell's process tree (through WMI), so Windows gives it no right to come to
      the front, and it refuses to start if it has that right all the same. start / again /
      capture check the result: if the test window is the foreground window, the build is quit
      at once and the command fails (exit code 3).

  Commands:
    build     sidecar + frontend + NexumDevTest.exe (debug, no installer)
    start     start it without taking the focus, wait until the UI is ready
              (-Minimized: started with --minimized, the window stays hidden in the tray)
    again     start it a second time: the running instance shows its window (the path of the
              tray's "Show Nexum" and of a second launch), the second process exits at once.
              Needs a build started in background or noactivate mode.
    status    processes, window geometry and state, data folders (JSON)
    wait      wait until the UI is ready
    goto      open a view:            devtest.ps1 goto sensors
    shot      page screenshot (CDP):  devtest.ps1 shot C:\out\sensors.png
    frame     window screenshot incl. title bar (PrintWindow): devtest.ps1 frame C:\out\w.png
    eval      JavaScript in the page: devtest.ps1 eval "document.title"
    info      page facts (viewport, DPR, fonts, scrollbar width) as JSON
    resize    set the client size:    devtest.ps1 resize -Width 1280 -Height 800
    capture   every view at every size: devtest.ps1 capture -OutDir C:\out
    stop      quit it through the normal quit path, check that nothing is left
    clean     delete the test build's own data folders (not running only)

.EXAMPLE
  pwsh tools/dev/devtest.ps1 build
  pwsh tools/dev/devtest.ps1 start
  pwsh tools/dev/devtest.ps1 capture -OutDir "$env:TEMP\nexum-shots" -Sizes default,1280x800
  pwsh tools/dev/devtest.ps1 stop
#>
[CmdletBinding()]
param(
  [Parameter(Position = 0)]
  [ValidateSet('build', 'start', 'again', 'status', 'wait', 'goto', 'shot', 'frame', 'eval', 'info', 'resize', 'capture', 'stop', 'clean', 'help')]
  [string] $Command = 'help',

  # goto: view id. shot / frame: output file. eval: expression.
  [Parameter(Position = 1)]
  [string] $Arg,

  # DevTools port of the test build (127.0.0.1 only).
  [int] $Port = 9333,

  # start: background = behind every other window; noactivate = without the keyboard focus, as
  # high as Windows lets a program in the background go (under the active window); normal = show
  # and focus like the released app (takes the focus).
  [ValidateSet('background', 'noactivate', 'normal')]
  [string] $Show = 'background',

  # start: capture this many window frames right after the window appears (start-up flashes).
  [int] $StartupFrames = 0,

  # capture / start -StartupFrames: output folder (default build/devtest/shots).
  [string] $OutDir,

  # capture: client sizes. "default" is the size the window has now.
  [string[]] $Sizes = @('default', '1280x800'),

  # capture: views (default: all eight).
  [string[]] $Views,

  # resize: client (content) size in physical pixels.
  [int] $Width,
  [int] $Height,

  # goto / capture: wait after a view is shown, so its data can arrive.
  [int] $SettleMs = 3000,

  # build: reuse src-tauri/binaries and build/agent instead of publishing the sidecar again.
  [switch] $SkipSidecar,

  # start / again: pass --minimized (start: the window stays hidden in the tray; again: a
  # second launch with --minimized must leave the running instance as it is).
  [switch] $Minimized
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# "pwsh -File" hands "a,b" over as one string: accept both forms.
$Sizes = @($Sizes | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
$Views = @($Views | Where-Object { $_ } | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })

# ------------------------------------------------------------------------------------------
# Names. The test build's identity is fixed here and in tools/dev/tauri.devtest.conf.json,
# src-tauri/src/devtest.rs and src-tauri/src/util.rs (DATA_DIR).
# ------------------------------------------------------------------------------------------
$Identifier = 'net.nexum.monitor.devtest'
$DataDirName = 'NexumDevTest'
$ExeName = 'NexumDevTest.exe'
$AllViews = @('dashboard', 'sensors', 'system', 'storage', 'cooling', 'drivers', 'gaming', 'cleaner')

$Repo = (Resolve-Path (Join-Path $PSScriptRoot '..' '..')).Path
$StateDir = Join-Path $Repo 'build' 'devtest'
$StateFile = Join-Path $StateDir 'run.json'
$Config = Join-Path $PSScriptRoot 'tauri.devtest.conf.json'
$Cdp = Join-Path $PSScriptRoot 'cdp.mjs'
$TargetDir = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { Join-Path $Repo 'src-tauri' 'target' }
$Exe = Join-Path $TargetDir 'debug' $ExeName

# The test build's own folders. Nothing else is ever created, changed or deleted by this script.
$TestFolders = @(
  (Join-Path $env:APPDATA $Identifier),
  (Join-Path $env:LOCALAPPDATA $Identifier),
  (Join-Path $env:LOCALAPPDATA $DataDirName)
)
# Settings file of an installed Nexum. Only its timestamp is read, to show it did not move.
$InstalledSettings = Join-Path $env:APPDATA 'net.nexum.monitor' 'settings.json'

# ------------------------------------------------------------------------------------------
# Win32. Reading window state, PrintWindow on the test window, and one SetWindowPos (resize,
# SWP_NOACTIVATE) on the test window. No input, no focus change, no window messages.
# ------------------------------------------------------------------------------------------
if (-not ('NexumDevTest.Win32' -as [type])) {
  Add-Type -Namespace NexumDevTest -Name Win32 -MemberDefinition @'
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] public struct MONITORINFO { public int cbSize; public RECT rcMonitor; public RECT rcWork; public uint dwFlags; }
    public delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT r);
    [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hwnd, out RECT r);
    [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr hwnd, ref POINT p);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hwnd, uint cmd);
    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] public static extern IntPtr GetWindowLongPtr(IntPtr hwnd, int index);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hwnd, System.Text.StringBuilder s, int max);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr hwnd, System.Text.StringBuilder s, int max);
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint flags);
    [DllImport("user32.dll")] public static extern bool GetMonitorInfoW(IntPtr mon, ref MONITORINFO mi);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] public static extern IntPtr SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out RECT value, int size);
    [DllImport("dwmapi.dll", EntryPoint = "DwmGetWindowAttribute")] public static extern int DwmGetWindowAttributeInt(IntPtr hwnd, int attr, out int value, int size);

    public static System.Collections.Generic.List<IntPtr> TopLevelWindows(uint pid) {
      var list = new System.Collections.Generic.List<IntPtr>();
      EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); if (p == pid) list.Add(h); return true; }, IntPtr.Zero);
      return list;
    }
'@
}
# Per-monitor DPI aware (-4), so every rectangle is in physical pixels. Fails harmlessly when
# the host already chose an awareness.
[void][NexumDevTest.Win32]::SetProcessDpiAwarenessContext([IntPtr]::new(-4))
Add-Type -AssemblyName System.Drawing.Common -ErrorAction SilentlyContinue

function Write-Step([string] $text) { Write-Host "[devtest] $text" }

function Assert-NotElevated {
  $me = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
  if ($me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'This shell runs with administrator rights. The test build must be started from a normal shell (it refuses to run elevated).'
  }
}

# Facts read from the exe file itself, so a wrong build is never started.
function Get-ExeFacts([string] $path) {
  if (-not (Test-Path -LiteralPath $path)) { return $null }
  $text = [Text.Encoding]::Latin1.GetString([IO.File]::ReadAllBytes($path))
  $level = if ($text -match "requestedExecutionLevel\s+level=['""]([A-Za-z]+)['""]") { $Matches[1] } else { $null }
  $item = Get-Item -LiteralPath $path
  [pscustomobject]@{
    path           = $path
    bytes          = $item.Length
    builtUtc       = $item.LastWriteTimeUtc.ToString('o')
    executionLevel = $level
    hasIdentifier  = $text.Contains($Identifier)
  }
}

function Assert-TestExe {
  $facts = Get-ExeFacts $Exe
  if (-not $facts) { throw "$Exe does not exist. Run: pwsh tools/dev/devtest.ps1 build" }
  if ($facts.executionLevel -ne 'asInvoker') {
    throw "$Exe asks for '$($facts.executionLevel)', not 'asInvoker'. It is not the devtest build and will not be started."
  }
  if (-not $facts.hasIdentifier) { throw "$Exe does not carry the identifier $Identifier. It will not be started." }
  $facts
}

function Read-State {
  if (-not (Test-Path -LiteralPath $StateFile)) { return $null }
  Get-Content -LiteralPath $StateFile -Raw | ConvertFrom-Json
}

# ConvertFrom-Json turns ISO time stamps into DateTime values; a state file may hold either.
function ConvertTo-UtcTime($value) {
  if ($null -eq $value) { return $null }
  if ($value -is [datetime]) { return $value.ToUniversalTime() }
  [datetime]::Parse([string]$value, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime()
}

function Test-SameTime($a, $b) {
  $x = ConvertTo-UtcTime $a; $y = ConvertTo-UtcTime $b
  if ($null -eq $x -or $null -eq $y) { return ($null -eq $x -and $null -eq $y) }
  $x.Ticks -eq $y.Ticks
}

# The process this script started, or $null. A reused pid is told apart by its start time.
function Get-TestProcess($state) {
  if (-not $state) { return $null }
  $p = Get-Process -Id $state.pid -ErrorAction SilentlyContinue
  if (-not $p) { return $null }
  try {
    if ($p.ProcessName -ne [IO.Path]::GetFileNameWithoutExtension($ExeName)) { return $null }
    if ([math]::Abs(($p.StartTime.ToUniversalTime() - (ConvertTo-UtcTime $state.startedUtc)).TotalSeconds) -gt 2) { return $null }
  } catch { return $null }
  $p
}

function Require-Running {
  $state = Read-State
  $p = Get-TestProcess $state
  if (-not $p) { throw 'The test build is not running. Run: pwsh tools/dev/devtest.ps1 start' }
  $state
}

# Every process below the given pid (the sensor service, WebView2), by parent links.
function Get-Descendants([int] $rootPid) {
  $all = @(Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, Name, CreationDate)
  $root = $all | Where-Object { $_.ProcessId -eq $rootPid } | Select-Object -First 1
  if (-not $root) { return @() }
  $out = [System.Collections.Generic.List[object]]::new()
  $queue = [System.Collections.Generic.Queue[object]]::new()
  $queue.Enqueue($root)
  while ($queue.Count) {
    $parent = $queue.Dequeue()
    foreach ($c in $all) {
      # A child is never older than its parent: guards against a reused parent pid.
      if ($c.ParentProcessId -eq $parent.ProcessId -and $c.ProcessId -ne $parent.ProcessId -and $c.CreationDate -ge $parent.CreationDate) {
        $out.Add([pscustomobject]@{ pid = [int]$c.ProcessId; parent = [int]$c.ParentProcessId; name = $c.Name; startedUtc = $c.CreationDate.ToUniversalTime().ToString('o') })
        $queue.Enqueue($c)
      }
    }
  }
  $out.ToArray()
}

function Get-MainWindow([int] $procId) {
  $best = [IntPtr]::Zero
  $bestArea = -1
  foreach ($h in [NexumDevTest.Win32]::TopLevelWindows([uint32]$procId)) {
    $cls = [Text.StringBuilder]::new(256)
    [void][NexumDevTest.Win32]::GetClassNameW($h, $cls, 256)
    if ($cls.ToString() -ne 'Tauri Window') { continue }
    $r = [NexumDevTest.Win32+RECT]::new()
    [void][NexumDevTest.Win32]::GetWindowRect($h, [ref]$r)
    $area = ($r.Right - $r.Left) * ($r.Bottom - $r.Top)
    if ($area -gt $bestArea) { $best = $h; $bestArea = $area }
  }
  $best
}

function ConvertTo-Rect($r) { [ordered]@{ x = $r.Left; y = $r.Top; width = $r.Right - $r.Left; height = $r.Bottom - $r.Top } }

function Get-WindowInfo([IntPtr] $hwnd) {
  $w = [NexumDevTest.Win32]
  $wr = [NexumDevTest.Win32+RECT]::new(); [void]$w::GetWindowRect($hwnd, [ref]$wr)
  $cr = [NexumDevTest.Win32+RECT]::new(); [void]$w::GetClientRect($hwnd, [ref]$cr)
  $origin = [NexumDevTest.Win32+POINT]::new(); [void]$w::ClientToScreen($hwnd, [ref]$origin)
  $fr = [NexumDevTest.Win32+RECT]::new()
  $hasFrame = $w::DwmGetWindowAttribute($hwnd, 9, [ref]$fr, 16) -eq 0   # DWMWA_EXTENDED_FRAME_BOUNDS
  if (-not $hasFrame) { $fr = $wr }
  $cloaked = 0; [void]$w::DwmGetWindowAttributeInt($hwnd, 14, [ref]$cloaked, 4)   # DWMWA_CLOAKED
  $ncr = 0; [void]$w::DwmGetWindowAttributeInt($hwnd, 1, [ref]$ncr, 4)            # DWMWA_NCRENDERING_ENABLED
  $style = [uint32]($w::GetWindowLongPtr($hwnd, -16).ToInt64() -band 0xFFFFFFFFL)
  $ex = [uint32]($w::GetWindowLongPtr($hwnd, -20).ToInt64() -band 0xFFFFFFFFL)
  $title = [Text.StringBuilder]::new(512); [void]$w::GetWindowTextW($hwnd, $title, 512)
  $cls = [Text.StringBuilder]::new(256); [void]$w::GetClassNameW($hwnd, $cls, 256)
  $dpi = $w::GetDpiForWindow($hwnd)
  $mi = [NexumDevTest.Win32+MONITORINFO]::new(); $mi.cbSize = 40
  [void]$w::GetMonitorInfoW($w::MonitorFromWindow($hwnd, 2), [ref]$mi)
  # Windows above this one in the z-order that are visible (0 = it is the top window).
  $above = 0; $cur = $w::GetWindow($hwnd, 3)   # GW_HWNDPREV
  while ($cur -ne [IntPtr]::Zero -and $above -lt 10000) { if ($w::IsWindowVisible($cur)) { $above++ }; $cur = $w::GetWindow($cur, 3) }
  $flag = { param($value, $bit) ($value -band $bit) -ne 0 }
  [ordered]@{
    hwnd            = ('0x{0:X}' -f $hwnd.ToInt64())
    class           = $cls.ToString()
    title           = $title.ToString()
    visible         = $w::IsWindowVisible($hwnd)
    minimized       = $w::IsIconic($hwnd)
    maximized       = $w::IsZoomed($hwnd)
    foreground      = ($w::GetForegroundWindow() -eq $hwnd)
    cloaked         = $cloaked
    visibleWindowsAbove = $above
    dpi             = $dpi
    scale           = [math]::Round($dpi / 96, 4)
    windowRect      = ConvertTo-Rect $wr
    frameRect       = ConvertTo-Rect $fr
    clientRect      = [ordered]@{ x = $origin.X; y = $origin.Y; width = $cr.Right; height = $cr.Bottom }
    # Non-client area as DWM draws it: the title bar is top, the rest are borders.
    nonClient       = [ordered]@{
      top    = $origin.Y - $fr.Top
      left   = $origin.X - $fr.Left
      right  = $fr.Right - ($origin.X + $cr.Right)
      bottom = $fr.Bottom - ($origin.Y + $cr.Bottom)
    }
    # Invisible resize borders around the visible frame (window rectangle minus frame).
    invisibleBorder = [ordered]@{ left = $fr.Left - $wr.Left; top = $fr.Top - $wr.Top; right = $wr.Right - $fr.Right; bottom = $wr.Bottom - $fr.Bottom }
    style           = ('0x{0:X8}' -f $style)
    exStyle         = ('0x{0:X8}' -f $ex)
    styleFlags      = [ordered]@{
      caption     = (& $flag $style 0x00C00000)
      thickFrame  = (& $flag $style 0x00040000)
      sysMenu     = (& $flag $style 0x00080000)
      minimizeBox = (& $flag $style 0x00020000)
      maximizeBox = (& $flag $style 0x00010000)
      popup       = (& $flag $style 0x80000000)
      topmost     = (& $flag $ex 0x00000008)
      layered     = (& $flag $ex 0x00080000)
      noRedirectionBitmap = (& $flag $ex 0x00200000)
      noActivate  = (& $flag $ex 0x08000000)
    }
    dwmNonClientRendering = ($ncr -ne 0)
    monitor         = [ordered]@{ bounds = ConvertTo-Rect $mi.rcMonitor; workArea = ConvertTo-Rect $mi.rcWork }
  }
}

# Window screenshot through PrintWindow (PW_RENDERFULLCONTENT): works while the window is
# covered, never needs the focus. Cropped to the frame DWM draws (no invisible borders).
function Get-FrameBitmap([IntPtr] $hwnd) {
  $w = [NexumDevTest.Win32]
  if ($w::IsIconic($hwnd)) { throw 'The window is minimized: there is no frame to capture.' }
  $wr = [NexumDevTest.Win32+RECT]::new(); [void]$w::GetWindowRect($hwnd, [ref]$wr)
  $fr = [NexumDevTest.Win32+RECT]::new()
  if ($w::DwmGetWindowAttribute($hwnd, 9, [ref]$fr, 16) -ne 0) { $fr = $wr }
  $width = $wr.Right - $wr.Left; $height = $wr.Bottom - $wr.Top
  $bmp = [System.Drawing.Bitmap]::new($width, $height, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  try {
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
      $hdc = $g.GetHdc()
      try { $ok = $w::PrintWindow($hwnd, $hdc, 2) } finally { $g.ReleaseHdc($hdc) }
    } finally { $g.Dispose() }
    if (-not $ok) { throw 'PrintWindow failed.' }
    $crop = [System.Drawing.Rectangle]::new($fr.Left - $wr.Left, $fr.Top - $wr.Top, $fr.Right - $fr.Left, $fr.Bottom - $fr.Top)
    $crop = [System.Drawing.Rectangle]::Intersect($crop, [System.Drawing.Rectangle]::new(0, 0, $width, $height))
    $bmp.Clone($crop, $bmp.PixelFormat)
  } finally { $bmp.Dispose() }
}

# Saves a frame bitmap as PNG and returns a few of its pixels, so a flash or an empty frame
# shows up in the log without opening the file.
function Save-Bitmap($bitmap, [string] $file) {
  $full = [IO.Path]::GetFullPath($file)
  [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($full))
  $bitmap.Save($full, [System.Drawing.Imaging.ImageFormat]::Png)
  $sample = { param($x, $y) $c = $bitmap.GetPixel([math]::Min($bitmap.Width - 1, [math]::Max(0, $x)), [math]::Min($bitmap.Height - 1, [math]::Max(0, $y))); '#{0:X2}{1:X2}{2:X2}' -f $c.R, $c.G, $c.B }
  [ordered]@{
    file = $full; width = $bitmap.Width; height = $bitmap.Height
    titleBarPixel = (& $sample ([int]($bitmap.Width / 2)) 12)
    sidebarPixel  = (& $sample 20 ([int]($bitmap.Height / 2)))
    centrePixel   = (& $sample ([int]($bitmap.Width / 2)) ([int]($bitmap.Height / 2)))
  }
}

function Save-Frame([IntPtr] $hwnd, [string] $file) {
  $bitmap = Get-FrameBitmap $hwnd
  try { Save-Bitmap $bitmap $file } finally { $bitmap.Dispose() }
}

function Invoke-Cdp([string[]] $cdpArgs, [int] $port, [switch] $Quiet) {
  $out = & node $Cdp @cdpArgs --port $port
  if ($LASTEXITCODE -ne 0) { throw "cdp.mjs $($cdpArgs -join ' ') failed (exit $LASTEXITCODE)" }
  if (-not $Quiet) { $out }
}

function Get-FolderReport {
  foreach ($f in $TestFolders) {
    $exists = Test-Path -LiteralPath $f
    [ordered]@{
      path    = $f
      exists  = $exists
      entries = [string[]]@(if ($exists) { Get-ChildItem -LiteralPath $f -Force | ForEach-Object { $_.Name } })
    }
  }
}

function Get-InstalledSettingsStamp {
  if (Test-Path -LiteralPath $InstalledSettings) { (Get-Item -LiteralPath $InstalledSettings).LastWriteTimeUtc.ToString('o') } else { $null }
}

function Get-Status {
  $state = Read-State
  $p = Get-TestProcess $state
  $hwnd = if ($p) { Get-MainWindow $p.Id } else { [IntPtr]::Zero }
  $stampNow = Get-InstalledSettingsStamp
  [ordered]@{
    running   = [bool]$p
    pid       = if ($p) { $p.Id } else { $null }
    port      = if ($state) { $state.port } else { $null }
    show      = if ($state) { $state.show } else { $null }
    startedUtc = if ($state) { $state.startedUtc } else { $null }
    exe       = Get-ExeFacts $Exe
    children  = if ($p) { @(Get-Descendants $p.Id) } else { @() }
    window    = if ($hwnd -ne [IntPtr]::Zero) { Get-WindowInfo $hwnd } else { $null }
    testFolders = @(Get-FolderReport)
    installedSettings = [ordered]@{
      lastWriteUtcAtStart = if ($state) { $state.installedSettingsStamp } else { $null }
      lastWriteUtcNow     = $stampNow
      unchanged           = if ($state) { Test-SameTime $state.installedSettingsStamp $stampNow } else { $null }
    }
    log       = if ($state) { $state.log } else { $null }
  }
}

# Starts the test build and returns its process object.
#
# In background and noactivate mode the build is created by the WMI service, not by this shell.
# Windows lets a new process come to the front when one of its parent processes is the
# application the person is working in, and a terminal inside that application is such a parent.
# A process created through WMI has the WMI host as its parent: same user, same session, same
# rights, no claim to the foreground. (The build checks that itself and exits with code 66 if it
# may take the foreground.) WMI gives the new process exactly the environment it is handed, so
# this shell's whole environment is passed on, with $vars on top ($null removes a variable).
#
# In normal mode the build is a plain child process: it is meant to take the focus.
function Start-TestExe([hashtable] $vars, [string[]] $arguments, [string] $show) {
  $workDir = Split-Path $Exe -Parent
  if ($show -eq 'normal') {
    $saved = @{}
    foreach ($k in $vars.Keys) { $saved[$k] = [Environment]::GetEnvironmentVariable($k); [Environment]::SetEnvironmentVariable($k, $vars[$k]) }
    try {
      # No redirection on purpose: Start-Process then goes through the shell, and the new
      # process inherits none of this script's handles (a caller that pipes this script's
      # output would otherwise wait for the test build to exit). The build writes its own
      # log file (NEXUM_DEVTEST_LOG).
      $startArgs = @{ FilePath = $Exe; WorkingDirectory = $workDir; PassThru = $true }
      if ($arguments) { $startArgs.ArgumentList = $arguments }
      return Start-Process @startArgs
    } finally {
      foreach ($k in $saved.Keys) { [Environment]::SetEnvironmentVariable($k, $saved[$k]) }
    }
  }
  $map = [ordered]@{}
  foreach ($e in [Environment]::GetEnvironmentVariables().GetEnumerator()) { $map[[string]$e.Key] = [string]$e.Value }
  foreach ($k in $vars.Keys) { if ($null -eq $vars[$k]) { $map.Remove($k) } else { $map[$k] = [string]$vars[$k] } }
  $envList = [string[]]@($map.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" })
  $startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ EnvironmentVariables = $envList }
  $commandLine = '"' + $Exe + '"' + $(if ($arguments) { ' ' + ($arguments -join ' ') } else { '' })
  $created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $commandLine; CurrentDirectory = $workDir; ProcessStartupInformation = $startup }
  if ($created.ReturnValue -ne 0) {
    throw "The test build could not be started through WMI (Win32_Process.Create returned $($created.ReturnValue)). It is not started any other way in '$show' mode: a child of this shell could take the keyboard focus."
  }
  try { [Diagnostics.Process]::GetProcessById([int]$created.ProcessId) }
  catch { [pscustomobject]@{ Id = [int]$created.ProcessId; HasExited = $true; ExitCode = $null; Gone = $true } }
}

# True when the foreground window (the one that gets the keyboard) belongs to the test build.
# Read-only: GetForegroundWindow and the id of the process that owns it.
function Test-HasForeground([int] $procId) {
  $fg = [NexumDevTest.Win32]::GetForegroundWindow()
  if ($fg -eq [IntPtr]::Zero) { return $false }
  [uint32] $owner = 0
  [void][NexumDevTest.Win32]::GetWindowThreadProcessId($fg, [ref]$owner)
  $owner -eq [uint32]$procId
}

# Quits the test build through its normal quit path and checks that nothing is left.
# Returns the report that `stop` prints.
function Stop-TestBuild($state, $p) {
  $children = @(Get-Descendants $p.Id)
  # The normal quit path (src-tauri/src/devtest.rs watches for this file): the sensor
  # service gets its shutdown command, the WebView closes.
  Set-Content -LiteralPath $state.quitFile -Value 'quit' -Encoding ascii
  $how = 'quit'
  if (-not $p.WaitForExit(20000)) {
    Write-Warning "pid $($p.Id) did not quit within 20 s: ending it."
    Stop-Process -Id $p.Id -Force
    [void]$p.WaitForExit(10000)
    $how = 'ended by force'
  }
  # Children end on their own once the parent is gone. Anything left is ended by pid, and
  # only when that pid still is the same process (same name, same start time).
  $left = @()
  $deadline = (Get-Date).AddSeconds(15)
  do {
    $left = @(foreach ($c in $children) {
        $cp = Get-Process -Id $c.pid -ErrorAction SilentlyContinue
        if ($cp -and "$($cp.ProcessName).exe" -eq $c.name -and [math]::Abs(($cp.StartTime.ToUniversalTime() - (ConvertTo-UtcTime $c.startedUtc)).TotalSeconds) -le 2) { $c }
      })
    if ($left.Count -eq 0) { break }
    Start-Sleep -Milliseconds 300
  } while ((Get-Date) -lt $deadline)
  foreach ($c in $left) {
    Write-Warning "child $($c.name) (pid $($c.pid)) was still running: ending it."
    Stop-Process -Id $c.pid -Force -ErrorAction SilentlyContinue
  }
  Remove-Item -LiteralPath $state.quitFile -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $StateFile -Force -ErrorAction SilentlyContinue
  $stampNow = Get-InstalledSettingsStamp
  [ordered]@{
    stopped       = $how
    pid           = $p.Id
    children      = @($children | ForEach-Object { "$($_.name) ($($_.pid))" })
    endedByForce  = @($left | ForEach-Object { "$($_.name) ($($_.pid))" })
    stillRunning  = @($children + @([pscustomobject]@{ pid = $p.Id; name = $ExeName }) | Where-Object { Get-Process -Id $_.pid -ErrorAction SilentlyContinue } | ForEach-Object { "$($_.name) ($($_.pid))" })
    testFolders   = @(Get-FolderReport)
    installedSettings = [ordered]@{ lastWriteUtcAtStart = $state.installedSettingsStamp; lastWriteUtcNow = $stampNow; unchanged = (Test-SameTime $state.installedSettingsStamp $stampNow) }
  }
}

# The rule of the rig: a build started in background or noactivate mode never has the keyboard.
# Watches for $ms milliseconds. If the test build owns the foreground window, it is quit at once
# (the focus goes back to the window that had it) and the command fails with exit code 3.
function Assert-NoFocus($state, $p, [string] $during, [int] $ms = 0) {
  if ($state.show -eq 'normal') { return }
  $clock = [Diagnostics.Stopwatch]::StartNew()
  do {
    if (Test-HasForeground $p.Id) {
      $report = Stop-TestBuild $state $p
      [Console]::Error.WriteLine("[devtest] FOCUS TAKEN: the test window became the foreground window $during. The build was quit at once ($($report.stopped)); stillRunning: $(@($report.stillRunning).Count). See $($state.log).")
      [Console]::Error.WriteLine('[devtest] Do not start it again while somebody is using the PC. This is a fault of the rig (tools/dev/README.md, "Focus").')
      exit 3
    }
    if ($clock.ElapsedMilliseconds -ge $ms) { break }
    Start-Sleep -Milliseconds 20
  } while ($true)
}

function Set-ClientSize([IntPtr] $hwnd, [int] $w, [int] $h) {
  $n = [NexumDevTest.Win32]
  if ($n::IsIconic($hwnd) -or $n::IsZoomed($hwnd)) { throw 'The window is minimized or maximized: restore it before resizing.' }
  $wr = [NexumDevTest.Win32+RECT]::new(); [void]$n::GetWindowRect($hwnd, [ref]$wr)
  $cr = [NexumDevTest.Win32+RECT]::new(); [void]$n::GetClientRect($hwnd, [ref]$cr)
  $dw = ($wr.Right - $wr.Left) - $cr.Right
  $dh = ($wr.Bottom - $wr.Top) - $cr.Bottom
  # SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER: size only, no focus, same z-order.
  if (-not $n::SetWindowPos($hwnd, [IntPtr]::Zero, 0, 0, $w + $dw, $h + $dh, 0x0002 -bor 0x0004 -bor 0x0010 -bor 0x0200)) { throw 'SetWindowPos failed.' }
  Start-Sleep -Milliseconds 400
  [void]$n::GetClientRect($hwnd, [ref]$cr)
  if ($cr.Right -ne $w -or $cr.Bottom -ne $h) {
    Write-Warning "asked for a ${w}x${h} client area, the window has $($cr.Right)x$($cr.Bottom) (minimum size or screen size)."
  }
}

# ------------------------------------------------------------------------------------------
# Commands
# ------------------------------------------------------------------------------------------
switch ($Command) {
  'help' {
    Get-Help $PSCommandPath -Detailed
  }

  'build' {
    if (Get-TestProcess (Read-State)) { throw 'The test build is running. Stop it first: pwsh tools/dev/devtest.ps1 stop' }
    if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) { $env:PATH = "$(Join-Path $HOME '.cargo' 'bin');$env:PATH" }
    if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) { throw 'cargo was not found (install Rust, or add ~/.cargo/bin to PATH).' }
    Push-Location $Repo
    try {
      if (-not (Test-Path 'node_modules')) {
        Write-Step 'npm ci'
        npm ci
        if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' }
      }
      # tauri-build validates bundle.resources, so the pinned PresentMon and the sidecar's
      # native libraries must exist first. Same steps as .github/workflows/build.yml.
      Write-Step 'PresentMon (pinned, verified)'
      & (Join-Path $Repo '.github' 'scripts' 'fetch-presentmon.ps1')
      if ($LASTEXITCODE -ne 0) { throw 'fetch-presentmon.ps1 failed' }
      $sidecar = Join-Path $Repo 'src-tauri' 'binaries' 'nexum-agent-x86_64-pc-windows-msvc.exe'
      if (-not $SkipSidecar) {
        $dotnet = (Get-Command dotnet -ErrorAction SilentlyContinue)?.Source
        if (-not $dotnet) { $dotnet = Join-Path $env:ProgramFiles 'dotnet' 'dotnet.exe' }
        if (-not (Test-Path -LiteralPath $dotnet)) { throw 'dotnet was not found (.NET 8 SDK or newer).' }
        Write-Step 'sidecar (dotnet publish)'
        & $dotnet publish nexum-agent/NexumAgent.csproj -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true -o build/agent --nologo -v:q
        if ($LASTEXITCODE -ne 0) { throw 'dotnet publish failed' }
        [void](New-Item -ItemType Directory -Force (Split-Path $sidecar -Parent))
        Copy-Item build/agent/nexum-agent.exe $sidecar -Force
      } elseif (-not (Test-Path -LiteralPath $sidecar) -or -not (Test-Path 'build/agent/MonoPosixHelper.dll')) {
        throw '-SkipSidecar needs an earlier build (src-tauri/binaries and build/agent are missing).'
      }
      Write-Step 'tauri build --debug --no-bundle (frontend + NexumDevTest.exe)'
      npm run tauri -- build --debug --no-bundle --config $Config
      if ($LASTEXITCODE -ne 0) { throw 'tauri build failed' }
    } finally { Pop-Location }
    $facts = Assert-TestExe
    Write-Step "built $($facts.path) ($([math]::Round($facts.bytes / 1MB, 1)) MB, manifest: $($facts.executionLevel))"
  }

  'start' {
    Assert-NotElevated
    if (Get-TestProcess (Read-State)) { throw 'The test build is already running. Use status, or stop it first.' }
    $facts = Assert-TestExe
    $probe = [Net.Sockets.TcpClient]::new()
    try {
      if ($probe.ConnectAsync('127.0.0.1', $Port).Wait(300) -and $probe.Connected) { throw "Port $Port is already in use. Pass another -Port." }
    } catch [System.AggregateException] { } finally { $probe.Dispose() }

    [void](New-Item -ItemType Directory -Force $StateDir)
    Get-ChildItem -LiteralPath $StateDir -Filter 'quit-*' -File -ErrorAction SilentlyContinue | Remove-Item -Force
    $run = [guid]::NewGuid().ToString('N')
    $quitFile = Join-Path $StateDir "quit-$run"
    $log = Join-Path $StateDir 'nexum.log'

    # --disable-backgrounding-occluded-windows and friends: the page keeps rendering while the
    # window is covered by other windows (it is, in background mode). They change no layout.
    $browserArgs = "--remote-debugging-port=$Port"
    if ($Show -ne 'normal') { $browserArgs += ' --disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-background-timer-throttling' }
    $vars = @{
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = $browserArgs
      NEXUM_DEVTEST_QUIT_FILE = $quitFile
      NEXUM_DEVTEST_LOG = $log
      NEXUM_DEVTEST_SHOW = if ($Show -eq 'normal') { $null } else { $Show }
    }
    $stamp = Get-InstalledSettingsStamp
    if ($StartupFrames -gt 0) {
      # Warm up GDI+ and the PrintWindow call, so the first real frame is not late.
      $warm = [System.Drawing.Bitmap]::new(8, 8)
      $wg = [System.Drawing.Graphics]::FromImage($warm); $wh = $wg.GetHdc()
      [void][NexumDevTest.Win32]::PrintWindow([IntPtr]::Zero, $wh, 2)
      $wg.ReleaseHdc($wh); $wg.Dispose()
      $ws = [IO.MemoryStream]::new(); $warm.Save($ws, [System.Drawing.Imaging.ImageFormat]::Png); $ws.Dispose(); $warm.Dispose()
    }
    $proc = Start-TestExe $vars $(if ($Minimized) { @('--minimized') } else { @() }) $Show
    if ($proc.HasExited -and $proc.PSObject.Properties['Gone']) {
      $tail = if (Test-Path $log) { (Get-Content $log -Tail 15) -join "`n" } else { '' }
      throw "The test build exited at once (64 = wrong identifier, 65 = elevated, 66 = it could have taken the keyboard focus).`n$tail"
    }
    $state = [ordered]@{
      pid = $proc.Id; startedUtc = $proc.StartTime.ToUniversalTime().ToString('o'); port = $Port; show = $Show
      exe = $Exe; quitFile = $quitFile; log = $log; installedSettingsStamp = $stamp
    }
    $state | ConvertTo-Json | Set-Content -LiteralPath $StateFile -Encoding utf8
    Write-Step "started pid $($proc.Id) (show: $Show, DevTools port $Port)"

    # The window: appears once the Rust core has run its setup.
    $hwnd = [IntPtr]::Zero
    $clock = [Diagnostics.Stopwatch]::StartNew()
    while ($clock.Elapsed.TotalSeconds -lt 45) {
      if ($proc.HasExited) {
        $tail = if (Test-Path $log) { (Get-Content $log -Tail 15) -join "`n" } else { '' }
        Remove-Item -LiteralPath $StateFile -Force -ErrorAction SilentlyContinue
        throw "The test build exited at once (exit code $($proc.ExitCode); 64 = wrong identifier, 65 = elevated, 66 = it could have taken the keyboard focus).`n$tail"
      }
      Assert-NoFocus $state $proc 'while starting'
      $hwnd = Get-MainWindow $proc.Id
      if ($hwnd -ne [IntPtr]::Zero -and ($Minimized -or [NexumDevTest.Win32]::IsWindowVisible($hwnd))) { break }
      Start-Sleep -Milliseconds 5
    }
    # The moment the window is shown is the moment it could take the focus: watch it closely
    # (start-up frames must be taken at once, so with -StartupFrames the watch comes after them).
    Assert-NoFocus $state $proc 'when its window was shown' $(if ($StartupFrames -gt 0) { 0 } else { 1500 })
    if ($Minimized) {
      # Started minimized: the window exists and stays hidden (tray only). Give it two seconds
      # to show up by mistake before saying so.
      if ($hwnd -eq [IntPtr]::Zero) { throw "No Nexum window after 45 s. See status and $log." }
      Start-Sleep -Milliseconds 2000
      if ([NexumDevTest.Win32]::IsWindowVisible($hwnd)) { Write-Warning 'started with --minimized, but the window is visible.' }
      else { Write-Step 'started minimized: the window exists and is hidden' }
    } elseif ($hwnd -eq [IntPtr]::Zero -or -not [NexumDevTest.Win32]::IsWindowVisible($hwnd)) { throw "No visible Nexum window after 45 s. See status and $log." }
    $visibleAfterMs = [int]$clock.ElapsedMilliseconds
    if (-not $Minimized) { Write-Step "window visible after $visibleAfterMs ms" }

    if ($StartupFrames -gt 0) {
      $dir = if ($OutDir) { $OutDir } else { Join-Path $StateDir 'shots' }
      # Frames are taken back to back and kept in memory; encoding them comes afterwards.
      $taken = for ($i = 0; $i -lt $StartupFrames; $i++) {
        $ms = [int]$clock.ElapsedMilliseconds - $visibleAfterMs
        [pscustomobject]@{ index = $i; ms = $ms; bitmap = (Get-FrameBitmap $hwnd) }
      }
      $frames = foreach ($t in $taken) {
        try { $f = Save-Bitmap $t.bitmap (Join-Path $dir ('startup-{0:D3}-{1:D5}ms.png' -f $t.index, $t.ms)) } finally { $t.bitmap.Dispose() }
        [ordered]@{ index = $t.index; msAfterVisible = $t.ms; file = $f.file; titleBarPixel = $f.titleBarPixel; sidebarPixel = $f.sidebarPixel; centrePixel = $f.centrePixel }
      }
      $frames | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $dir 'startup-frames.json') -Encoding utf8
      Write-Step "$StartupFrames start-up frames in $dir"
    }

    Assert-NoFocus $state $proc 'after its window was shown' $(if ($StartupFrames -gt 0) { 1500 } else { 0 })
    Invoke-Cdp @('wait', '--timeout', '90000', '--settle', '1000') $Port -Quiet
    Assert-NoFocus $state $proc 'while its page loaded'
    Write-Step "UI ready after $([int]$clock.ElapsedMilliseconds) ms"
    Get-Status | ConvertTo-Json -Depth 8
  }

  'again' {
    # A second start of the same build. The single-instance key (it derives from the test
    # identifier) hands the launch to the running instance, which shows its window: the same
    # code path as the tray's "Show Nexum". The second process must exit by itself at once.
    Assert-NotElevated
    $state = Require-Running
    [void](Assert-TestExe)
    # The second launch hands the running instance the right to come to the front. Only a
    # window that cannot take the focus may be shown that way while somebody uses the PC.
    if ($state.show -eq 'normal') { throw 'again needs a build started with -Show background or noactivate (this one was started with -Show normal).' }
    $first = Get-TestProcess $state
    # The second process gets none of the rig's variables but the show mode: it must not replace
    # the log of the first one, it never gets as far as a window, and it must refuse to run
    # (exit code 66) if it could hand the running instance the right to come to the front.
    $vars = @{ WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = $null; NEXUM_DEVTEST_QUIT_FILE = $null; NEXUM_DEVTEST_LOG = $null; NEXUM_DEVTEST_SHOW = $state.show }
    # The running instance writes a line to its log for every launch that is handed to it. A
    # process started through WMI gives no exit code back when it is gone before it can be
    # opened, so that line is the proof of the hand-over.
    $handOvers = { if (Test-Path -LiteralPath $state.log) { @(Select-String -LiteralPath $state.log -Pattern '\] \S+ second launch' -ErrorAction SilentlyContinue).Count } else { 0 } }
    $before = & $handOvers
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $second = Start-TestExe $vars $(if ($Minimized) { @('--minimized') } else { @() }) $state.show
    # Watch the focus from the first moment (the hand-over takes about 100 ms).
    while (-not $second.HasExited -and $clock.Elapsed.TotalSeconds -lt 20) {
      Assert-NoFocus $state $first 'during the second launch'
      Start-Sleep -Milliseconds 10
    }
    $exited = $second.HasExited
    if (-not $exited) {
      # It did not hand over: it is a second Nexum of ours. End it (by the id we just got).
      Stop-Process -Id $second.Id -Force
      [void]$second.WaitForExit(10000)
    }
    $ms = [int]$clock.ElapsedMilliseconds
    Assert-NoFocus $state $first 'after the second launch' 1500
    $handedOver = (& $handOvers) -gt $before
    if (-not $handedOver) {
      [Console]::Error.WriteLine("[devtest] The second launch was not handed to the running instance (exit code $($second.ExitCode); 66 = it refused to run because Windows would have let it pass on the keyboard focus). Nothing was shown.")
      exit 4
    }
    [ordered]@{
      # exitCode: 0 = handed over, 66 = refused (it could have taken the focus), null = the
      # process was gone before it could be opened (see handedOver).
      second = [ordered]@{ pid = $second.Id; exitedByItself = $exited; handedOver = $handedOver; exitCode = if ($exited) { $second.ExitCode } else { $null }; ms = $ms; minimizedArgument = [bool]$Minimized }
      first  = Get-Status
    } | ConvertTo-Json -Depth 9
  }

  'status' {
    Get-Status | ConvertTo-Json -Depth 8
  }

  'wait' {
    $state = Require-Running
    Invoke-Cdp @('wait', '--settle', "$SettleMs") $state.port
  }

  'goto' {
    $state = Require-Running
    if ($Arg -notin $AllViews) { throw "Unknown view '$Arg'. Views: $($AllViews -join ', ')" }
    Invoke-Cdp @('goto', $Arg, '--settle', "$SettleMs") $state.port
  }

  'shot' {
    $state = Require-Running
    if (-not $Arg) { throw 'shot needs an output file.' }
    Invoke-Cdp @('shot', $Arg) $state.port
  }

  'eval' {
    $state = Require-Running
    if (-not $Arg) { throw 'eval needs an expression.' }
    Invoke-Cdp @('eval', $Arg) $state.port
  }

  'info' {
    $state = Require-Running
    Invoke-Cdp @('info') $state.port
  }

  'frame' {
    $state = Require-Running
    if (-not $Arg) { throw 'frame needs an output file.' }
    Save-Frame (Get-MainWindow $state.pid) $Arg | ConvertTo-Json
  }

  'resize' {
    $state = Require-Running
    if ($Width -le 0 -or $Height -le 0) { throw 'resize needs -Width and -Height (client size in pixels).' }
    $hwnd = Get-MainWindow $state.pid
    Set-ClientSize $hwnd $Width $Height
    Get-WindowInfo $hwnd | ConvertTo-Json -Depth 6
  }

  'capture' {
    $state = Require-Running
    $dir = if ($OutDir) { $OutDir } else { Join-Path $StateDir 'shots' }
    [void](New-Item -ItemType Directory -Force $dir)
    $list = if ($Views) { $Views } else { $AllViews }
    foreach ($v in $list) { if ($v -notin $AllViews) { throw "Unknown view '$v'. Views: $($AllViews -join ', ')" } }
    $hwnd = Get-MainWindow $state.pid
    $before = Get-WindowInfo $hwnd
    # Lines of the page that end in an ellipsis: a view that was still reading its data when
    # it was captured says so here.
    $busy = "(() => { const m = document.getElementById('nexum-main'); return m ? [...new Set(m.innerText.split('\n').map((t) => t.trim()).filter((t) => /(\u2026|\.\.\.)$/.test(t)))].slice(0, 6) : []; })()"
    $shots = [System.Collections.Generic.List[object]]::new()
    try {
      # Warm-up: open every view once, so lazy code is loaded and slow first reads (System
      # details, the driver list) have started before anything is captured.
      foreach ($v in $list) { Invoke-Cdp @('goto', $v, '--settle', '300') $state.port -Quiet }
      foreach ($size in $Sizes) {
        if ($size -ne 'default') {
          if ($size -notmatch '^(\d+)x(\d+)$') { throw "Size '$size' is not 'default' or WIDTHxHEIGHT." }
          Set-ClientSize $hwnd ([int]$Matches[1]) ([int]$Matches[2])
          Start-Sleep -Milliseconds 600
        }
        Assert-NoFocus $state (Get-TestProcess $state) 'during capture'
        $info = Get-WindowInfo $hwnd
        $info | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $dir "window-$size.json") -Encoding utf8
        Invoke-Cdp @('info') $state.port | Set-Content -LiteralPath (Join-Path $dir "page-$size.json") -Encoding utf8
        Write-Step "size ${size}: client $($info.clientRect.width)x$($info.clientRect.height), frame $($info.frameRect.width)x$($info.frameRect.height)"
        foreach ($v in $list) {
          Invoke-Cdp @('goto', $v, '--settle', "$SettleMs") $state.port -Quiet
          Invoke-Cdp @('shot', (Join-Path $dir "$v-$size.png")) $state.port -Quiet
          [void](Save-Frame $hwnd (Join-Path $dir "$v-$size-frame.png"))
          $still = @(Invoke-Cdp @('eval', $busy) $state.port | ConvertFrom-Json)
          $shots.Add([ordered]@{ view = $v; size = $size; content = "$v-$size.png"; frame = "$v-$size-frame.png"; stillLoading = $still })
          Write-Step ("  $v" + $(if ($still.Count) { "   (still loading: $($still -join ' | '))" }))
        }
      }
      $shots | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $dir 'capture.json') -Encoding utf8
    } finally {
      # Back to where it was: first view, original size.
      if ((Get-WindowInfo $hwnd).clientRect.width -ne $before.clientRect.width -or (Get-WindowInfo $hwnd).clientRect.height -ne $before.clientRect.height) {
        Set-ClientSize $hwnd $before.clientRect.width $before.clientRect.height
      }
      Invoke-Cdp @('goto', 'dashboard', '--settle', '0') $state.port -Quiet
    }
    Write-Step "captures in $dir"
  }

  'stop' {
    $state = Read-State
    $p = Get-TestProcess $state
    if (-not $p) {
      if ($state) { Remove-Item -LiteralPath $StateFile -Force }
      Write-Step 'not running'
      return
    }
    Stop-TestBuild $state $p | ConvertTo-Json -Depth 6
  }

  'clean' {
    if (Get-TestProcess (Read-State)) { throw 'The test build is running. Stop it first.' }
    foreach ($f in $TestFolders) {
      # Only the three folders named above, and only below this user's AppData.
      $leaf = Split-Path $f -Leaf
      $parent = Split-Path $f -Parent
      if ($leaf -notin @($Identifier, $DataDirName) -or $parent -notin @($env:APPDATA, $env:LOCALAPPDATA)) { throw "Refusing to delete $f" }
      if (Test-Path -LiteralPath $f) {
        Remove-Item -LiteralPath $f -Recurse -Force
        Write-Step "deleted $f"
      }
    }
  }
}
