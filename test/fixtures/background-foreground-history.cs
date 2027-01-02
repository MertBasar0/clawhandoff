using System;
using System.Collections.Generic;
using System.Diagnostics;

internal static class BackgroundForegroundHistoryTests {
    private static int count;
    private static void Check(bool value, string message) {
        count++;
        if (!value) throw new Exception(message);
    }
    private const uint Start = 20000;
    private static readonly IntPtr A = new IntPtr(1), B = new IntPtr(2), C = new IntPtr(3);
    private static long At(long ms) { return Stopwatch.Frequency * ms / 1000L; }
    private static PassiveForegroundHistory Create(IDictionary<IntPtr, ForegroundOwner> owners, Func<long> elapsed = null) {
        return new PassiveForegroundHistory(delegate(IntPtr win, uint thread) {
            ForegroundOwner owner;
            return new WindowStamp(win, new ProcessStamp((uint)win.ToInt64(), 100, 2, 50),
                owners.TryGetValue(win, out owner) ? owner : ForegroundOwner.Unclassified);
        }, elapsed);
    }
    private static PassiveForegroundHistory History(IDictionary<IntPtr, ForegroundOwner> owners) {
        var history = Create(owners);
        history.Arm(A, Start);
        history.Sample(A, Start + 5, true, At(5));
        history.Sample(A, Start + 15, true, At(15));
        return history;
    }
    private static PassiveForegroundHistory Missing(IDictionary<IntPtr, ForegroundOwner> owners) {
        var history = History(owners);
        history.Sample(IntPtr.Zero, Start + 25, true, At(25));
        return history;
    }
    private static bool Rejects(uint claimed, ProcessStamp root, ProcessStamp self) {
        try {
            new ObservationScope(claimed, root, self, delegate(uint pid) { return new ProcessStamp(); });
            return false;
        } catch (ArgumentException) { return true; }
    }

    private static bool RejectsTiming(PassiveForegroundHistory history, long elapsed) {
        try { history.TimingField(elapsed); return false; }
        catch (InvalidOperationException) { return true; }
    }

