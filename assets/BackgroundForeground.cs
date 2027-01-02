using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

internal enum ForegroundOwner { Provider, Observer, Ambient, Unrelated, Unclassified }

// None of these identifiers are written to the evidence. PID or image alone
// cannot distinguish a child of the coordinator from a shared terminal.
internal struct ProcessStamp {
    public readonly uint Pid, Session, Parent;
    public readonly long Created;
    public ProcessStamp(uint pid, long created, uint session, uint parent) {
        Pid = pid; Created = created; Session = session; Parent = parent;
    }
    public bool Valid { get { return Pid != 0 && Created > 0 && Session != UInt32.MaxValue; } }
    public bool Same(ProcessStamp other) {
        return Valid && other.Valid && Pid == other.Pid && Created == other.Created && Session == other.Session;
    }
    public bool DirectChildOf(ProcessStamp parent) {
        return Valid && parent.Valid && Parent == parent.Pid && Pid != parent.Pid &&
            Session == parent.Session && Created >= parent.Created;
    }
}

internal sealed class ObservationScope {
    private readonly ProcessStamp root, observer;
    private readonly Func<uint, ProcessStamp> read;
    public ObservationScope(uint expectedRoot, ProcessStamp parent, ProcessStamp self, Func<uint, ProcessStamp> lookup) {
        if (expectedRoot == 0 || parent.Pid != expectedRoot || !self.DirectChildOf(parent))
            throw new ArgumentException("Cannot verify observer parent.");
        root = parent; observer = self; read = lookup;
    }
    // A missing, reused or unresolvable link is not evidence of an unrelated app.
    public ForegroundOwner Classify(ProcessStamp process, string image) {
        ForegroundOwner external = PassiveForegroundHistory.Classify(image, false);
        for (int depth = 0; depth < 32; depth++) {
            if (!process.Valid || process.Session != root.Session) return ForegroundOwner.Unclassified;
            if (process.Pid == root.Pid || process.Pid == observer.Pid)
                return process.Same(root) || process.Same(observer) ? ForegroundOwner.Observer : ForegroundOwner.Unclassified;
            if (process.Created < root.Created) return external;
            if (process.Parent == 0) break;
            ProcessStamp parent = read(process.Parent);
            if (!process.DirectChildOf(parent)) break;
            process = parent;
        }
        return external == ForegroundOwner.Unrelated ? ForegroundOwner.Unclassified : external;
    }
}

internal struct WindowStamp {
    public readonly IntPtr Window;
    public readonly ProcessStamp Process;
    public readonly ForegroundOwner Owner;
    public WindowStamp(IntPtr window, ProcessStamp process, ForegroundOwner owner) {
        Window = window; Process = process;
        Owner = window != IntPtr.Zero && process.Valid ? owner : ForegroundOwner.Unclassified;
    }
    public bool Same(WindowStamp other) {
        return Window == other.Window && Process.Same(other.Process) && Owner == other.Owner;
    }
}

internal sealed class PassiveForegroundHistory {
    internal const uint Foreground = 3, DesktopSwitch = 0x20;
    private readonly Func<IntPtr, uint, WindowStamp> ownerOf;
    private const int TimingLimit = 96;
    private struct TimedTransition {
        internal long OffsetMs;
        internal string Owner;
    }
    private readonly Func<long> elapsedMs;
    private readonly TimedTransition[] timing;
    private int retained, omitted;
    private uint armedAt, lastPoll, firstNullAt, eventAt, anchorAt;
    private WindowStamp previous, anchor, destination;
    private long anchorTime, lastUtcElapsed, lastMonotonic;
    private bool clockGap;
    private bool armed, canBridge;
    private int pending;

    public int ProviderTransitions, ObserverTransitions, AmbientTransitions, UnrelatedTransitions;
    public int UnclassifiedTransitions, DesktopSwitches, CoverageGaps;
    public int Samples, Events;
    public int NullPolls, BridgedNullPolls, BridgedSpans, MaxBridgedMs, NullEvents;
    public int InitialUnavailable, DesktopUnavailable, CallbackErrors, ObserverErrors;
    public int UnavailableSamples {
        get { return NullPolls - BridgedNullPolls + NullEvents + InitialUnavailable +
            DesktopUnavailable + CallbackErrors + ObserverErrors; }
    }

