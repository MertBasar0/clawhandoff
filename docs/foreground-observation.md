# Check foreground activity during a desktop turn

Run the bridge in an interactive Windows session. Add `"observeForeground": true` inside an existing `desktop` (Claude Code or Design) or `antigravity-desktop` target. It is off by default. This setting belongs to the pinned target, so use it on a new handoff. The bridge needs the Windows .NET Framework 4 compiler, a local data directory with hard-link support and permission to run the observer there. The observer never brings an app to the foreground, switches conversations, types, clicks or reads the clipboard.

Use the normal `bridge_handoff_start_existing`, `bridge_handoff_attach` and `bridge_handoff_inspect` tools. The observer must be ready before a new message is dispatched. Missing readiness prevents that send. The 180-second observation limit is checked again when SQLite records the dispatch claim. The monitor stops at terminal reconciliation or at its own deadline. If an attachment returns early, reattach to the same handoff and turn. The deadline stays fixed.

## Reading the evidence

`foregroundEvidence.state` is independent of the remote reply, tool permissions, verification of work and any publishing decision. Applications requiring both delivery and focus should check both results.

- `pending` means final evidence has yet to be recorded. An inspection reads saved state only. Use attach to reconcile.
- `verified` requires a settled turn covered by the same observer, consistent timing and confirmed cleanup. Transitions only to unrelated windows are permitted.
- `unverified` covers provider or observer transitions, uncertain ownership, gaps, an elapsed observation window, invalid timing and cleanup failures. Preserve the original delivery result. Never resend a message to improve this measurement.

`observation` contains coverage and class counts. When native cleanup fails, validated counters may remain under `observation.measured`. A timed list retains the first 96 transitions as relative milliseconds and owner classes. Counts include later transitions, which are also counted under `omitted`. This list excludes window titles, message text, input, paths and process IDs. The observer uses local process identity to classify windows. Keep the bridge data directory private, as it also contains the usual handoff history and per-run receipts.

`phaseSummary` distinguishes startup, dispatch through settlement, and closing. Changes within 32 ms of an edge count as boundary events. This is local timing, including waits. A transition into the provider can also be caused by the user. Timing alone cannot establish who initiated it. Switching to another application while working normally requires no special action.

Each continuation has its own observer key. A second bridge process can collect an existing run. Terminal results are cached in the additive SQLite table `foreground_turns`. Reopening a completed turn reads its first result without a second send or new observer. A local abort does not prove that the remote agent stopped.

## Library use

The package exports `BackgroundObservation`, `observerRequestId`, `isObservationActive`, `preservesFocus`, `summarizeTurnStages` and `summarizeStages`. Integrators coordinating several participants can supply local timestamps for the producer, plan reservation and review to `summarizeStages`. Keep the same request binding and observation window throughout. The normal desktop transports report the single-turn stages directly.