    private static void CheckTiming() {
        var owners = new Dictionary<IntPtr, ForegroundOwner> {
            { A, ForegroundOwner.Unrelated }, { B, PassiveForegroundHistory.Classify(@"C:\Apps\Claude.exe", false) },
            { C, ForegroundOwner.Unrelated }
        };
        var chain = History(owners);
        chain.NativeEvent(3, B, Start + 22);
        Check(chain.TimingVersionField() == "" && chain.TimingField(22) == "" &&
            !chain.CounterFields().Contains("timing"), "An untimed synthetic history omits both timing fields.");

        long now = 0;
        Func<long> clock = delegate { return now; };
        var h = Create(owners, clock);
        h.Arm(A, Start);
        h.NativeEvent(3, B, Start - 1);
        h.Sample(A, Start, true);
        const string prefix = @",""transitionTiming"":{""entries"":[";
        const string suffix = @"],""omitted"":0}";
        Check(h.TimingVersionField() == @",""timingVersion"":1" && h.TimingField(now) == prefix + suffix &&
            h.CounterFields().Contains(@"""version"":2"), "No timing entry for the initial window or pre-arm event.");
        h.NativeEvent(3, B, Start);
        now = 15;
        h.Sample(B, Start + 15, true);
        h.NativeEvent(3, B, Start + 9);
        const string first = @"{""offsetMs"":0,""owner"":""provider""}";
        Check(h.TimingField(now) == prefix + first + suffix && h.ProviderTransitions == 1,
            "Zero offset is valid and repeated notifications and polls do not duplicate an observation.");
        h.Sample(A, Start + 15, true);
        owners[B] = ForegroundOwner.Observer;
        h.NativeEvent(3, B, Start + 4);
        now = 27;
        owners[C] = ForegroundOwner.Ambient;
        h.Sample(C, Start + 27, true);
        h.NativeEvent(3, new IntPtr(987654), Start + 2, 456789, true);
        string expected = prefix + first +
            @",{""offsetMs"":15,""owner"":""unrelated""},{""offsetMs"":15,""owner"":""observer""}" +
            @",{""offsetMs"":27,""owner"":""ambient""},{""offsetMs"":27,""owner"":""unclassified""}" + suffix;
        Check(h.TimingField(now) == expected,
            "Only the five classes and relative observation offsets persist, including tied and delayed events.");
        h.NativeEvent(3, IntPtr.Zero, Start + 28);
        h.NativeEvent(0x20, IntPtr.Zero, Start + 29);
        h.Finish(Start + 30);
        h.NativeEvent(3, A, Start + 31);
        h.Sample(A, Start + 32, true);
        Check(h.TimingField(30) == expected && h.State(true) == "unknown" &&
            h.DesktopSwitches == 1 && h.NullEvents == 1, "Missing samples and finished observers cannot add transitions.");
        var regression = Create(owners, clock);
        regression.Arm(A, Start);
        regression.NativeEvent(3, B, Start + 1);
        now = 26;
        regression.NativeEvent(3, A, Start + 2);
        Check(RejectsTiming(h, 26) && RejectsTiming(regression, 27),
            "Reject out-of-window and backwards clock readings before publication.");

        owners[B] = ForegroundOwner.Provider;
        owners[C] = ForegroundOwner.Unrelated;
        now = 0;
        h = Create(owners, clock);
        h.Arm(A, Start);
        var entries = new List<string>();
        for (uint i = 1; i <= 96; i++) {
            now = i;
            h.Sample(i % 2 == 0 ? A : C, Start + i, true);
            entries.Add(@"{""offsetMs"":" + i.ToString(System.Globalization.CultureInfo.InvariantCulture) +
                        @",""owner"":""unrelated""}");
        }
        string retained = prefix + String.Join(",", entries.ToArray());
        Check(h.TimingField(96) == retained + suffix && h.UnrelatedTransitions == 96,
            "Retain the first 96 changes with no omission at the limit.");
        for (uint i = 97; i <= 101; i++) {
            now = i;
            IntPtr next = i % 2 == 0 ? A : B;
            h.NativeEvent(3, next, Start + i);
            h.Sample(next, Start + i, true);
        }
        Check(h.TimingField(101) == retained + @"],""omitted"":5}",
            "Overflow preserves the prefix and counts omitted changes only once.");
        Check(h.UnrelatedTransitions + h.ProviderTransitions + h.ObserverTransitions + h.AmbientTransitions +
            h.UnclassifiedTransitions == entries.Count + 5, "Full counters include all retained and omitted changes.");
        Check(h.ProviderTransitions == 3 && h.State(true) == "changed" &&
            h.CounterFields().Contains(@"""providerTransitions"":3"),
            "A provider change after the timing limit still affects the foreground result.");
    }

    private static int Main() {
        var owners = new Dictionary<IntPtr, ForegroundOwner> {
            { A, ForegroundOwner.Unrelated }, { B, ForegroundOwner.Provider }, { C, ForegroundOwner.Unrelated }
        };
        var h = History(owners);
        h.NativeEvent(3, B, Start - 1);
        Check(h.State(true) == "stable" && h.Events == 0, "Exclude delayed pre-arm events.");
        h.NativeEvent(3, B, Start + 16);
        h.NativeEvent(3, A, Start + 17);
        h.Sample(A, Start + 25, true);
        Check(h.ProviderTransitions == 1 && h.UnrelatedTransitions == 1 && h.State(true) == "changed",
            "A provider can become foreground and leave before the next poll.");
        h = History(owners);
        h.Sample(C, Start + 25, true);
        h.Sample(A, Start + 35, true);
        Check(h.UnrelatedTransitions == 2 && h.ProviderTransitions == 0 && h.Events == 0, "Count observed unrelated window transitions.");
        owners[B] = ForegroundOwner.Ambient;
        h = History(owners);
        h.NativeEvent(3, B, Start + 20);
        Check(h.AmbientTransitions == 1 && h.State(true) == "unknown", "Shared terminal/runtime cannot be attributed.");
        owners[B] = ForegroundOwner.Observer;
        h = History(owners);
        h.NativeEvent(3, B, Start + 20);
        Check(h.ObserverTransitions == 1 && h.State(true) == "changed", "Observer foreground is retained.");
        h.NativeEvent(0x20, IntPtr.Zero, Start + 21);
        Check(h.DesktopSwitches == 1 && h.State(true) == "unknown", "Secure desktop overrides a known change.");
        h = History(owners);
        h.Sample(A, Start + 1230, true);
        Check(h.CoverageGaps == 1 && h.State(true) == "unknown", "A sampling stall cannot establish continuity.");
        Check(h.CounterFields().Contains(@"""ambiguousTransitions"":1") && h.CounterFields().Contains(@"""coverageGaps"":1"),
            "Wire classification cannot report unchanged after a gap.");
        h = History(owners);
        h.NativeEvent(3, new IntPtr(99), Start + 20);
        Check(h.UnclassifiedTransitions == 1 && h.State(true) == "unknown", "Record unknown owner without disclosing anything.");
        h = History(owners);
        h.Sample(A, Start + 20, false);
        h.Sample(IntPtr.Zero, Start + 30, true);
        Check(h.UnavailableSamples == 2 && h.State(true) == "unknown", "Preserve inaccessible foreground and desktop.");
        Check(History(owners).State(false) == "unknown", "Cleanup or deadline uncertainty overrides stable state.");
        Check(PassiveForegroundHistory.Classify(@"C:\Apps\ANTIGRAVITY.exe", false) == ForegroundOwner.Provider, "Antigravity Desktop.");
        Check(PassiveForegroundHistory.Classify(@"C:\Apps\Claude.exe", false) == ForegroundOwner.Provider, "Claude Desktop.");
        Check(PassiveForegroundHistory.Classify(@"C:\Programs\antigravity\resources\bin\language_server.exe", false) == ForegroundOwner.Provider, "Pinned runtime layout.");
        Check(PassiveForegroundHistory.Classify(@"C:\Programs\other\language_server.exe", false) == ForegroundOwner.Ambient, "Other language server.");
        Check(PassiveForegroundHistory.Classify("OpenConsole.exe", false) == ForegroundOwner.Ambient, "Shared terminal host.");
        Check(PassiveForegroundHistory.Classify("unknown.exe", true) == ForegroundOwner.Observer, "Exact observer process.");
        Check(PassiveForegroundHistory.Classify(null, false) == ForegroundOwner.Unclassified, "Missing process information.");
        var wrapped = Create(owners);
        wrapped.Arm(A, UInt32.MaxValue - 6);
        wrapped.Sample(A, UInt32.MaxValue - 2, true);
        wrapped.NativeEvent(3, C, 1);
        wrapped.Sample(A, 2, true);
        Check(wrapped.UnrelatedTransitions == 2 && wrapped.CoverageGaps == 0, "Windows tick rollover.");

        h = Missing(owners);
        h.NativeEvent(3, C, Start + 30);
        h.Sample(C, Start + 35, true, At(35));
        Check(h.State(true) == "changed" && h.UnavailableSamples == 0 && h.NullPolls == 1 &&
            h.UnrelatedTransitions == 1 && h.BridgedNullPolls == 1 && h.BridgedSpans == 1 &&
            h.MaxBridgedMs == 20 && h.CounterFields().Contains(@"""version"":2") &&
            h.CounterFields().Contains(@"""bridgedSpans"":1") && h.CounterFields().Contains(@"""ambiguousTransitions"":0"),
            "An event and two independent polls prove a short external change.");
        h = Missing(owners);
        h.Sample(IntPtr.Zero, Start + 35, true, At(35));
        h.NativeEvent(3, C, Start + 41);
        h.Sample(C, Start + 47, true, At(15) + At(32));
        Check(h.BridgedSpans == 1 && h.BridgedNullPolls == 2 && h.MaxBridgedMs == 32,
            "The entire bracket is at most 32ms, independent of null count.");
        h = Missing(owners);
        h.NativeEvent(3, C, Start + 30);
        h.Sample(C, Start + 48, true, At(45));
        Check(h.BridgedSpans == 0 && h.State(true) == "unknown", "Tick gap exceeds 32 ms.");
        h = Missing(owners);
        h.NativeEvent(3, C, Start + 30);
        h.Sample(C, Start + 45, true, At(48));
        Check(h.BridgedSpans == 0 && h.State(true) == "unknown", "Monotonic clock exceeds 32 ms.");
        h = Missing(owners);
        h.Sample(C, Start + 35, true, At(35));
        Check(h.UnavailableSamples == 1 && h.State(true) == "unknown", "A poll alone cannot explain missing focus.");
        h = Missing(owners);
        h.NativeEvent(3, A, Start + 30);
        h.Sample(A, Start + 35, true, At(35));
        Check(h.UnavailableSamples == 1 && h.UnrelatedTransitions == 0, "Repeated HWND is not a transition.");
        owners[B] = ForegroundOwner.Provider;
        h = Missing(owners);
        h.NativeEvent(3, B, Start + 30);
        h.Sample(B, Start + 35, true, At(35));
        Check(h.ProviderTransitions == 1 && h.UnavailableSamples == 1, "Provider transition remains visible.");
        owners[B] = ForegroundOwner.Ambient;
        h = Missing(owners);
        h.NativeEvent(3, B, Start + 30);
        h.Sample(B, Start + 35, true, At(35));
        Check(h.AmbientTransitions == 1 && h.UnavailableSamples == 1, "Shared terminal remains ambiguous.");
        h = Missing(owners);
        h.NativeEvent(3, IntPtr.Zero, Start + 28);
        h.NativeEvent(3, C, Start + 30);
        h.Sample(C, Start + 35, true, At(35));
        Check(h.NullEvents == 1 && h.UnavailableSamples == 2, "Null native event cannot be explained away.");
        h = Missing(owners);
        h.NativeEvent(0x20, IntPtr.Zero, Start + 26);
        h.NativeEvent(3, C, Start + 30);
        h.Sample(C, Start + 35, true, At(35));
        Check(h.DesktopSwitches == 1 && h.UnavailableSamples == 1, "Desktop switch breaks the interactive bracket.");
        h = Missing(owners);
        h.CallbackFailure();
        h.NativeEvent(3, C, Start + 30);
        h.Sample(C, Start + 35, true, At(35));
        Check(h.CallbackErrors == 1 && h.UnavailableSamples == 2, "Failed callback breaks the bracket.");
        h = History(owners);
        h.Finish(Start + 1016);
        Check(h.CoverageGaps == 1 && h.State(true) == "unknown", "Gap after final poll is still a gap.");
        h = Create(owners);
        h.Arm(IntPtr.Zero, Start);
        h.Sample(A, Start + 10, true);
        h.Sample(A, Start + 20, true);
        Check(h.InitialUnavailable == 1 && h.NullPolls == 0 && h.State(true) == "unknown", "No initial window.");
        h = Missing(owners);
        h.NativeEvent(3, C, Start + 22);
        h.Sample(C, Start + 35, true, At(35));
        Check(h.BridgedNullPolls == 0, "A delayed event preceding the null poll cannot establish a bridge.");
        var stamp = new ProcessStamp(100, 40, 2, 9);
        h = new PassiveForegroundHistory(delegate(IntPtr w, uint thread) {
            return new WindowStamp(w, stamp, ForegroundOwner.Unrelated);
        });
        h.Arm(A, Start);
        h.Sample(A, Start + 10, true);
        stamp = new ProcessStamp(101, 41, 2, 9);
        h.Sample(A, Start + 20, true);
        Check(h.UnrelatedTransitions == 1, "A reused HWND with another PID is not stable.");
        stamp = new ProcessStamp(101, 42, 2, 9);
        h.Sample(A, Start + 30, true);
        Check(h.UnrelatedTransitions == 2, "Creation time distinguishes reused PID and HWND.");

        var root = new ProcessStamp(101, 500, 2, 88);
        var self = new ProcessStamp(102, 510, 2, 101);
        var helper = new ProcessStamp(103, 515, 2, 101);
        var child = new ProcessStamp(104, 520, 2, 103);
        var scope = new ObservationScope(101, root, self, delegate(uint pid) {
            if (pid == 101) return root;
            if (pid == 103) return helper;
            return new ProcessStamp();
        });
        Check(scope.Classify(root, "node.exe") == ForegroundOwner.Observer &&
            scope.Classify(self, "helper.exe") == ForegroundOwner.Observer, "Both verified roots are attributed.");
        Check(scope.Classify(child, "powershell.exe") == ForegroundOwner.Observer,
            "A proven tool grandchild is attributed even with a generic terminal name.");
        Check(scope.Classify(new ProcessStamp(105, 450, 2, 9), "powershell.exe") == ForegroundOwner.Ambient,
            "A separate terminal is never claimed as a diagnostic.");
        Check(Rejects(102, root, self) && Rejects(101, root, new ProcessStamp(102, 510, 2, 66)),
            "A claimed parent must be the actual process parent.");
        Check(Rejects(101, root, new ProcessStamp(102, 510, 3, 101)) &&
            scope.Classify(new ProcessStamp(105, 530, 3, 101), "unrelated.exe") == ForegroundOwner.Unclassified,
            "Cross-session identities cannot establish an owner.");
        Check(scope.Classify(new ProcessStamp(101, 610, 2, 88), "node.exe") == ForegroundOwner.Unclassified,
            "A recycled root PID is untrusted.");
        helper = new ProcessStamp(103, 530, 2, 101);
        Check(scope.Classify(child, "helper.exe") == ForegroundOwner.Unclassified &&
            Rejects(101, root, new ProcessStamp(102, 490, 2, 101)), "A process cannot predate its parent.");
        Check(scope.Classify(new ProcessStamp(105, 530, 2, 99), "helper.exe") == ForegroundOwner.Unclassified,
            "Missing ancestry cannot establish an unrelated application.");
        h = Missing(owners);
        h.NativeEvent(3, C, Start + 30, 2, false);
        h.Sample(C, Start + 35, true, At(35));
        Check(h.DesktopUnavailable == 1 && h.UnavailableSamples == 2, "No bridge through an inaccessible desktop.");
        h = Missing(owners);
        h.NativeEvent(3, C, Start + 30);
        h.Finish(Start + 31);
        Check(h.UnavailableSamples == 1 && h.State(true) == "unknown", "Pending null without a final confirming poll.");
        h.ObserverFailure();
        Check(h.ObserverErrors == 1 && h.UnavailableSamples == 2 &&
            h.CounterFields().Contains(@"""observerErrors"":1") && h.State(false) == "unknown",
            "Retain earlier readings on a measurement or cleanup failure.");
        CheckTiming();
        h = History(owners);
        h.CheckClock(132, 100);
        Check(h.CoverageGaps == 0, "The 32 ms clock uncertainty bound is inclusive.");
        h.CheckClock(131, 110);
        h.CheckClock(150, 150);
        Check(h.CoverageGaps == 1 && h.State(true) == "unknown", "Backwards UTC cannot recover by shutdown.");
        h = History(owners);
        h.CheckClock(133, 100);
        h.CheckClock(200, 200);
        Check(h.CoverageGaps == 1 && h.State(true) == "unknown", "Transient disagreement cannot disappear.");
        Console.WriteLine(count + " pure foreground checks passed.");
        return 0;
    }
}
