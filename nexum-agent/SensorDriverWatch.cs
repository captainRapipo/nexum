using Microsoft.Win32;

namespace NexumAgent;

/// <summary>
/// Notices a sensor driver (PawnIO) that was installed, updated or removed while this process runs
/// and tells Rust once per change (CONTRACT §1.1, <c>sensorDriverChanged</c>).
///
/// <para>Why this cannot ask LibreHardwareMonitor again: in LibreHardwareMonitorLib 0.9.6
/// <c>PawnIo.Version</c> is a static property that the type's static constructor fills exactly once
/// from the registry, and <c>PawnIo.IsInstalled</c> is <c>Version != null</c>. For the lifetime of the
/// process both keep the answer they had when the type was first touched. So this class reads the same
/// registry value itself (<see cref="ReadInstalledVersion"/>) and feeds it to the same rule that builds
/// <c>hello.sensorDriver</c> (<see cref="Program.BuildSensorDriver"/>): what it announces is exactly
/// what a newly started process would report.</para>
///
/// <para>Cheap by design: two registry reads per <see cref="PeriodMs"/>, no driver handle, no hardware
/// lock, and only in a process that started without a usable driver for the reason
/// <c>missing</c> or <c>outdated</c> (<see cref="Needed"/>).</para>
/// </summary>
internal sealed class SensorDriverWatch
{
    /// <summary>Time between two readings.</summary>
    public const int PeriodMs = 3000;

    /// <summary>The key LibreHardwareMonitor reads (first in the process's own view, then in the 64-bit view).</summary>
    private const string UninstallKey = @"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\PawnIO";
    private const string VersionValue = "DisplayVersion";

    private readonly bool _admin;
    private readonly bool _needed;

    /// <summary>What Rust knows: <c>hello.sensorDriver</c>, then each announced status.</summary>
    private SensorDriverStatus _reported;

    /// <summary>The previous reading, when it differed from <see cref="_reported"/>.</summary>
    private SensorDriverStatus? _candidate;

    public SensorDriverWatch(bool admin, SensorDriverStatus atStart)
    {
        _admin = admin;
        _needed = Needed(atStart);
        _reported = atStart;
    }

    /// <summary>
    /// Only a process whose own status is not ok because the driver is missing or too old watches.
    /// <c>notElevated</c> never does: a new driver would not change what this process can read.
    /// </summary>
    public static bool Needed(SensorDriverStatus atStart) =>
        !atStart.Ok && atStart.Reason is "missing" or "outdated";

    /// <summary>
    /// One reading. Returns the status to announce, or null. Pure: the result depends only on the
    /// readings so far.
    /// <list type="bullet">
    /// <item>A reading that equals what Rust already knows announces nothing.</item>
    /// <item>A different reading is announced when the next reading is the same again (two in a row),
    /// so a value seen while an installer is still writing is never announced.</item>
    /// <item>Each change is announced once.</item>
    /// </list>
    /// </summary>
    public SensorDriverStatus? Step(bool installed, Version? version)
    {
        if (!_needed) return null;
        var now = Program.BuildSensorDriver(_admin, installed, version);
        if (Same(now, _reported))
        {
            _candidate = null;
            return null;
        }
        if (_candidate is null || !Same(now, _candidate))
        {
            _candidate = now;
            return null;
        }
        _candidate = null;
        _reported = now;
        return now;
    }

    private static bool Same(SensorDriverStatus a, SensorDriverStatus b) =>
        a.Ok == b.Ok && a.Kind == b.Kind && a.Version == b.Version && a.Reason == b.Reason;

    /// <summary>
    /// The installed PawnIO version exactly as LibreHardwareMonitor 0.9.6 determines it when it is
    /// loaded: <c>DisplayVersion</c> of PawnIO's uninstall key, parsed with <see cref="Version.TryParse(string?, out Version?)"/>,
    /// first in this process's registry view, then in the 64-bit view. Null = not installed.
    /// Read-only; opens no driver.
    /// </summary>
    internal static Version? ReadInstalledVersion()
    {
        using (var key = Registry.LocalMachine.OpenSubKey(UninstallKey))
        {
            if (Version.TryParse(key?.GetValue(VersionValue) as string, out var v)) return v;
        }
        using var hklm64 = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64);
        using var key64 = hklm64.OpenSubKey(UninstallKey);
        return Version.TryParse(key64?.GetValue(VersionValue) as string, out var v64) ? v64 : null;
    }

    /// <summary>
    /// Starts the background reading for a process that needs it; does nothing otherwise. Call after
    /// <c>hello</c> was written, so the announcement can never precede it.
    /// </summary>
    public static void Start(bool admin, SensorDriverStatus atStart, CancellationToken token, Action<object> emit, Action<string> log)
    {
        if (!Needed(atStart)) return;
        var watch = new SensorDriverWatch(admin, atStart);
        try
        {
            var thread = new Thread(() => watch.Run(token, emit, log))
            {
                IsBackground = true,
                Name = "sensor-driver-watch",
                Priority = ThreadPriority.BelowNormal,
            };
            thread.Start();
            log($"Watching for the sensor driver every {PeriodMs} ms (reason at start: {atStart.Reason})");
        }
        catch (Exception ex)
        {
            // Not fatal: the driver is then picked up at the next start, as before.
            log($"Sensor driver watch could not start: {ex.Message}");
        }
    }

    private void Run(CancellationToken token, Action<object> emit, Action<string> log)
    {
        try
        {
            // WaitOne returns true when shutdown was requested.
            while (!token.WaitHandle.WaitOne(PeriodMs))
            {
                try
                {
                    var raw = ReadInstalledVersion();
                    var changed = Step(raw is not null, Program.UsableVersion(raw));
                    if (changed is null || token.IsCancellationRequested) continue;
                    log($"Sensor driver changed: kind={changed.Kind} version={changed.Version ?? "n/a"} ok={changed.Ok} reason={changed.Reason ?? "none"}");
                    emit(new SensorDriverChangedMessage { SensorDriver = changed });
                }
                catch (Exception ex)
                {
                    // One unreadable registry value must not end the watch.
                    Program.LogThrottled("driver-watch", $"Sensor driver check failed: {ex.Message}");
                }
            }
        }
        catch (Exception ex)
        {
            // Never let this thread take the process down.
            log($"Sensor driver watch stopped: {ex.Message}");
        }
    }
}
