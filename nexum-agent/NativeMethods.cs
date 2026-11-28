using System.Runtime.InteropServices;

namespace NexumAgent;

/// <summary>Small Win32 helpers (read-only queries only).</summary>
internal static class NativeMethods
{
    /// <summary>Total/available physical memory in bytes, or null on failure.</summary>
    public static (ulong Total, ulong Available, uint LoadPct)? QueryMemoryStatus()
    {
        var ms = new MEMORYSTATUSEX { dwLength = (uint)Marshal.SizeOf<MEMORYSTATUSEX>() };
        if (!GlobalMemoryStatusEx(ref ms)) return null;
        return (ms.ullTotalPhys, ms.ullAvailPhys, ms.dwMemoryLoad);
    }

    /// <summary>One CACHE_RELATIONSHIP record from GetLogicalProcessorInformationEx(RelationCache).</summary>
    internal readonly record struct CacheInfo(int Level, int Associativity, int LineSize, long SizeBytes, int Type);

    private const int RelationCache = 2;
    private const int ERROR_INSUFFICIENT_BUFFER = 122;

    /// <summary>
    /// Enumerates every cache record (one per cache instance) via GetLogicalProcessorInformationEx.
    /// Layout of SYSTEM_LOGICAL_PROCESSOR_INFORMATION_EX: DWORD Relationship, DWORD Size, then
    /// CACHE_RELATIONSHIP { BYTE Level; BYTE Associativity; WORD LineSize; DWORD CacheSize; PROCESSOR_CACHE_TYPE Type; ... }.
    /// </summary>
    public static List<CacheInfo> QueryCaches()
    {
        var result = new List<CacheInfo>();
        uint length = 0;
        if (GetLogicalProcessorInformationEx(RelationCache, IntPtr.Zero, ref length))
        {
            return result; // nothing to report
        }
        int err = Marshal.GetLastWin32Error();
        if (err != ERROR_INSUFFICIENT_BUFFER || length == 0)
        {
            throw new System.ComponentModel.Win32Exception(err);
        }

        IntPtr buffer = Marshal.AllocHGlobal((int)length);
        try
        {
            if (!GetLogicalProcessorInformationEx(RelationCache, buffer, ref length))
            {
                throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            }

            int offset = 0;
            while (offset + 24 <= length)
            {
                IntPtr p = buffer + offset;
                int relationship = Marshal.ReadInt32(p, 0);
                int size = Marshal.ReadInt32(p, 4);
                if (size <= 0) break;
                if (relationship == RelationCache && size >= 24)
                {
                    int level = Marshal.ReadByte(p, 8);
                    int assoc = Marshal.ReadByte(p, 9);
                    int line = (ushort)Marshal.ReadInt16(p, 10);
                    long cacheSize = (uint)Marshal.ReadInt32(p, 12);
                    int type = Marshal.ReadInt32(p, 16);
                    result.Add(new CacheInfo(level, assoc, line, cacheSize, type));
                }
                offset += size;
            }
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
        return result;
    }

    private const uint SC_MANAGER_CONNECT = 0x0001;
    private const uint SERVICE_QUERY_STATUS = 0x0004;
    private const uint SERVICE_RUNNING = 0x00000004;
    private const int ERROR_SERVICE_DOES_NOT_EXIST = 1060;

    /// <summary>
    /// Whether the Windows service or kernel driver <paramref name="name"/> is running right now, as the
    /// service control manager reports it (for a kernel driver: the driver is loaded). True = running,
    /// false = it exists in any other state or does not exist, null = the state could not be read.
    /// Query only: the manager is opened with <c>SC_MANAGER_CONNECT</c> and the service with
    /// <c>SERVICE_QUERY_STATUS</c>, the rights every signed-in user has. Nothing is started, stopped or
    /// changed, and the driver itself is never opened.
    /// </summary>
    public static bool? IsServiceRunning(string name)
    {
        IntPtr manager = OpenSCManagerW(null, null, SC_MANAGER_CONNECT);
        if (manager == IntPtr.Zero) return null;
        try
        {
            IntPtr service = OpenServiceW(manager, name, SERVICE_QUERY_STATUS);
            if (service == IntPtr.Zero)
            {
                return Marshal.GetLastWin32Error() == ERROR_SERVICE_DOES_NOT_EXIST ? false : null;
            }
            try
            {
                return QueryServiceStatus(service, out var status) ? status.dwCurrentState == SERVICE_RUNNING : null;
            }
            finally
            {
                CloseServiceHandle(service);
            }
        }
        finally
        {
            CloseServiceHandle(manager);
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SERVICE_STATUS
    {
        public uint dwServiceType;
        public uint dwCurrentState;
        public uint dwControlsAccepted;
        public uint dwWin32ExitCode;
        public uint dwServiceSpecificExitCode;
        public uint dwCheckPoint;
        public uint dwWaitHint;
    }

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode, ExactSpelling = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern IntPtr OpenSCManagerW(string? machineName, string? databaseName, uint desiredAccess);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode, ExactSpelling = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern IntPtr OpenServiceW(IntPtr manager, string serviceName, uint desiredAccess);

    [DllImport("advapi32.dll", SetLastError = true, ExactSpelling = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool QueryServiceStatus(IntPtr service, out SERVICE_STATUS status);

    [DllImport("advapi32.dll", SetLastError = true, ExactSpelling = true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseServiceHandle(IntPtr handle);

    [StructLayout(LayoutKind.Sequential)]
    private struct MEMORYSTATUSEX
    {
        public uint dwLength;
        public uint dwMemoryLoad;
        public ulong ullTotalPhys;
        public ulong ullAvailPhys;
        public ulong ullTotalPageFile;
        public ulong ullAvailPageFile;
        public ulong ullTotalVirtual;
        public ulong ullAvailVirtual;
        public ulong ullAvailExtendedVirtual;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GlobalMemoryStatusEx(ref MEMORYSTATUSEX lpBuffer);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetLogicalProcessorInformationEx(int relationshipType, IntPtr buffer, ref uint returnedLength);
}
