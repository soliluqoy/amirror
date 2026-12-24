using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

namespace VcrIsolation
{
    internal static class Native
    {
        public const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
        public const uint CREATE_SUSPENDED = 0x00000004;
        public const uint CREATE_NO_WINDOW = 0x08000000;
        public const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
        public const uint STARTF_USESTDHANDLES = 0x00000100;
        public const int PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES = 0x00020009;
        public const uint INFINITE = 0xFFFFFFFF;
        public const uint WAIT_TIMEOUT = 0x00000102;
        public const int JobObjectExtendedLimitInformation = 9;
        public const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
        public const uint HANDLE_FLAG_INHERIT = 0x00000001;

        [StructLayout(LayoutKind.Sequential)]
        public struct SECURITY_ATTRIBUTES
        {
            public int nLength;
            public IntPtr lpSecurityDescriptor;
            public bool bInheritHandle;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct SECURITY_CAPABILITIES
        {
            public IntPtr AppContainerSid;
            public IntPtr Capabilities;
            public uint CapabilityCount;
            public uint Reserved;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct STARTUPINFO
        {
            public int cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
            public int dwX;
            public int dwY;
            public int dwXSize;
            public int dwYSize;
            public int dwXCountChars;
            public int dwYCountChars;
            public int dwFillAttribute;
            public uint dwFlags;
            public short wShowWindow;
            public short cbReserved2;
            public IntPtr lpReserved2;
            public IntPtr hStdInput;
            public IntPtr hStdOutput;
            public IntPtr hStdError;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct STARTUPINFOEX
        {
            public STARTUPINFO StartupInfo;
            public IntPtr lpAttributeList;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct PROCESS_INFORMATION
        {
            public IntPtr hProcess;
            public IntPtr hThread;
            public int dwProcessId;
            public int dwThreadId;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct IO_COUNTERS
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern int CreateAppContainerProfile(
            string pszAppContainerName,
            string pszDisplayName,
            string pszDescription,
            IntPtr pCapabilities,
            uint dwCapabilityCount,
            out IntPtr ppSidAppContainerSid);

        [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern int DeriveAppContainerSidFromAppContainerName(
            string pszAppContainerName,
            out IntPtr ppsidAppContainerSid);

        [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern int DeleteAppContainerProfile(string pszAppContainerName);

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool ConvertSidToStringSid(IntPtr Sid, out IntPtr StringSid);

        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern IntPtr FreeSid(IntPtr pSid);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr LocalFree(IntPtr hMem);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool InitializeProcThreadAttributeList(
            IntPtr lpAttributeList,
            int dwAttributeCount,
            int dwFlags,
            ref IntPtr lpSize);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool UpdateProcThreadAttribute(
            IntPtr lpAttributeList,
            uint dwFlags,
            IntPtr Attribute,
            IntPtr lpValue,
            IntPtr cbSize,
            IntPtr lpPreviousValue,
            IntPtr lpReturnSize);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool CreateProcessW(
            string lpApplicationName,
            StringBuilder lpCommandLine,
            IntPtr lpProcessAttributes,
            IntPtr lpThreadAttributes,
            bool bInheritHandles,
            uint dwCreationFlags,
            IntPtr lpEnvironment,
            string lpCurrentDirectory,
            ref STARTUPINFOEX lpStartupInfo,
            out PROCESS_INFORMATION lpProcessInformation);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint ResumeThread(IntPtr hThread);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr hObject);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool SetInformationJobObject(
            IntPtr hJob,
            int JobObjectInfoClass,
            ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION lpJobObjectInfo,
            uint cbJobObjectInfoLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CreatePipe(
            out IntPtr hReadPipe,
            out IntPtr hWritePipe,
            ref SECURITY_ATTRIBUTES lpPipeAttributes,
            uint nSize);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool SetHandleInformation(IntPtr hObject, uint dwMask, uint dwFlags);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool ReadFile(
            IntPtr hFile,
            byte[] lpBuffer,
            uint nNumberOfBytesToRead,
            out uint lpNumberOfBytesRead,
            IntPtr lpOverlapped);
    }

    internal static class Program
    {
        private static int Main(string[] args)
        {
            string profileName = null;
            string workDir = null;
            string exePath = null;
            int timeoutMs = 30000;
            var extraReadDirs = new List<string>();
            var childArgs = new List<string>();

            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--profile" && i + 1 < args.Length) { profileName = args[++i]; }
                else if (args[i] == "--workdir" && i + 1 < args.Length) { workDir = args[++i]; }
                else if (args[i] == "--exe" && i + 1 < args.Length) { exePath = args[++i]; }
                else if (args[i] == "--timeout" && i + 1 < args.Length) { timeoutMs = int.Parse(args[++i]); }
                else if (args[i] == "--read-dir" && i + 1 < args.Length) { extraReadDirs.Add(args[++i]); }
                else if (args[i] == "--")
                {
                    for (int j = i + 1; j < args.Length; j++) childArgs.Add(args[j]);
                    break;
                }
            }

            if (string.IsNullOrEmpty(profileName) || string.IsNullOrEmpty(workDir) || string.IsNullOrEmpty(exePath))
            {
                Console.Error.WriteLine("Usage: VcrAppContainerRunner.exe --profile <name> --workdir <dir> --exe <exe> [--timeout <ms>] [--read-dir <dir>] -- <args...>");
                return 2;
            }

            IntPtr sidPtr = IntPtr.Zero;
            IntPtr attrList = IntPtr.Zero;
            IntPtr secCapPtr = IntPtr.Zero;
            IntPtr jobHandle = IntPtr.Zero;
            IntPtr hOutRead = IntPtr.Zero, hOutWrite = IntPtr.Zero;
            IntPtr hErrRead = IntPtr.Zero, hErrWrite = IntPtr.Zero;
            SecurityIdentifier acSid = null;
            bool grantedWorkDir = false;

            try
            {
                int hr = Native.CreateAppContainerProfile(
                    profileName,
                    "VCR Isolated Runner",
                    "Temporary Windows AppContainer for Visual Change Review",
                    IntPtr.Zero,
                    0,
                    out sidPtr);

                // 0x800700B7 == ERROR_ALREADY_EXISTS
                if (hr == unchecked((int)0x800700B7))
                {
                    hr = Native.DeriveAppContainerSidFromAppContainerName(profileName, out sidPtr);
                }
                if (hr != 0 || sidPtr == IntPtr.Zero)
                {
                    Console.Error.WriteLine("CreateAppContainerProfile failed with HRESULT 0x" + hr.ToString("X8"));
                    return 3;
                }

                IntPtr strSidPtr;
                if (!Native.ConvertSidToStringSid(sidPtr, out strSidPtr))
                {
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "ConvertSidToStringSid failed");
                }
                string sidString = Marshal.PtrToStringUni(strSidPtr);
                Native.LocalFree(strSidPtr);
                acSid = new SecurityIdentifier(sidString);

                // Grant full control ONLY on the disposable workspace copy
                GrantDirectoryAccess(workDir, acSid, FileSystemRights.FullControl);
                grantedWorkDir = true;

                // Ensure executable's parent directory is readable if requested
                foreach (string rd in extraReadDirs)
                {
                    if (Directory.Exists(rd))
                    {
                        GrantDirectoryAccess(rd, acSid, FileSystemRights.ReadAndExecute);
                    }
                }

                // Create Job Object with KILL_ON_JOB_CLOSE so no descendant processes or ports leak
                jobHandle = Native.CreateJobObjectW(IntPtr.Zero, null);
                if (jobHandle == IntPtr.Zero)
                {
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateJobObjectW failed");
                }
                var jobInfo = new Native.JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                jobInfo.BasicLimitInformation.LimitFlags = Native.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                if (!Native.SetInformationJobObject(
                    jobHandle,
                    Native.JobObjectExtendedLimitInformation,
                    ref jobInfo,
                    (uint)Marshal.SizeOf(typeof(Native.JOBOBJECT_EXTENDED_LIMIT_INFORMATION))))
                {
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "SetInformationJobObject failed");
                }

                // Create inheritable stdout/stderr pipes
                var sa = new Native.SECURITY_ATTRIBUTES
                {
                    nLength = Marshal.SizeOf(typeof(Native.SECURITY_ATTRIBUTES)),
                    lpSecurityDescriptor = IntPtr.Zero,
                    bInheritHandle = true
                };
                if (!Native.CreatePipe(out hOutRead, out hOutWrite, ref sa, 0) ||
                    !Native.CreatePipe(out hErrRead, out hErrWrite, ref sa, 0))
                {
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "CreatePipe failed");
                }
                Native.SetHandleInformation(hOutRead, Native.HANDLE_FLAG_INHERIT, 0);
                Native.SetHandleInformation(hErrRead, Native.HANDLE_FLAG_INHERIT, 0);

                // Prepare SECURITY_CAPABILITIES with 0 capabilities (zero network access!)
                var secCap = new Native.SECURITY_CAPABILITIES
                {
                    AppContainerSid = sidPtr,
                    Capabilities = IntPtr.Zero,
                    CapabilityCount = 0,
                    Reserved = 0
                };
                secCapPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(Native.SECURITY_CAPABILITIES)));
                Marshal.StructureToPtr(secCap, secCapPtr, false);

                IntPtr attrSize = IntPtr.Zero;
                Native.InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref attrSize);
                attrList = Marshal.AllocHGlobal(attrSize);
                if (!Native.InitializeProcThreadAttributeList(attrList, 1, 0, ref attrSize))
                {
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "InitializeProcThreadAttributeList failed");
                }
                if (!Native.UpdateProcThreadAttribute(
                    attrList,
                    0,
                    (IntPtr)Native.PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
                    secCapPtr,
                    (IntPtr)Marshal.SizeOf(typeof(Native.SECURITY_CAPABILITIES)),
                    IntPtr.Zero,
                    IntPtr.Zero))
                {
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "UpdateProcThreadAttribute failed");
                }

