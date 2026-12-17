using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

class ForegroundWatch {
    delegate void WinEvent(IntPtr hook, uint evt, IntPtr hwnd, int obj, int child, uint thread, uint time);
    [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint first, uint last, IntPtr module, WinEvent callback, uint pid, uint tid, uint flags);
    [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr hook);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder name, int count);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();

    static int Main(string[] args) {
        uint parent;
        if (args.Length != 1 || !uint.TryParse(args[0], out parent)) return 1;
        WinEvent callback = delegate(IntPtr hook, uint evt, IntPtr hwnd, int obj, int child, uint thread, uint time) {
            uint pid;
            if (hwnd == IntPtr.Zero || hwnd != GetForegroundWindow()) return;
            GetWindowThreadProcessId(hwnd, out pid);
            if (pid == parent || pid == 0) return;
            var cls = new StringBuilder(128);
            GetClassName(hwnd, cls, cls.Capacity);
            if (cls.ToString() == "#32768" || cls.ToString().IndexOf("snip", StringComparison.OrdinalIgnoreCase) >= 0) return;
            try {
                using (var process = Process.GetProcessById((int)pid)) {
                    var name = process.ProcessName.ToLowerInvariant();
                    if (name.Contains("snipping") || name.Contains("screenclipping") || name == "screensketch" || name == "shellexperiencehost" || name == "textinputhost") return;
                }
                Console.WriteLine("foreground");
            } catch (ArgumentException) {} catch (System.ComponentModel.Win32Exception) {}
        };
        var handle = SetWinEventHook(3, 3, IntPtr.Zero, callback, 0, 0, 0);
        if (handle == IntPtr.Zero) return 2;
        var lifetime = new Thread(() => { Console.In.ReadToEnd(); Environment.Exit(0); });
        lifetime.IsBackground = true;
        lifetime.Start();
        Application.Run();
        UnhookWinEvent(handle);
        GC.KeepAlive(callback);
        return 0;
    }
}