    public PassiveForegroundHistory(Func<IntPtr, uint, WindowStamp> owner, Func<long> elapsed = null) {
        ownerOf = owner;
        elapsedMs = elapsed;
        if (elapsed != null) timing = new TimedTransition[TimingLimit];
    }

    public static ForegroundOwner Classify(string image, bool ownProcess) {
        if (ownProcess) return ForegroundOwner.Observer;
        if (String.IsNullOrEmpty(image)) return ForegroundOwner.Unclassified;
        string name = Path.GetFileName(image).ToLowerInvariant();
        switch (name) {
            case "claude.exe":
            case "antigravity.exe":
                return ForegroundOwner.Provider;
            case "language_server.exe":
                return image.EndsWith(@"\antigravity\resources\bin\language_server.exe",
                    StringComparison.OrdinalIgnoreCase) ? ForegroundOwner.Provider : ForegroundOwner.Ambient;
            case "windowsterminal.exe": case "windowsterminalpreview.exe": case "conhost.exe":
            case "openconsole.exe": case "cmd.exe": case "powershell.exe": case "pwsh.exe":
            case "wsl.exe": case "mintty.exe": case "wezterm-gui.exe": case "alacritty.exe":
            case "node.exe": case "python.exe": case "pythonw.exe": case "electron.exe":
            case "dotnet.exe": case "java.exe": case "javaw.exe":
            case "applicationframehost.exe": case "msedgewebview2.exe": case "rundll32.exe":
                return ForegroundOwner.Ambient;
            default:
                return ForegroundOwner.Unrelated;
        }
    }

    public void Arm(IntPtr window, uint tick) {
        if (armed) throw new InvalidOperationException();
        if (window != IntPtr.Zero) previous = ownerOf(window, 0);
        armedAt = lastPoll = tick;
        armed = true;
        if (window == IntPtr.Zero || !previous.Process.Valid || previous.Owner == ForegroundOwner.Unclassified)
            InitialUnavailable++;
    }

    // A transition is a change of handle or its process identity, not an
    // attribution to the user. A stable handle can be reused by another process.
    // No handle, PID, program name, window title or input event is serialized.
    private void Observe(WindowStamp owner) {
        if (owner.Same(previous)) return;
        previous = owner;
        string category;
        switch (owner.Owner) {
            case ForegroundOwner.Provider: ProviderTransitions++; category = "provider"; break;
            case ForegroundOwner.Observer: ObserverTransitions++; category = "observer"; break;
            case ForegroundOwner.Ambient: AmbientTransitions++; category = "ambient"; break;
            case ForegroundOwner.Unrelated: UnrelatedTransitions++; category = "unrelated"; break;
            default: UnclassifiedTransitions++; category = "unclassified"; break;
        }
        if (timing == null) return;
        if (retained == TimingLimit) { omitted++; return; }
        // Receipt order and the observation stopwatch include both hooks and polls.
        // A delayed event's native timestamp is not the observation time.
        long offset = elapsedMs();
        timing[retained++] = new TimedTransition { OffsetMs = offset, Owner = category };
    }

    private void InvalidateBridge() {
        canBridge = false;
        pending = 0;
        destination = new WindowStamp();
    }
    public void CallbackFailure() { CallbackErrors++; InvalidateBridge(); }
    public void ObserverFailure() { ObserverErrors++; InvalidateBridge(); }