                var siEx = new Native.STARTUPINFOEX();
                siEx.StartupInfo.cb = Marshal.SizeOf(typeof(Native.STARTUPINFOEX));
                siEx.StartupInfo.dwFlags = Native.STARTF_USESTDHANDLES;
                siEx.StartupInfo.hStdOutput = hOutWrite;
                siEx.StartupInfo.hStdError = hErrWrite;
                siEx.StartupInfo.hStdInput = IntPtr.Zero;
                siEx.lpAttributeList = attrList;

                var cmdBuilder = new StringBuilder();
                cmdBuilder.Append('"').Append(exePath).Append('"');
                foreach (var a in childArgs)
                {
                    cmdBuilder.Append(' ');
                    if (a.IndexOfAny(new[] { ' ', '\t', '"' }) >= 0)
                    {
                        cmdBuilder.Append('"').Append(a.Replace("\"", "\\\"")).Append('"');
                    }
                    else
                    {
                        cmdBuilder.Append(a);
                    }
                }

                Native.PROCESS_INFORMATION pi;
                uint flags = Native.EXTENDED_STARTUPINFO_PRESENT | Native.CREATE_SUSPENDED | Native.CREATE_NO_WINDOW;
                if (!Native.CreateProcessW(
                    exePath,
                    cmdBuilder,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    true,
                    flags,
                    IntPtr.Zero,
                    workDir,
                    ref siEx,
                    out pi))
                {
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateProcessW failed");
                }

