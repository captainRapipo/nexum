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
/// <para>The registry value alone does not make a driver usable: PawnIO's installer writes it before
/// the driver is in place (measured on a real installation: the value about 0.7 s before the service
/// was created), and an update can leave the new value next to a driver that is not running. So a
/// usable status is only announced while the service control manager reports the PawnIO driver as
/// running (<see cref="ReadDriverRunning"/>). Until then the reading counts as "not yet" and the watch
/// keeps looking.</para>
///
/// <para>Cheap by design: two registry reads and at most one service status query per
/// <see cref="PeriodMs"/>, no driver handle, no hardware lock, and only in a process that started
/// without a usable driver for the reason <c>missing</c> or <c>outdated</c> (<see cref="Needed"/>).</para>
/// </summary>
internal sealed class SensorDriverWatch
{
    /// <summary>Time between two readings.</summary>
    public const int PeriodMs = 3000;

    /// <summary>The key LibreHardwareMonitor reads (first in the process's own view, then in the 64-bit view).</summary>
    private const string UninstallKey = @"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\PawnIO";
    private const string VersionValue = "DisplayVersion";

    /// <summary>Name of PawnIO's kernel driver in the service control manager.</summary>
    internal const string DriverService = "PawnIO";

    private readonly bool _admin;
    private readonly bool _needed;

    /// <summary><c>hello.sensorDriver</c> of this process: what it can read, whatever is installed later.</summary>
    private readonly SensorDriverStatus _atStart;

    /// <summary>What Rust knows: <c>hello.sensorDriver</c>, then each announced status.</summary>
    private SensorDriverStatus _reported;

    /// <summary>The previous reading, when it differed from <see cref="_reported"/>.</summary>
    private SensorDriverStatus? _candidate;

    public SensorDriverWatch(bool admin, SensorDriverStatus atStart)
    {
        _admin = admin;
        _needed = Needed(atStart);
        _atStart = atStart;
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
    /// <item>A usable status (<c>ok</c>) while the driver is not running (<paramref name="driverRunning"/>
    /// false) is "not yet": it announces nothing and does not count as the first of two readings.</item>
    /// <item>If a usable driver was already announced and is then found not running, the announcement is
    /// taken back: the reading counts as the status of this process's own <c>hello</c> (never usable),
    /// which is announced like any other change. Rust then no longer restarts for a driver that is gone.</item>
    /// <item>A different reading is announced when the next reading is the same again (two in a row),
    /// so a value seen while an installer is still writing is never announced.</item>
    /// <item>Each change is announced once.</item>
    /// </list>
    /// </summary>
    /// <param name="installed">The registry names an installed PawnIO.</param>
    /// <param name="version">Its version, when it is known (<see cref="Program.UsableVersion"/>).</param>
    /// <param name="driverRunning">The PawnIO driver is loaded. Only looked at for a usable status.</param>
    public SensorDriverStatus? Step(bool installed, Version? version, bool driverRunning)
    {
        if (!_needed) return null;
        var now = Program.BuildSensorDriver(_admin, installed, version);
        if (now.Ok && !driverRunning)
        {
            // The version is there, the driver is not (yet): a process started now would not find it.
            if (!_reported.Ok)
            {
                _candidate = null;
                return null;
            }
            // It was announced as usable and has stopped since: back to what this process itself reads.
            now = _atStart;
        }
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
    /// Whether the PawnIO driver is loaded right now, from the service control manager (a status query;
    /// the driver is not opened). A state that cannot be read counts as "not running": nothing is
    /// announced then, and the driver is picked up at the next start, as before 1.2.1.
    /// </summary>
    internal static bool ReadDriverRunning()
    {
        bool? running = NativeMethods.IsServiceRunning(DriverService);
        if (running is null) Program.LogThrottled("driver-service", "Sensor driver state could not be read");
        return running == true;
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
                    // The service is only asked about when there is an installed version to announce.
                    bool driverRunning = raw is not null && ReadDriverRunning();
                    var changed = Step(raw is not null, Program.UsableVersion(raw), driverRunning);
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