    public void NativeEvent(uint kind, IntPtr window, uint tick) {
        NativeEvent(kind, window, tick, 0, true);
    }
    public void NativeEvent(uint kind, IntPtr window, uint tick, uint thread, bool interactive) {
        if (!armed || unchecked((int)(tick - armedAt)) < 0) return;
        if (kind == DesktopSwitch) { DesktopSwitches++; InvalidateBridge(); return; }
        if (kind != Foreground) return;
        Events++;
        if (!interactive) { DesktopUnavailable++; InvalidateBridge(); return; }
        if (window == IntPtr.Zero) { NullEvents++; InvalidateBridge(); return; }
        WindowStamp target = ownerOf(window, thread);
        if (canBridge && pending > 0 && destination.Window == IntPtr.Zero &&
            target.Owner == ForegroundOwner.Unrelated && target.Window != anchor.Window &&
            unchecked(tick - firstNullAt) <= 32u && unchecked(tick - lastPoll) <= 32u) {
            destination = target;
            eventAt = tick;
        } else InvalidateBridge();
        Observe(target);
    }
    public void Sample(IntPtr window, uint tick, bool interactive) {
        Sample(window, tick, interactive, Stopwatch.GetTimestamp());
    }
    public void Sample(IntPtr window, uint tick, bool interactive, long clock) {
        if (!armed) return;
        Samples++;
        // The event hooks and 10 ms poll share a message pump. An extended stall
        // makes coverage indeterminate even if both endpoints look identical.
        if (unchecked(tick - lastPoll) > 1000u) { CoverageGaps++; InvalidateBridge(); }
        lastPoll = tick;
        if (!interactive) { DesktopUnavailable++; InvalidateBridge(); return; }
        if (window == IntPtr.Zero) {
            NullPolls++;
            if (!canBridge || destination.Window != IntPtr.Zero) { InvalidateBridge(); return; }
            if (pending++ == 0) firstNullAt = tick;
            return;
        }
        WindowStamp actual = ownerOf(window, 0);
        // A missing poll starts as missing evidence. Resolve it only when one
        // native event AND the next poll agree on a different verified external
        // window, with a continuous interactive desktop. Ticks can wrap and have
        // coarse resolution, so both endpoint clocks must bound the whole gap.
        if (canBridge && pending > 0 && destination.Same(actual) &&
            unchecked(tick - eventAt) <= 32u && unchecked(tick - anchorAt) <= 32u &&
            clock >= anchorTime && clock - anchorTime <= Stopwatch.Frequency * 32L / 1000L) {
            BridgedSpans++;
            BridgedNullPolls += pending;
            int elapsed = (int)Math.Ceiling((clock - anchorTime) * 1000.0 / Stopwatch.Frequency);
            MaxBridgedMs = Math.Max(MaxBridgedMs, Math.Max(elapsed, (int)unchecked(tick - anchorAt)));
        }
        InvalidateBridge();
        Observe(actual);
        canBridge = actual.Owner == ForegroundOwner.Unrelated && actual.Process.Valid;
        anchor = actual;
        anchorAt = tick;
        anchorTime = clock;
    }
    // A wall-clock jump can later cancel out, leaving consistent-looking
    // endpoints. Retain the gap even if the clocks agree at shutdown.
    public void CheckClock(long utcElapsed, long monotonic) {
        if (!armed || clockGap) return;
        if (utcElapsed < lastUtcElapsed || monotonic < lastMonotonic ||
            Math.Abs(utcElapsed - monotonic) > 32) {
            clockGap = true;
            CoverageGaps++;
            InvalidateBridge();
            return;
        }
        lastUtcElapsed = utcElapsed;
        lastMonotonic = monotonic;
    }

