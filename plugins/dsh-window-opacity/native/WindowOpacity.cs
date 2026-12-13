using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace DshWindowOpacity
{
    internal enum Reply { Ok, Unavailable, Unsupported, Failed }

    internal static class Win
    {
        internal const int Style = -16, ExStyle = -20, ClassStyle = -26;
        internal const uint Child = 0x40000000, Popup = 0x80000000;
        internal const uint RegularFrame = 0x00C70000; // caption, thick frame, min/max boxes (DSH window overlay omits WS_SYSMENU)
        internal const uint Layered = 0x00080000, Transparent = 0x00000020;
        internal const uint Tool = 0x00000080, NoActivate = 0x08000000;
        internal const uint ColorKey = 1, Alpha = 2;
        internal const uint ClassDc = 0x00E0; // CS_OWNDC | CS_CLASSDC | CS_PARENTDC

        internal delegate bool EnumProc(IntPtr hwnd, IntPtr unused);
        [DllImport("user32.dll")] internal static extern bool EnumWindows(EnumProc callback, IntPtr unused);
        [DllImport("user32.dll")] internal static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
        [DllImport("user32.dll")] internal static extern IntPtr GetWindow(IntPtr hwnd, uint command);
        [DllImport("user32.dll")] internal static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
        [DllImport("user32.dll")] internal static extern bool IsWindowVisible(IntPtr hwnd);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] internal static extern int GetClassName(IntPtr hwnd, StringBuilder text, int size);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] internal static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int size);
        // Both style indexes are DWORD on both architectures. These are not pointer-valued slots.
        [DllImport("user32.dll", EntryPoint = "GetWindowLongW", SetLastError = true)] static extern uint GetWindowLong(IntPtr hwnd, int index);
        [DllImport("user32.dll", EntryPoint = "SetWindowLongW", SetLastError = true)] static extern uint SetWindowLong(IntPtr hwnd, int index, uint value);
        [DllImport("user32.dll", EntryPoint = "GetClassLongW", SetLastError = true)] static extern uint GetClassLong(IntPtr hwnd, int index);
        [DllImport("user32.dll")] internal static extern bool GetLayeredWindowAttributes(IntPtr hwnd, out uint key, out byte alpha, out uint flags);
        [DllImport("user32.dll")] internal static extern bool SetLayeredWindowAttributes(IntPtr hwnd, uint key, byte alpha, uint flags);
        [DllImport("user32.dll")] internal static extern bool RedrawWindow(IntPtr hwnd, IntPtr rect, IntPtr region, uint flags);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] internal static extern bool SetProp(IntPtr hwnd, string name, IntPtr value);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] internal static extern IntPtr GetProp(IntPtr hwnd, string name);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] internal static extern IntPtr RemoveProp(IntPtr hwnd, string name);
        [DllImport("kernel32.dll")] static extern void SetLastError(uint error);
        [DllImport("kernel32.dll")] internal static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
        [DllImport("kernel32.dll")] internal static extern bool CloseHandle(IntPtr handle);
        [DllImport("kernel32.dll")] internal static extern uint WaitForSingleObject(IntPtr handle, uint millis);
        [DllImport("kernel32.dll")] internal static extern uint GetCurrentProcessId();
        [DllImport("kernel32.dll")] internal static extern bool ProcessIdToSessionId(uint pid, out uint session);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] internal static extern bool QueryFullProcessImageName(IntPtr handle, uint flags, StringBuilder path, ref uint size);

        internal static bool ReadStyle(IntPtr hwnd, int index, out uint value)
        {
            SetLastError(0);
            value = index == ClassStyle ? GetClassLong(hwnd, index) : GetWindowLong(hwnd, index);
            return value != 0 || Marshal.GetLastWin32Error() == 0;
        }

        internal static bool WriteExStyle(IntPtr hwnd, uint value)
        {
            SetLastError(0);
            return SetWindowLong(hwnd, ExStyle, value) != 0 || Marshal.GetLastWin32Error() == 0;
        }
    }

    internal struct Layer
    {
        internal bool Layered, Readable;
        internal uint Key, Flags;
        internal byte Alpha;

        internal static Layer Read(IntPtr hwnd, uint style)
        {
            Layer state = new Layer();
            state.Layered = (style & Win.Layered) != 0;
            if (state.Layered)
                state.Readable = Win.GetLayeredWindowAttributes(hwnd, out state.Key, out state.Alpha, out state.Flags)
                    && state.Flags != 0 && (state.Flags & ~(Win.Alpha | Win.ColorKey)) == 0;
            return state;
        }

        internal bool Same(Layer other)
        {
            return Layered == other.Layered && (!Layered || (Readable == other.Readable
                && (!Readable || (Flags == other.Flags
                    && ((Flags & Win.ColorKey) == 0 || Key == other.Key)
                    && ((Flags & Win.Alpha) == 0 || Alpha == other.Alpha)))));
        }
    }

    // The property is scoped to this HWND generation, unlike a cached numeric HWND. It
    // detects recycling between requests; Win32 still cannot make check + write atomic.
    internal sealed class WindowLease
    {
        const string Property = "DeepSeekHarness.WindowOpacity.Lease.v1";
        readonly IntPtr token = new IntPtr(Guid.NewGuid().GetHashCode() | 1);
        readonly Func<bool> identity, bound;
        readonly Layer baseline;
        Layer expected;
        internal readonly IntPtr Hwnd;
        internal bool Marked { get { return identity() && Win.GetProp(Hwnd, Property) == token; } }
        bool CanWrite { get { return bound() && Marked; } }
        internal static bool HasLease(IntPtr hwnd) { return Win.GetProp(hwnd, Property) != IntPtr.Zero; }

        WindowLease(IntPtr hwnd, Func<bool> identity, Func<bool> bound, Layer baseline)
        {
            Hwnd = hwnd;
            this.identity = identity;
            this.bound = bound;
            this.baseline = expected = baseline;
        }

        internal static Reply Acquire(IntPtr hwnd, Func<bool> identity, Func<bool> bound, out WindowLease lease)
        {
            lease = null;
            uint style, cls;
            if (!bound() || !identity() || !Win.ReadStyle(hwnd, Win.ExStyle, out style) || !Win.ReadStyle(hwnd, Win.ClassStyle, out cls))
                return Reply.Failed;
            if ((style & Win.Transparent) != 0 || (cls & Win.ClassDc) != 0) return Reply.Unsupported;
            Layer baseline = Layer.Read(hwnd, style);
            if (baseline.Layered && !baseline.Readable) return Reply.Unsupported;
            var fresh = new WindowLease(hwnd, identity, bound, baseline);
            // Never treat a stranded previous helper's modified state as a fresh baseline.
            if (!bound() || !identity() || Win.GetProp(hwnd, Property) != IntPtr.Zero
                || !Win.SetProp(hwnd, Property, fresh.token)) return Reply.Failed;
            if (!fresh.CanWrite)
            {
                fresh.Release();
                return Reply.Failed;
            }
            lease = fresh;
            return Reply.Ok;
        }

        bool Observe(out uint style, out Layer state)
        {
            style = 0;
            state = new Layer();
            if (!CanWrite || !Win.ReadStyle(Hwnd, Win.ExStyle, out style)) return false;
            state = Layer.Read(Hwnd, style);
            return CanWrite;
        }

        internal Reply Apply(int percent)
        {
            uint style;
            Layer observed;
            if (!Observe(out style, out observed) || !observed.Same(expected)) return Reply.Failed;
            if ((style & Win.Transparent) != 0) return Reply.Unsupported;

            Layer desired = baseline;
            desired.Layered = desired.Readable = true;
            desired.Flags |= Win.Alpha;
            desired.Alpha = (byte)((percent * 255 + 50) / 100);
            if (observed.Same(desired)) return Reply.Ok;

            if (!observed.Layered)
            {
                // Preserve everything except our layer bit, including bits that changed since acquisition.
                if (!CanWrite || !Win.WriteExStyle(Hwnd, style | Win.Layered)) return Reply.Failed;
                expected = new Layer { Layered = true }; // our just-added bit has no attributes yet
                uint written;
                if (!Observe(out written, out observed) || written != (style | Win.Layered)
                    || !observed.Same(expected)) return Reply.Failed;
            }
            if (!CanWrite || !Win.SetLayeredWindowAttributes(Hwnd, desired.Key, desired.Alpha, desired.Flags)) return Reply.Failed;
            expected = desired;
            return Observe(out style, out observed) && observed.Same(desired) && (style & Win.Transparent) == 0
                ? Reply.Ok : Reply.Failed;
        }

        internal bool Restore()
        {
            uint style;
            Layer observed;
            if (!Observe(out style, out observed)) return false;
            if (!observed.Same(baseline))
            {
                // Don't clobber another writer's attributes or remove a layer now used for click-through.
                if ((style & Win.Transparent) != 0 || !observed.Same(expected) || !CanWrite) return false;
                if (baseline.Layered)
                {
                    if (!Win.SetLayeredWindowAttributes(Hwnd, baseline.Key, baseline.Alpha, baseline.Flags)) return false;
                }
                else
                {
                    if (!Win.WriteExStyle(Hwnd, style & ~Win.Layered)) return false;
                }
                expected = baseline;
                uint after;
                if (!Observe(out after, out observed) || !observed.Same(baseline)
                    || (!baseline.Layered && after != (style & ~Win.Layered))) return false;
            }
            // Ask for an asynchronous repaint; no show, activation, move, resize or z-order change.
            const uint InvalidateFrameAndChildren = 0x0485; // RDW_INVALIDATE | RDW_ERASE | RDW_ALLCHILDREN | RDW_FRAME
            if (!baseline.Layered && (!CanWrite || !Win.RedrawWindow(Hwnd, IntPtr.Zero, IntPtr.Zero, InvalidateFrameAndChildren))) return false;
            return Release();
        }

        internal bool Release()
        {
            return Marked && Win.RemoveProp(Hwnd, Property) == token;
        }
    }

    internal sealed class Desktop : IDisposable
    {
        const string Executable = "DeepSeek Harness.exe", Title = "DeepSeek Harness", Class = "Chrome_WidgetWin_1";
        readonly uint pid;
        readonly IntPtr process;
        Mutex writer;
        WindowLease lease;
        uint leaseTid;

        Desktop(uint pid, IntPtr process)
        {
            this.pid = pid;
            this.process = process;
        }

        internal static Desktop Open(string[] args)
        {
            uint id;
            if (args.Length != 2 || !uint.TryParse(args[0], NumberStyles.None, CultureInfo.InvariantCulture, out id)
                || id == 0 || id > int.MaxValue) return null;
            try
            {
                string path = args[1];
                if (path.Length < 4 || path[1] != ':' || path[2] != '\\'
                    || !string.Equals(path, Path.GetFullPath(path), StringComparison.OrdinalIgnoreCase)
                    || !string.Equals(Executable, Path.GetFileName(path), StringComparison.OrdinalIgnoreCase)) return null;
                const uint LimitedQueryAndSynchronize = 0x00101000;
                IntPtr handle = Win.OpenProcess(LimitedQueryAndSynchronize, false, id);
                if (handle == IntPtr.Zero) return null;
                try
                {
                    uint ownSession, theirSession;
                    if (!Win.ProcessIdToSessionId(Win.GetCurrentProcessId(), out ownSession)
                        || !Win.ProcessIdToSessionId(id, out theirSession) || ownSession != theirSession) return null;
                    var image = new StringBuilder(32768);
                    uint size = (uint)image.Capacity;
                    if (!Win.QueryFullProcessImageName(handle, 0, image, ref size)
                        || !string.Equals(path, image.ToString(), StringComparison.OrdinalIgnoreCase)
                        || Win.WaitForSingleObject(handle, 0) != 0x102) return null;
                    Desktop desktop = new Desktop(id, handle);
                    handle = IntPtr.Zero; // keep the process object, not just its numeric PID
                    return desktop;
                }
                finally { if (handle != IntPtr.Zero) Win.CloseHandle(handle); }
            }
            catch (ArgumentException) { return null; }
            catch (IOException) { return null; }
            catch (NotSupportedException) { return null; }
        }

        bool Alive { get { return Win.WaitForSingleObject(process, 0) == 0x102; } }

        bool LockWriter()
        {
            if (writer != null) return true;
            Mutex mutex = null;
            try
            {
                mutex = new Mutex(false, @"Local\DeepSeekHarness.WindowOpacity.v1." + pid.ToString(CultureInfo.InvariantCulture));
                try { if (!mutex.WaitOne(0)) return false; }
                catch (AbandonedMutexException) { } // any still-live HWND's marker will reject reacquisition
                writer = mutex;
                mutex = null;
                return true;
            }
            catch (UnauthorizedAccessException) { return false; }
            catch (WaitHandleCannotBeOpenedException) { return false; }
            catch (IOException) { return false; }
            finally { if (mutex != null) mutex.Dispose(); }
        }

        bool SameOwner(IntPtr hwnd, uint tid)
        {
            uint owner;
            return tid != 0 && Win.GetWindowThreadProcessId(hwnd, out owner) == tid && owner == pid;
        }

        bool Identity(IntPtr hwnd, uint tid)
        {
            if (!Alive || !SameOwner(hwnd, tid)) return false;
            var name = new StringBuilder(64);
            return Win.GetClassName(hwnd, name, name.Capacity) != 0 && name.ToString() == Class && SameOwner(hwnd, tid);
        }

        bool Bound(IntPtr hwnd, uint tid)
        {
            uint style;
            return Identity(hwnd, tid) && Win.GetAncestor(hwnd, 2) == hwnd && Win.GetWindow(hwnd, 4) == IntPtr.Zero
                && Win.ReadStyle(hwnd, Win.Style, out style) && (style & (Win.Child | Win.Popup)) == 0
                && SameOwner(hwnd, tid); // Never mutate a child or popup, including on rollback.
        }

        bool Candidate(IntPtr hwnd, uint tid)
        {
            uint style, ex;
            if (!Bound(hwnd, tid) || !Win.ReadStyle(hwnd, Win.Style, out style) || !Win.ReadStyle(hwnd, Win.ExStyle, out ex)
                || (style & (Win.Child | Win.Popup | Win.RegularFrame)) != Win.RegularFrame
                || (ex & (Win.Tool | Win.NoActivate)) != 0) return false;
            // The DSH workspace title, unlike detached DevTools and fixed-size Welcome.
            var title = new StringBuilder(4096);
            int length = Win.GetWindowText(hwnd, title, title.Capacity);
            if (length == 0 || length >= title.Capacity - 1) return false;
            string text = title.ToString();
            return (text == Title || text.EndsWith(" \u2014 " + Title, StringComparison.Ordinal)) && SameOwner(hwnd, tid);
        }

        bool Discover(out IntPtr hwnd, out uint tid)
        {
            IntPtr found = IntPtr.Zero;
            uint foundTid = 0;
            bool ambiguous = false;
            bool complete = Win.EnumWindows(delegate(IntPtr h, IntPtr ignored)
            {
                uint owner;
                uint t = Win.GetWindowThreadProcessId(h, out owner);
                if (owner != pid || !Candidate(h, t)) return true;
                if (found != IntPtr.Zero) { ambiguous = true; return false; }
                found = h;
                foundTid = t;
                return true;
            }, IntPtr.Zero);
            hwnd = found;
            tid = foundTid;
            if (!complete || ambiguous || found == IntPtr.Zero || !Candidate(found, foundTid)) return false;
            if (Win.IsWindowVisible(found))
            {
                // MainWindowHandle deliberately excludes hidden windows; for those the unique
                // role above is required instead. A visible minimized window need not be raised.
                try
                {
                    using (Process candidate = Process.GetProcessById((int)pid))
                        if (candidate.MainWindowHandle != found) return false;
                }
                catch (ArgumentException) { return false; }
                catch (InvalidOperationException) { return false; }
            }
            return Candidate(found, foundTid);
        }

        internal Reply Set(int percent)
        {
            ForgetDestroyed();
            if (!Alive) return Reply.Unavailable;
            if (!LockWriter()) return Reply.Failed;
            if (percent == 100)
            {
                if (lease != null) return Restore() ? Reply.Ok : Reply.Failed;
                IntPtr discovered;
                uint discoveredTid;
                // Standalone reset is a no-op unless a stranded owner is known. Never
                // write an untracked window or claim to reset a detected orphaned lease.
                return Discover(out discovered, out discoveredTid) && WindowLease.HasLease(discovered)
                    ? Reply.Failed : Reply.Ok;
            }

            IntPtr hwnd;
            uint tid;
            if (!Discover(out hwnd, out tid)) return Reply.Unavailable;
            if (lease != null && (lease.Hwnd != hwnd || leaseTid != tid))
            {
                if (!Restore()) return Reply.Failed;
                if (!Discover(out hwnd, out tid)) return Reply.Unavailable;
            }
            if (lease == null)
            {
                IntPtr target = hwnd;
                uint targetTid = tid;
                Reply acquired = WindowLease.Acquire(hwnd, delegate { return Identity(target, targetTid); },
                    delegate { return Bound(target, targetTid); }, out lease);
                if (acquired != Reply.Ok) return acquired;
                leaseTid = tid;
            }
            if (!Candidate(hwnd, tid)) return Reply.Unavailable;
            Reply result = lease.Apply(percent);
            // If a command got as far as a mutating operation but failed, stop managing
            // the layer unless ownership and the original state can still be proven.
            if (result != Reply.Ok && !Restore()) return Reply.Failed;
            return result;
        }

        void ForgetDestroyed()
        {
            if (lease != null && (!Alive || !SameOwner(lease.Hwnd, leaseTid))) lease = null;
        }

        internal bool Restore()
        {
            ForgetDestroyed();
            if (lease == null) return true;
            if (!lease.Restore()) return false;
            lease = null;
            return true;
        }

        public void Dispose()
        {
            // If Restore failed, leave the marker on the still-live generation. A
            // later helper must refuse to adopt an unverifiable modified baseline.
            Win.CloseHandle(process);
            if (writer != null)
            {
                writer.ReleaseMutex();
                writer.Dispose();
            }
        }
    }

    internal static class Program
    {
        // The Host starts this console-subsystem program with windowsHide and redirects stdin/stdout.
        // Bounded lines; no final unterminated command is applied on EOF.
        static string ReadCommand(TextReader input)
        {
            var line = new StringBuilder(5);
            bool overflow = false;
            while (true)
            {
                int c = input.Read();
                if (c < 0) return null;
                if (c == '\n')
                {
                    if (overflow) return "";
                    if (line.Length > 0 && line[line.Length - 1] == '\r') line.Length--;
                    return line.ToString();
                }
                if (line.Length == 5) overflow = true;
                else line.Append((char)c);
            }
        }

        static void Send(Reply result)
        {
            Console.Out.Write(result == Reply.Ok ? "OK\n" : result == Reply.Unsupported ? "ERR unsupported\n"
                : result == Reply.Failed ? "ERR failed\n" : "ERR unavailable\n");
            Console.Out.Flush();
        }

        static int Main(string[] args)
        {
            Desktop desktop = null;
            bool opened = false;
            int exit = 0;
            try
            {
                string line;
                while ((line = ReadCommand(Console.In)) != null)
                {
                    if (line == "quit" || line == "exit") break;
                    int percent;
                    if (line.Length < 2 || line.Length > 3 || line[0] == '0'
                        || !int.TryParse(line, NumberStyles.None, CultureInfo.InvariantCulture, out percent)
                        || percent < 55 || percent > 100 || line != percent.ToString(CultureInfo.InvariantCulture))
                    {
                        Send(Reply.Unavailable);
                        continue;
                    }
                    if (!opened)
                    {
                        desktop = Desktop.Open(args);
                        opened = true;
                    }
                    Send(desktop == null ? Reply.Unavailable : desktop.Set(percent));
                }
            }
            catch (IOException) { exit = 1; } // disconnected or closed input/output pipe
            finally
            {
                if (desktop != null)
                {
                    try { if (!desktop.Restore()) exit = 1; }
                    finally { desktop.Dispose(); }
                }
            }
            return exit;
        }
    }
}