                // Close parent copies of write ends so ReadFile reaches EOF when child exits
                Native.CloseHandle(hOutWrite); hOutWrite = IntPtr.Zero;
                Native.CloseHandle(hErrWrite); hErrWrite = IntPtr.Zero;

                if (!Native.AssignProcessToJobObject(jobHandle, pi.hProcess))
                {
                    int err = Marshal.GetLastWin32Error();
                    Native.TerminateJobObject(jobHandle, 1);
                    Native.CloseHandle(pi.hThread);
                    Native.CloseHandle(pi.hProcess);
                    throw new Win32Exception(err, "AssignProcessToJobObject failed");
                }

                Native.ResumeThread(pi.hThread);

                // Read stdout and stderr asynchronously
                string outText = "";
                string errText = "";
                var tOut = new System.Threading.Thread(() => outText = ReadPipeAll(hOutRead));
                var tErr = new System.Threading.Thread(() => errText = ReadPipeAll(hErrRead));
                tOut.Start();
                tErr.Start();

                uint waitRes = Native.WaitForSingleObject(pi.hProcess, (uint)timeoutMs);
                bool timedOut = (waitRes == Native.WAIT_TIMEOUT);
                if (timedOut)
                {
                    Native.TerminateJobObject(jobHandle, 124);
                }

