# console-inject.ps1 — write keystrokes into another process's console input
# buffer (WriteConsoleInputW). Used by `pa auth relogin` for binaries whose
# interactive paste prompt reads the CONSOLE (conhost input buffer) instead of
# the stdin pipe — e.g. `agy -p`'s "paste the authorization code" prompt, which
# provably ignores pipe writes (2026-09-29 E2E: three pipe-feed attempts were
# ignored; WriteConsoleInput completed the same flow).
#
# Must run with NO console of our own (spawn CREATE_NO_WINDOW / windowsHide) —
# a process can hold only one console, so an inherited console makes
# AttachConsole fail with ERROR_ACCESS_DENIED(5). If somehow attached, we
# FreeConsole() first.
#
# Usage: console-inject.ps1 -TargetPid <pid> -Text "the code`r"
# The caller appends the terminator: console line input submits on CR (\r),
# never LF (\n) — a lone \n leaves the line unsubmitted.
param([int]$TargetPid, [string]$Text)

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class ConInject {
    [DllImport("kernel32.dll", SetLastError=true)] public static extern bool AttachConsole(uint dwProcessId);
    [DllImport("kernel32.dll", SetLastError=true)] public static extern bool FreeConsole();
    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] public static extern IntPtr CreateFileW(string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);
    [DllImport("kernel32.dll", SetLastError=true)] public static extern bool WriteConsoleInputW(IntPtr hConsoleInput, INPUT_RECORD[] lpBuffer, uint nLength, out uint lpNumberOfEventsWritten);
    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT_RECORD {
        public ushort EventType;
        public KEY_EVENT_RECORD KeyEvent;
    }
    [StructLayout(LayoutKind.Sequential)]
    public struct KEY_EVENT_RECORD {
        public int bKeyDown;
        public ushort wRepeatCount;
        public ushort wVirtualKeyCode;
        public ushort wVirtualScanCode;
        public char UnicodeChar;
        public uint dwControlKeyState;
    }
    public static string Inject(uint pid, string text) {
        FreeConsole(); // one console per process — drop ours if we hold one
        if (!AttachConsole(pid)) return "AttachConsole failed: " + Marshal.GetLastWin32Error();
        // GetStdHandle(-10) returns the stale stdin after re-attach — must open
        // the NEW console's input buffer by name.
        IntPtr hIn = CreateFileW("CONIN$", 0xC0000000 /*GENERIC_READ|GENERIC_WRITE*/, 3 /*SHARE RW*/, IntPtr.Zero, 3 /*OPEN_EXISTING*/, 0, IntPtr.Zero);
        if (hIn == new IntPtr(-1) || hIn == IntPtr.Zero) { FreeConsole(); return "CONIN$ open failed: " + Marshal.GetLastWin32Error(); }
        var recs = new System.Collections.Generic.List<INPUT_RECORD>();
        foreach (char c in text) {
            foreach (int down in new[]{1,0}) {
                INPUT_RECORD r = new INPUT_RECORD();
                r.EventType = 1; // KEY_EVENT
                r.KeyEvent.bKeyDown = down;
                r.KeyEvent.wRepeatCount = 1;
                r.KeyEvent.UnicodeChar = c;
                // VK code only for ASCII letters/digits (their VK equals the
                // uppercase char). Punctuation must get 0: '-' (0x2D) is
                // VK_INSERT and conhost line input DROPS it — every OAuth code
                // with a dash arrived corrupted -> invalid_grant (2026-09-30).
                r.KeyEvent.wVirtualKeyCode = char.IsLetterOrDigit(c) && c < 128 ? (ushort)char.ToUpperInvariant(c) : (ushort)0;
                recs.Add(r);
            }
        }
        uint written;
        bool ok = WriteConsoleInputW(hIn, recs.ToArray(), (uint)recs.Count, out written);
        string res = ok ? ("wrote " + written + " events") : ("WriteConsoleInput failed: " + Marshal.GetLastWin32Error());
        FreeConsole();
        return res;
    }
}
'@
[ConInject]::Inject([uint32]$TargetPid, $Text)