    public void Finish(uint tick) {
        if (!armed) return;
        if (unchecked(tick - lastPoll) > 1000u) CoverageGaps++;
        InvalidateBridge();
        armed = false;
    }
    public string State(bool complete) {
        if (!complete || Samples < 2 || DesktopSwitches != 0 || UnavailableSamples != 0 ||
            CoverageGaps != 0 || UnclassifiedTransitions != 0 || AmbientTransitions != 0) return "unknown";
        return ProviderTransitions + ObserverTransitions + UnrelatedTransitions > 0 ? "changed" : "stable";
    }
    public string CounterFields() {
        int ambiguous = AmbientTransitions + UnclassifiedTransitions + DesktopSwitches + UnavailableSamples + CoverageGaps;
        return String.Format(CultureInfo.InvariantCulture,
            @"""providerTransitions"":{0},""diagnosticTransitions"":{1},""otherTransitions"":{2},""ambiguousTransitions"":{3},""passive"":{4}",
            ProviderTransitions, ObserverTransitions, UnrelatedTransitions, ambiguous, Details());
    }
    public string TimingVersionField() {
        return timing == null ? "" : @",""timingVersion"":1";
    }
    public string TimingField(long elapsed) {
        if (timing == null) return "";
        var json = new StringBuilder(@",""transitionTiming"":{""entries"":[");
        long previousOffset = 0;
        for (int i = 0; i < retained; i++) {
            TimedTransition entry = timing[i];
            if (entry.OffsetMs < previousOffset || entry.OffsetMs > elapsed)
                throw new InvalidOperationException("Inconsistent observation stopwatch.");
            previousOffset = entry.OffsetMs;
            if (i != 0) json.Append(',');
            json.Append(@"{""offsetMs"":").Append(entry.OffsetMs.ToString(CultureInfo.InvariantCulture))
                .Append(@",""owner"":""").Append(entry.Owner).Append(@"""}");
        }
        return json.Append(@"],""omitted"":").Append(omitted.ToString(CultureInfo.InvariantCulture)).Append('}').ToString();
    }
    private string Details() {
        return String.Format(CultureInfo.InvariantCulture,
            @"{{""version"":2,""providerTransitions"":{0},""observerTransitions"":{1},""ambientTransitions"":{2},""unrelatedTransitions"":{3},""unclassifiedTransitions"":{4},""desktopSwitches"":{5},""unavailableSamples"":{6},""coverageGaps"":{7}," +
            @"""nullPolls"":{8},""bridgedNullPolls"":{9},""bridgedSpans"":{10},""maxBridgedMs"":{11},""nullEvents"":{12},""initialUnavailable"":{13},""desktopUnavailable"":{14},""callbackErrors"":{15},""observerErrors"":{16}}}",
            ProviderTransitions, ObserverTransitions, AmbientTransitions, UnrelatedTransitions,
            UnclassifiedTransitions, DesktopSwitches, UnavailableSamples, CoverageGaps, NullPolls,
            BridgedNullPolls, BridgedSpans, MaxBridgedMs, NullEvents, InitialUnavailable,
            DesktopUnavailable, CallbackErrors, ObserverErrors);
    }
}