                tOut.Join(3000);
                tErr.Join(3000);

                uint exitCode = 1;
                Native.GetExitCodeProcess(pi.hProcess, out exitCode);
                Native.CloseHandle(pi.hThread);
                Native.CloseHandle(pi.hProcess);

                // Ensure any lingering grandchildren are terminated
                Native.TerminateJobObject(jobHandle, exitCode);

                if (!string.IsNullOrEmpty(outText)) Console.Out.Write(outText);
                if (!string.IsNullOrEmpty(errText)) Console.Error.Write(errText);

                return timedOut ? 124 : (int)exitCode;
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("VcrAppContainerRunner error: " + ex.Message);
                return 4;
            }
            finally
            {
                if (hOutRead != IntPtr.Zero) Native.CloseHandle(hOutRead);
                if (hOutWrite != IntPtr.Zero) Native.CloseHandle(hOutWrite);
                if (hErrRead != IntPtr.Zero) Native.CloseHandle(hErrRead);
                if (hErrWrite != IntPtr.Zero) Native.CloseHandle(hErrWrite);
                if (jobHandle != IntPtr.Zero) Native.CloseHandle(jobHandle);
                if (attrList != IntPtr.Zero)
                {
                    Native.DeleteProcThreadAttributeList(attrList);
                    Marshal.FreeHGlobal(attrList);
                }
                if (secCapPtr != IntPtr.Zero) Marshal.FreeHGlobal(secCapPtr);
                if (grantedWorkDir && acSid != null)
                {
                    try { RevokeDirectoryAccess(workDir, acSid); } catch { }
                }
                if (sidPtr != IntPtr.Zero) Native.FreeSid(sidPtr);
                if (!string.IsNullOrEmpty(profileName))
                {
                    try { Native.DeleteAppContainerProfile(profileName); } catch { }
                }
            }
        }

        private static string ReadPipeAll(IntPtr hPipe)
        {
            var ms = new MemoryStream();
            var buf = new byte[4096];
            uint read;
            while (Native.ReadFile(hPipe, buf, (uint)buf.Length, out read, IntPtr.Zero) && read > 0)
            {
                ms.Write(buf, 0, (int)read);
            }
            return Encoding.UTF8.GetString(ms.ToArray());
        }

        private static void GrantDirectoryAccess(string dirPath, SecurityIdentifier sid, FileSystemRights rights)
        {
            var di = new DirectoryInfo(dirPath);
            var ds = di.GetAccessControl();
            var rule = new FileSystemAccessRule(
                sid,
                rights,
                InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                PropagationFlags.None,
                AccessControlType.Allow);
            ds.AddAccessRule(rule);
            di.SetAccessControl(ds);
        }

        private static void RevokeDirectoryAccess(string dirPath, SecurityIdentifier sid)
        {
            if (!Directory.Exists(dirPath)) return;
            var di = new DirectoryInfo(dirPath);
            var ds = di.GetAccessControl();
            ds.PurgeAccessRules(sid);
            di.SetAccessControl(ds);
        }
    }
}
