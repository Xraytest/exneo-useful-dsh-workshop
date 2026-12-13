// Standalone native fixture, not part of the production helper. Compile both sources with
// /main:DshWindowOpacity.NativeTest /target:exe, then run it next to WindowOpacity.exe.
// The fixture window is never shown, and has neither DSH's executable name nor Chromium class.
using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;

namespace DshWindowOpacity
{
    internal static class NativeTest
    {
        const string FixtureClass = "DshOpacity.HiddenNativeFixture";
        const uint FixtureKey = 0x0000FF00;
        const uint UnrelatedStyle = 0x00000100;

        delegate IntPtr WindowProc(IntPtr h, uint message, IntPtr w, IntPtr l);
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct WindowClass
        {
            public uint Style;
            public WindowProc Proc;
            public int ClassExtra, WindowExtra;
            public IntPtr Instance, Icon, Cursor, Brush;
            public string Menu, Name;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct Message
        {
            public IntPtr Hwnd;
            public uint Id;
            public IntPtr W, L;
            public uint Time;
            public int X, Y;
            public uint Private;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandle(string module);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern ushort RegisterClass(ref WindowClass cls);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateWindowEx(uint ex, string cls, string title, uint style, int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr reserved);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr DefWindowProc(IntPtr h, uint message, IntPtr w, IntPtr l);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetMessage(out Message message, IntPtr hwnd, uint first, uint last);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr DispatchMessage(ref Message message);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool PostMessage(IntPtr hwnd, uint message, IntPtr w, IntPtr l);
        [DllImport("user32.dll")] static extern void PostQuitMessage(int exit);

        static void Expect(bool condition, string message)
        {
            if (!condition) throw new InvalidOperationException(message);
        }

        static int RunHiddenWindow(uint ex)
        {
            WindowProc procedure = delegate(IntPtr h, uint m, IntPtr w, IntPtr l)
            {
                if (m == 2) PostQuitMessage(0); // WM_DESTROY
                return DefWindowProc(h, m, w, l);
            };
            var cls = new WindowClass { Name = FixtureClass, Proc = procedure, Instance = GetModuleHandle(null) };
            Expect(RegisterClass(ref cls) != 0, "register fixture class");
            IntPtr hwnd = CreateWindowEx(ex, FixtureClass, "Hidden opacity fixture", Win.RegularFrame,
                -32000, -32000, 64, 64, IntPtr.Zero, IntPtr.Zero, cls.Instance, IntPtr.Zero);
            Expect(hwnd != IntPtr.Zero && !Win.IsWindowVisible(hwnd), "create hidden fixture");
            var pipe = new Thread(delegate()
            {
                Console.ReadLine();
                PostMessage(hwnd, 0x10, IntPtr.Zero, IntPtr.Zero); // WM_CLOSE
            });
            pipe.IsBackground = true;
            pipe.Start();
            Console.WriteLine(hwnd.ToInt64().ToString(CultureInfo.InvariantCulture));
            Message message;
            while (GetMessage(out message, IntPtr.Zero, 0, 0) > 0) DispatchMessage(ref message);
            GC.KeepAlive(procedure);
            return 0;
        }

        static Process Spawn(string file, string args)
        {
            return Process.Start(new ProcessStartInfo(file, args) {
                UseShellExecute = false, CreateNoWindow = true,
                RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true
            });
        }

        static void Negative(string args, string input, string expected)
        {
            string helper = Path.Combine(Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location), "WindowOpacity.exe");
            using (Process p = Spawn(helper, args))
            {
                var output = p.StandardOutput.ReadToEndAsync();
                var error = p.StandardError.ReadToEndAsync();
                p.StandardInput.Write(input);
                p.StandardInput.Close();
                if (!p.WaitForExit(10000)) { p.Kill(); throw new InvalidOperationException("negative helper deadline"); }
                Expect(error.Wait(1000) && error.Result == "", "unexpected stderr");
                Expect(p.ExitCode == 0, "negative helper exit code");
                Expect(output.Wait(1000), "negative helper stdout deadline");
                string stdout = output.Result;
                Expect(stdout == expected, "wrong output: " + stdout.Replace("\n", "\\n"));
            }
        }

        static void Fixture(uint initial)
        {
            using (Process p = Spawn(Assembly.GetExecutingAssembly().Location, "fixture " + initial.ToString(CultureInfo.InvariantCulture)))
            {
                IntPtr hwnd = IntPtr.Zero;
                try
                {
                    var line = p.StandardOutput.ReadLineAsync();
                    Expect(line.Wait(10000) && line.Result != null, "fixture HWND deadline");
                    hwnd = new IntPtr(long.Parse(line.Result, CultureInfo.InvariantCulture));
                    uint pid;
                    uint thread = Win.GetWindowThreadProcessId(hwnd, out pid);
                    Func<bool> owned = delegate { uint current; return Win.GetWindowThreadProcessId(hwnd, out current) == thread && current == pid; };
                    Expect(thread != 0 && pid == (uint)p.Id && owned() && !Win.IsWindowVisible(hwnd), "fixture ownership");

                    uint before;
                    Expect(Win.ReadStyle(hwnd, Win.ExStyle, out before), "read original style");
                    WindowLease lease;
                    if ((initial & Win.Transparent) != 0)
                    {
                        Expect(WindowLease.Acquire(hwnd, owned, owned, out lease) == Reply.Unsupported, "click-through rejection");
                        return;
                    }
                    if ((initial & Win.Layered) != 0)
                    {
                        Expect(WindowLease.Acquire(hwnd, owned, owned, out lease) == Reply.Unsupported, "unreadable layer rejection");
                        Expect(Win.SetLayeredWindowAttributes(hwnd, FixtureKey, 255, Win.ColorKey), "set initial color key");
                    }
                    Expect(WindowLease.Acquire(hwnd, owned, owned, out lease) == Reply.Ok, "acquire generation marker");
                    Expect(lease.Apply(55) == Reply.Ok, "apply 55");
                    WindowLease competitor;
                    Expect(WindowLease.HasLease(hwnd) && WindowLease.Acquire(hwnd, owned, owned, out competitor) == Reply.Failed
                        && competitor == null, "don't rebase an existing marker");
                    uint ex;
                    Expect(Win.ReadStyle(hwnd, Win.ExStyle, out ex) && ex == (before | Win.Layered), "only add layered bit");
                    Layer changed = Layer.Read(hwnd, ex);
                    Expect(changed.Readable && changed.Alpha == 140, "read alpha 140");
                    if ((initial & Win.Layered) != 0)
                        Expect(changed.Flags == (Win.ColorKey | Win.Alpha) && changed.Key == FixtureKey, "preserve color key");
                    Expect(!Win.IsWindowVisible(hwnd), "never show fixture");
                    Expect(lease.Apply(95) == Reply.Ok && Layer.Read(hwnd, ex).Alpha == 242, "update same lease");
                    Expect(Win.WriteExStyle(hwnd, ex | UnrelatedStyle), "unrelated bit update by fixture");
                    Expect(lease.Restore(), "rollback baseline");
                    Expect(Win.ReadStyle(hwnd, Win.ExStyle, out ex) && ex == (before | UnrelatedStyle), "restore only owned layered bit");
                    if ((initial & Win.Layered) != 0)
                    {
                        Layer state = Layer.Read(hwnd, ex);
                        Expect(state.Readable && state.Flags == Win.ColorKey && state.Key == FixtureKey, "restore original layer flags and key");
                    }
                    Expect(!lease.Marked && !Win.IsWindowVisible(hwnd), "marker cleanup, still hidden");
                    if ((initial & Win.Layered) == 0)
                    {
                        Expect(WindowLease.Acquire(hwnd, owned, owned, out lease) == Reply.Ok && lease.Apply(77) == Reply.Ok, "prepare conflict test");
                        Expect(Win.SetLayeredWindowAttributes(hwnd, 0, 221, Win.Alpha), "second writer replaces attributes");
                        Expect(lease.Apply(75) == Reply.Failed && !lease.Restore() && Layer.Read(hwnd, Win.Layered).Alpha == 221 && lease.Release(), "don't overwrite conflicting attributes");
                    }
                }
                finally
                {
                    p.StandardInput.Close();
                    if (!p.WaitForExit(10000)) { p.Kill(); throw new InvalidOperationException("fixture shutdown deadline"); }
                    Expect(p.ExitCode == 0 && p.StandardError.ReadToEnd() == "", "fixture process success");
                }
            }
        }

        static int Main(string[] args)
        {
            try
            {
                if (args.Length == 2 && args[0] == "fixture") return RunHiddenWindow(uint.Parse(args[1], CultureInfo.InvariantCulture));
                uint fixturePid = Win.GetCurrentProcessId();
                const string err = "ERR unavailable\n";
                string wrongImage = fixturePid + " \"C:\\DoesNotExist\\DeepSeek Harness.exe\"";
                Negative(wrongImage, "", "");
                Negative(wrongImage, "quit\n55\n", "");
                Negative(wrongImage, "exit\r\n55\n", "");
                Negative(wrongImage, "55", "");
                Negative(wrongImage, "55\n100\r\n", err + err);
                Negative("", "55\n", err);
                Negative(fixturePid + " \"DeepSeek Harness.exe\"", "55\n", err);
                Negative("2147483647 \"C:\\DoesNotExist\\DeepSeek Harness.exe\"", "55\n", err);
                Negative(wrongImage, " 55\n+55\n055\n54\n101\n\n" + new string('9', 300) + "\n", err + err + err + err + err + err + err);
                Fixture(0);
                Fixture(Win.Layered);
                Fixture(Win.Transparent);
                Console.WriteLine("PASS: 9 subprocess protocol cases; 3 hidden external fixture cases");
                return 0;
            }
            catch (Exception error)
            {
                Console.Error.WriteLine(error);
                return 1;
            }
        }
    }
}