internal static class BackgroundForeground {
    private const int DurationMs = 180000;
    private delegate void Handler(IntPtr hook, uint kind, IntPtr window, int obj, int child, uint thread, uint time);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr mod, Handler callback, uint process, uint thread, uint flags);
    [DllImport("user32.dll")] private static extern bool UnhookWinEvent(IntPtr hook);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    [DllImport("kernel32.dll")] private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll")] private static extern bool GetProcessTimes(IntPtr process, out long created, out long exit, out long kernel, out long user);
    [DllImport("kernel32.dll")] private static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll")] private static extern bool ProcessIdToSessionId(uint pid, out uint session);
    [StructLayout(LayoutKind.Sequential)]
    private struct BasicInformation {
        public IntPtr ExitStatus, Peb, Affinity, BasePriority, Pid, Parent;
    }
    [DllImport("ntdll.dll")] private static extern int NtQueryInformationProcess(
        IntPtr process, int kind, out BasicInformation info, int size, out int returned);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] private static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder path, ref int length);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] private static extern uint WTSGetActiveConsoleSessionId();
    [DllImport("user32.dll")] private static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint rights);
    [DllImport("user32.dll")] private static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder value, int bytes, out int needed);

    private static bool cleanup = true;
    private static ProcessStamp Stamp(IntPtr process, uint pid) {
        long created, exit, kernel, user;
        uint session, code;
        // The exit timestamp is undefined for a running process.
        if (!GetProcessTimes(process, out created, out exit, out kernel, out user) ||
            !ProcessIdToSessionId(pid, out session) || !GetExitCodeProcess(process, out code) ||
            code != 259u) return new ProcessStamp();
        BasicInformation basic;
        int size = Marshal.SizeOf(typeof(BasicInformation)), returned;
        uint parent = 0;
        if (NtQueryInformationProcess(process, 0, out basic, size, out returned) == 0 &&
            returned == size && basic.Pid.ToInt64() == pid && basic.Parent.ToInt64() > 0 &&
            basic.Parent.ToInt64() <= UInt32.MaxValue) parent = (uint)basic.Parent.ToInt64();
        return new ProcessStamp(pid, created, session, parent);
    }
    private static ProcessStamp Lookup(uint pid) {
        IntPtr process = OpenProcess(0x1000, false, pid);
        if (process == IntPtr.Zero) return new ProcessStamp();
        try { return Stamp(process, pid); }
        finally { if (!CloseHandle(process)) cleanup = false; }
    }
    private static WindowStamp cached;
    private static WindowStamp Owner(IntPtr window, uint sourceThread, ObservationScope scope) {
        var unknown = new WindowStamp(window, new ProcessStamp(), ForegroundOwner.Unclassified);
        uint pid, after;
        uint thread = GetWindowThreadProcessId(window, out pid);
        if (thread == 0 || pid == 0 || (sourceThread != 0 && thread != sourceThread)) return unknown;
        // PROCESS_QUERY_LIMITED_INFORMATION only. Re-check the process stamp
        // even for an unchanged HWND; only the image classification is cached.
        IntPtr process = OpenProcess(0x1000, false, pid);
        if (process == IntPtr.Zero) return unknown;
        try {
            ProcessStamp stamp = Stamp(process, pid);
            if (!stamp.Valid) return unknown;
            ForegroundOwner owner;
            if (stamp.Same(cached.Process)) owner = cached.Owner;
            else {
                var image = new StringBuilder(1024);
                int length = image.Capacity;
                owner = scope.Classify(stamp, QueryFullProcessImageName(process, 0, image, ref length)
                    ? image.ToString() : null);
            }
            if (GetWindowThreadProcessId(window, out after) != thread || after != pid) return unknown;
            cached = new WindowStamp(window, stamp, owner);
            return cached;
        } finally { if (!CloseHandle(process)) cleanup = false; }
    }
    private static bool Interactive(uint session) {
        if (WTSGetActiveConsoleSessionId() != session) return false;
        IntPtr desk = OpenInputDesktop(0, false, 1);
        if (desk == IntPtr.Zero) return false;
        try {
            var name = new StringBuilder(64);
            int needed;
            return GetUserObjectInformation(desk, 2, name, name.Capacity * 2, out needed) &&
                String.Equals(name.ToString(), "Default", StringComparison.OrdinalIgnoreCase);
        } finally { if (!CloseDesktop(desk)) cleanup = false; }
    }
    private static void Record(string name, string json) {
        string temp = name + "." + Guid.NewGuid().ToString("N") + ".tmp";
        byte[] bytes = new UTF8Encoding(false).GetBytes(json);
        using (var file = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
            file.Write(bytes, 0, bytes.Length);
            file.Flush(true);
        }
        File.Move(temp, name);
    }
    private static long UtcMillis() {
        return (DateTime.UtcNow.Ticks - 621355968000000000L) / TimeSpan.TicksPerMillisecond;
    }
    private static bool Uuid(string value) {
        Guid parsed;
        return Guid.TryParseExact(value, "D", out parsed) && parsed.ToString("D") == value;
    }
    private static bool Digest(string value) {
        if (value.Length != 64) return false;
        foreach (char c in value) if (!(('0' <= c && c <= '9') || ('a' <= c && c <= 'f'))) return false;
        return true;
    }
    private static bool ReadStop(string runId, long started, long deadline, out string nonce, out long terminalAt) {
        nonce = ""; terminalAt = 0;
        if (new FileInfo("stop.txt").Length > 256) return false;
        string[] lines = File.ReadAllText("stop.txt", new UTF8Encoding(false, true)).Split('\n');
        if (lines.Length != 4 || lines[0] != runId || !Uuid(lines[1]) || lines[3] != "" ||
            !Int64.TryParse(lines[2], NumberStyles.None, CultureInfo.InvariantCulture, out terminalAt) ||
            terminalAt < started || terminalAt >= deadline || terminalAt > UtcMillis()) return false;
        nonce = lines[1];
        return true;
    }
    [STAThread] private static int Main(string[] args) {
        uint coordinatorPid;
        if (args.Length != 5 || args[0] != "180" ||
            !UInt32.TryParse(args[4], NumberStyles.None, CultureInfo.InvariantCulture, out coordinatorPid) ||
            coordinatorPid == 0 || coordinatorPid.ToString(CultureInfo.InvariantCulture) != args[4]) return 2;
        if (!Uuid(args[1]) || !Uuid(args[2]) || !Digest(args[3])) return 2;
        var timer = new Stopwatch();
        string runId = args[2];
        string boundFields = String.Format(@"""requestId"":""{0}"",""kind"":""background"",""bindingSha256"":""{1}""", args[1], args[3]);
        Thread.CurrentThread.CurrentCulture = CultureInfo.InvariantCulture;
        int pid, session;
        using (Process self = Process.GetCurrentProcess()) { pid = self.Id; session = self.SessionId; }
        ObservationScope scope;
        try {
            ProcessStamp self = Lookup((uint)pid);
            if (self.Parent != coordinatorPid || self.Session != (uint)session) return 3;
            scope = new ObservationScope(coordinatorPid, Lookup(coordinatorPid), self, Lookup);
        } catch { return 3; }
        var history = new PassiveForegroundHistory(delegate(IntPtr win, uint threadId) {
            return Owner(win, threadId, scope);
        }, delegate { return timer.ElapsedMilliseconds; });
        Handler callback = delegate(IntPtr hook, uint kind, IntPtr win, int obj, int child, uint thread, uint time) {
            try { history.NativeEvent(kind, win, time, thread, kind == PassiveForegroundHistory.DesktopSwitch || Interactive((uint)session)); }
            catch { history.CallbackFailure(); }
        };
        IntPtr focus = IntPtr.Zero, desktop = IntPtr.Zero;
        long started = 0, deadline = 0, ended = 0, terminalAt = 0;
        string identity = "", nonce = "", outcome = "timeout";
        bool ready = false;
        try {
            focus = SetWinEventHook(3, 3, IntPtr.Zero, callback, 0, 0, 0);
            desktop = SetWinEventHook(0x20, 0x20, IntPtr.Zero, callback, 0, 0, 0);
            if (focus == IntPtr.Zero || desktop == IntPtr.Zero || !Interactive((uint)session)) return 3;
            Application.DoEvents();
            uint tick = unchecked((uint)Environment.TickCount);
            history.Arm(GetForegroundWindow(), tick);
            timer.Start();
            started = UtcMillis(); deadline = started + DurationMs;
            identity = String.Format(@"{0},""observerVersion"":2,""runId"":""{1}"",""pid"":{2},""startedAt"":{3},""deadlineAt"":{4}", boundFields, runId, pid, started, deadline);
            identity += history.TimingVersionField();
            Record("ready.json", "{" + identity + "}");
            ready = true;
            long drainAt = -1;
            while (timer.ElapsedMilliseconds < DurationMs && UtcMillis() < deadline) {
                Application.DoEvents();
                history.CheckClock(UtcMillis() - started, timer.ElapsedMilliseconds);
                history.Sample(GetForegroundWindow(), unchecked((uint)Environment.TickCount), Interactive((uint)session));
                if (drainAt >= 0 && timer.ElapsedMilliseconds >= drainAt) { outcome = "stopped"; break; }
                if (drainAt < 0 && File.Exists("stop.txt")) {
                    if (!ReadStop(runId, started, deadline, out nonce, out terminalAt)) { outcome = "invalid-stop"; break; }
                    drainAt = timer.ElapsedMilliseconds + 30;
                }
                Thread.Sleep(10);
            }
        } catch { history.ObserverFailure(); outcome = "invalid-stop"; }
        finally {
            history.Finish(unchecked((uint)Environment.TickCount));
            ended = UtcMillis(); timer.Stop();
            if (focus != IntPtr.Zero && !UnhookWinEvent(focus)) cleanup = false;
            if (desktop != IntPtr.Zero && !UnhookWinEvent(desktop)) cleanup = false;
            GC.KeepAlive(callback);
        }
        if (!ready) return 3;
        long elapsed = timer.ElapsedMilliseconds;
        if (elapsed >= DurationMs || ended >= deadline) outcome = "timeout";
        bool complete = outcome == "stopped" && cleanup && ended >= terminalAt && elapsed > 0 &&
            Math.Abs(ended - started - elapsed) <= 32;
        string fields = String.Format(@"""nonce"":""{0}"",""terminalAt"":{1},""endedAt"":{2},""outcome"":""{3}"",""cleanupVerified"":{4},""foreground"":""{5}"",""samples"":{6},""events"":{7},""elapsedMs"":{8},{9}",
            nonce, terminalAt, ended, outcome, cleanup ? "true" : "false", history.State(complete),
            history.Samples, history.Events, elapsed, history.CounterFields());
        Record("final.json", "{" + identity + "," + fields + history.TimingField(elapsed) + "}");
        return cleanup ? 0 : 4;
    }
}
