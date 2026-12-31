# brainhouse — project todos

The UI rewrite at the end is planned but not imminent (maintainer, 2026-12-24). It deletes the dock, so
weigh it before starting anything under "Layout".

## [HIGH] Abstract the terminal integration (iTerm2 → pluggable)

Everything terminal-facing is currently hardwired to iTerm2:
`ITERM_SESSION_ID` GUID capture in the hooks (`dispatcher.mjs`,
`session-start-procs.mjs`), `iterm_session_id` stamping through the
hook-event schema and panels, pane-GUID supersede matching, and
`revealItermSession`'s AppleScript in `server/src/processes/native.ts`.
Extract a terminal-adapter interface — identity capture (a stable
pane/window id from the hook environment), reveal(id) (focus and
no-focus variants), and liveness — with iTerm2 as the first adapter, so
Terminal.app / Ghostty / kitty / WezTerm / tmux can slot in behind the
same panel fields. Panel schema should carry a generic
`terminal_ref: { kind, id }` rather than an iTerm-only GUID column.

## [HIGH] Collect the questions asked in each project

A dedicated area, separate from the panels, for the questions asked in each
project. Two asks, the second meant to replace the first's direction:

- **"How does this work?" questions.** Start narrow: watch for `/btw` in
  transcripts and store each question with its session id, project, and
  timestamp, beside intentions, with a UI to browse them. Later, widen past
  `/btw`, by heuristic or model.
- **HUD mode + question tagger (2026-08-27).** `/btw` is the right idea with
  the wrong UX. A UI mode shaped like a HUD rather than the grid, fed by an
  out-of-band model pass that labels user turns question, directive, or
  control. Designed and not started:
  `docs/superpowers/specs/2026-08-27-question-tagger-design.md`, which has the
  measurements showing that no cheap rule works. Its first step needs no model:
  log the `AskUserQuestion` calls already in the transcripts.

## [HIGH] Cap browser-MCP spawn at the MCP config

Sessions launch `@playwright/mcp` and `chrome-devtools-mcp` servers they
never browse with: on 2026-08-26, **116 processes and 6.05 GB RSS** held by
18 live sessions, none of them orphaned. The top widget's reclaimable-memory
banner cleans that up by hand; capping the spawn at the MCP config prevents
it, and is the better fix.

Tested 2026-08-26, which the banner's batch-kill depends on: TERM to the four
`@playwright/mcp` processes under a 4-day-old `claude --continue` left that
session running (state `S+`) and it did not respawn them. Killing under a live
session is therefore safe for the session itself. Still unknown: what that
session does when it *next* reaches for a browser tool — whether the harness
reconnects on demand or the call just fails.

## Use the tool-use `description` field for capsule summaries

**Needs a ruling first (2026-12-25).** This entry is from May. Bash capsules have shown the condensed
command since June, and were tuned again in August, so putting the description first would undo
that. It is built on the branch `claude/bash-descriptions`: the description as the label, and the
command on hover.

The case for it: the model already writes a short plain-English summary of most calls ("List files in
current directory"), which scans faster than the input, most of all for Bash, whose `command` is opaque,
and Agent, where the description is the point of the call. If the description and the input disagree
(rare but possible), probably show both, with the description on top.

## Startup and page load

None currently painful.

- **Show the startup scan's progress, and hold back partial panels.** The
  scan lists its files before it reads them, and `trpc.scanProgress` says how
  many are done, of how many (the debug tile shows it). Still to do: tell
  "still catching up" from "live" in the UI, like a progress bar that goes
  away once every transcript is read, and batch a session's deltas until its
  backlog is fully ingested, so the UI stops churning through partial state.
- **Client bundle**: build warns about >500 kB chunks — no
  code-splitting today (1.14 MB entry chunk; mermaid already split).
- **Render storm**: everything still mounts at once; the grid could
  virtualize or stagger below-the-fold panels if panel counts grow.
- **[TEST CASE] Misbehaving subagent status tracking.** Subagent statuses were
  tracked incorrectly around the cold-start flood of 2026-06-16, in the session
  that filed this. Pin its transcript path and the offending record's `ts` as a
  fixture for the liveness logic (relates to f8dc933).

## Delta stream: protocol version and sequence numbers

The client can't tell when it's talking to a server built from different
code, and it can't detect a dropped delta. Neither has hurt yet (2026-11-15):

- **Gaps heal on reconnect.** `httpSubscriptionLink` re-runs the `deltas`
  subscription, which yields a fresh snapshot first, so a dropped
  connection never leaves a hole.
- **Mismatches are mostly covered.** A client rebuild broadcasts
  `client_build_updated` and open tabs reload. The uncovered case is a
  server-only change to the `Delta` shape: the server restarts, the old
  bundle reconnects and misreads the new deltas until it is reloaded.

Fix when that case first bites: stamp the snapshot with a protocol version
and give each delta a sequence number. A client that sees a different
version reloads; one that sees a gap asks for a fresh snapshot. Remove the
`unknown as Delta` cast in `client/src/useDeltaStream.ts` at the same time,
and harden its `onError → offline` path (defensive only: tRPC v11 reconnects
by itself). Don't raise `LIVE_WINDOW` to paper over replay problems.

## Layout: drag, resize, tiling, and the dock

One direction, roughly in order. The rewrite below would drop the dock items.

- **Universal object drag.** Any session in any state can be picked up, and
  every plausible drop target accepts the attempt; the drop site decides whether
  the move means anything, and shows a "no" cursor or no-ops if not. Today
  dragging works only where it was wired up: a done panel can't be reordered
  against live ones, and an ended one can't be dragged to the trash. Needs a
  handle on every PanelCard (nested, live, done, mini, ended, pinned), and as
  targets the dock (demote from the grid), the trash button, and, later, each
  panel's header ("merge", or "open relative to"). Open question: a ghost
  preview at the target, or the native drag image plus the `.drop-target`
  outline the grid slots use? Probably the latter.
- **Drag to resize.** Drag a panel's edges or corners to give it more cells,
  which generalizes the `wide` set to arbitrary column and row spans, saved per
  panel id. Needs grid-line snapping and a small handle.
- **Tiled window management.** Replace the auto-fill grid with a tiling
  layout: drag panels into slots, resize between rows, and keep a layout per
  project. Likely needs its own layout state in `App.tsx` and a thin manager
  component.
- **Rate-limit panel churn (2026-08-03).** Status flips, supersede dims,
  cold-start floods, and delta bursts re-slot and animate windows in quick
  succession. Coalesce, so a panel that flips live→done→live inside a beat
  doesn't bounce through the grid, and stagger mass transitions. **Mechanism in
  windease, policy here:** its `ThrottlePolicy` has `dwell` per machine,
  `stagger`, and `notifyMs`, and brainhouse sets only `notifyMs`
  (`client/src/layout/store.ts`). Configure it rather than pre-filtering the
  delta stream.
- **Prune dead sessions from the dock harder (2026-08-03).** It accumulates
  far too many. Shorten retention for `mini` panels whose session has ended, or
  cap the dock at N dead sessions and evict the oldest idle first; pinned and
  user-kept panels are exempt.
- **Group subtasks in the dock (2026-08-03).** Subagent panels should nest under
  their parent's dock entry, as they do inside session windows, not float as
  tiles of their own.

## Token, cost, and time statistics

The capsule shows a running total per session, with cost and context size.
What's missing is anything over time.

- **Keep a time series, for sparklines.** Totals only today. Append a sample
  (timestamp, buckets, context size) on each `resource_usage` event, in a capped
  ring buffer (say 200), sent as a new `panel_sample` delta or inside
  `panel_update`. It feeds small charts in the popovers that exist:
  cumulative spend in TokenTooltip, window size in ContextSizeTooltip, turn
  duration in SessionTimeTooltip; and an activity sparkline on project widgets.
  Open question: in memory is enough for live sessions, and saving to disk
  would chart retired ones too.
- **Rates and rollups.** Tokens per minute while live, and a per-project total
  over a span ("~3M tokens in ~/src/foo this week").
  `session_summary.total_tokens` has each session's lifetime total.
- **Budgets.** Per-project budget prefs that flash the panel when crossed.
- **Foreign-hook overhead.** Detect text injected by hooks that aren't
  brainhouse's, from the JSONL. Speculative until it's seen to matter.
- **Pricing table upkeep.** `server/src/tokenPricing.ts` was read 2026-12-25; a
  model that ships later shows no $ until it is added. Consider a build-time
  pull from a versioned source.
- **One model shows no $.** Its price depends on each request's prompt length
  (see the table's notes). `addUsage` (`server/src/tokens.ts`) sees each request,
  so it could split that model's totals by length once both prices are in.
- **Usage may be counted more than once.** Claude Code may write one record per
  content block of a message, each repeating the message's `usage`. If so,
  `extractUsage` in `server/src/parser.ts` counts it once per block. Check a
  real transcript for records that share a `message.id`, and count each id once.

## Titles and the title bar

- **More timers.** The title bar shows one: time since the last event while
  live, `+5m` when done or mini. Others, each useful in different states:
  - since the last user prompt (how long has it worked unattended?)
  - time in the current state (busy for 20 minutes isn't idle for 20)
  - time to first token of the current turn
  - think and tool time against idle time, summed over the session
  - when Stop or SubagentStop actually fired, against the last event ingested
  - time since pin, since pinned panels don't auto-demote

  Open question: probably one by default and a hover reveal for the rest,
  perhaps in the meta layout's second row.
- **Layered titles** ("opened: setup → now: bug") instead of replacing in place.
  Cheap to try once there are stronger signals to layer.
- **Tool-mix heuristic** ("mostly Bash on Docker files → container debugging").
  Signal against noise is unclear; revisit if titles still feel stale.
- **Tell `general-purpose` subagents apart by their description**, which reads
  like a category and has no structure. By ambition: keyword chips from its verbs
  ("review", "find", "audit"), cheap and heuristic; a documented prefix
  vocabulary (`review:`, `search:`) rendered as a badge, which fits "expose the
  powerful primitive"; or embedding and clustering, overkill at this volume.
  Pairs with the icons in `docs/claude-code-agents.md`, which tell the built-in
  types apart.

## Timeline, replay, and trace

- **Inline timeline.** A third body class, `view-timeline`, so a panel can show
  its events as the timeline without a lightbox.
- **Cross-panel timeline.** A `/timeline` page with marks from every live panel,
  with lanes grouped by panel or a filter chip strip.
- **Playback**, at 1× / 4× / 16×: a play button on the timeline and on
  `/?replay=`'s scrubber, to watch a session unfold. Not decided for the replay.
- **Lane filters**, since every present lane always renders.
- **Density.** Switch to a histogram bin per pixel when the visible span has
  over 2k marks.
- **Persist the timeline's view**, granularity, and selection per panel in intentions.
- **Consider d3-brush/d3-zoom** if the hand-rolled interaction groans under edge
  cases, like two-finger trackpad zoom on Safari.
- **Trace beside the replay scrubber.** Which transform handled the event at the
  cut, what it pushed, and what scratch state changed: a small extension of
  `client/src/components/TraceTab.tsx`.
- **Replay a parent with its subagents.** It holds one JSONL; this needs several
  files merged by timestamp. Deferred: one file covers debugging transforms.
- **TraceTab lists only the loaded events.** Loading older ones there also needs
  them traced: the trace covers just what the panel's pipeline pass was given,
  so they would all read as unmatched.
- **Diagrams of the pipeline**: static Mermaid in `docs/` first (trivial), then
  composable ones, each transform a reusable node snapped into a per-scenario
  explainer (d3 or react-flow, bigger). The user's words: "more in line with
  something like a flowchart that shows what comes in, what transforms it, and
  what goes out, and ideally in a format where we could compose diagrams out of
  many of those."

## Rendering tool calls and records

- **Merge consecutive separate Edits** on one file into shared hunks, as edits
  within one MultiEdit already are; each still gets its own hunk in the lightbox.
- **Per-op `+N −M` chips** in the lightbox header, beside the per-file total.
- **Detail layers.** Turn "collapse noisy tool results" into levels: `summary`
  (a one-line chip), `standard` (today's panel), and `full` (the lightbox). Set a
  default per artifact type, not per tool ("file read", "tool result", "agent
  prompt", "agent final message"), and let the user shift the global floor or pin
  a type.
- **Newer record types.** Decide which passthrough `meta` records deserve
  first-class rendering. Seen so far: `custom-title`, `agent-name`,
  `subagent-meta`, `permission-mode`, `agent-color`, `pr-link`,
  `queue-operation`, `file-history-snapshot`, `attachment`, `last-prompt`.
- **Scratchpad dirs.** Newer sessions get
  `/private/tmp/claude-<uid>/<project-slug>/<session-uuid>/scratchpad`, which
  maps to a panel by string operations alone. Open question whether to support it
  at all (2 sessions and 12 mentions in the watched logs when filed): abbreviate
  the path in tool calls, or add a way to peek at a live session's scratchpad.

## Project widgets and project color

- **Content**: key files (`key_files_json`) and the last-prompt summary
  (`key_decisions`), both already in `session_summary`.
- **Exclusions pref**: hide specific projects from prefs.
- **Cold-project rule**: optionally show a widget only when its project has had
  no activity in N days.
- **Restore a dismissed widget.** It stays hidden until its `hidden_at` row is
  cleared. Add a `show` affordance if that proves annoying.
- **Clamp project color everywhere it's compact.** `badgeColor()`
  (`client/src/lib/worktree.ts`) lifts dim themes, like brainhouse's `#320053`,
  to a visible saturation and lightness while keeping the hue. The processes
  widget uses it; ProjectWidgetCard and ProjectWidgetChip accents, and the title
  bar's account and project chips, should too. Or flip the model: keep only the
  hue at the source, as a `.hued` variable, and let each consumer choose S and L.
- **The auto-picked `.hued` foreground ignores WCAG.** `buildTheme`
  (`server/src/theme.ts`) picks black or white by a YIQ threshold of 128, while
  every other color choice goes by WCAG contrast (`server/src/contrast.ts`).
  Switching turns some mid-tones' text from white to black (pure red: 4.0:1 on
  white, 5.3:1 on black), so look at the themes in use first.

## Awaiting-input notifications

No urgency.

- **Favicon badge or dot**, beside the title flash. Needs a small canvas helper.
- **Panel-level wake-up.** When the flag flips on, scroll the panel into view and
  pulse it. Today that happens only on a toast click.

## Hooks and onboarding

`hookRegistry()` in `bin/init.js` is the one list of brainhouse's hooks.

- **Show what `brainhouse init` changes, before it does.** `--dry-run` exists and
  a new user won't think of it. First run should show a diff, say why each hook
  is there (Stop → instant idle detection, Notification → awaiting-input badge),
  and make the `brainhouse: true` marker that reverses them prominent.
- **Install prompts too, optionally.** The checklist convention, the end-of-turn
  "did you learn anything", and the self-assessment and interruption hints are
  prompts the user needs in their CLAUDE.md or a skill, and nothing tracks them.
- **Rules for both:** never modify a user's file without showing the diff; wrap
  brainhouse's text in `<!-- brainhouse:start -->` / `<!-- brainhouse:end -->` so
  uninstall is mechanical; make each addition opt-in, not bundled; and offer
  "what does brainhouse touch on my machine?" at any time (`brainhouse status`,
  or in the UI).
- **An in-app hooks manager**, in the gear popover or on a `/hooks` page: every
  hook with its description and a toggle per account, showing installed against
  available from each `~/.claude-*/settings.json`. A toggle either rewrites
  settings.json, which is simpler, or keeps a per-account opt-out list the
  dispatcher reads, which survives a rerun of `brainhouse init`.
- **Broaden session-procs-reminder past a strict session id.**
  `/procs/by-session/:sessionId` leaves out discovered rows and rows whose session
  has unregistered, even when this session almost certainly started them, like a
  `vite` whose parent shell exited. Include rows whose `cwd` descends from the
  session's. The risk is naming a server that another session in the project
  owns; the model can confirm by `bash_id` or port before acting.

## Focus tracker (`utils/focus/`)

Its Hammerspoon half writes which Claude session's terminal has focus to
`~/.claude/focus/active`. **Nothing in brainhouse reads that file**, so no panel
is highlighted yet. The contract is in `utils/focus/README.md`.

- Read the file in the server and highlight the matching panel.
- Move the register and unregister scripts under `hooks/dispatcher.mjs`, which
  already has SessionStart and SessionEnd routes, to save two hook calls.

## Agent signals: what a session is doing and needs

A wishlist, not ready to build. Some need Claude Code to adopt a convention;
others only need brainhouse to recognize one the agent follows.

- **Checklists, further** (the `brainhouse-checklist` block works today):
  distinguish the starting plan from mid-stream additions, show what a revision
  added or removed in the bubble itself, and show time elapsed per item so a
  stuck one is obvious.
- **Progress that isn't a checklist.** A "status only" update that replaces one
  line rather than stacking bubbles, numeric progress (`{done: 23, total: 100}`)
  as a bar, and "waiting on" hints (`external API`, `long-running build`) so the
  silence is expected.
- **Does this turn expect a reply?** `expects_reply: bool | 'optional'`, to
  de-emphasize panels that aren't blocking on anyone.
- **Is this urgent?** `urgency: 'info' | 'attention' | 'blocking'`, to tell "I
  need a decision now" and catastrophic results from background progress. Feeds
  the awaiting-input alerts, as `expects_reply` would.
- **Subagent intent.** A self-summary the subagent updates as it works, beside the
  parent's `description`, to show drift: "the goal was X but it is now off doing Y."
- **Confidence.** "Check my work" against "well-trodden", as a badge per bubble or
  tool call.
- **Projected cost.** "This next step will probably need ~50k more tokens", so a
  session can be killed before it spirals.
- **Interruption points.** "Ok to interrupt here" against "in the middle of an
  atomic operation". Could replace some of the dance around SubagentStop.
- **"Did you learn anything worth remembering?"** At session end, or from a
  "harvest learnings" button, ask the agent, then let the user accept, edit, or
  discard each item before anything is written; agents volunteer things that
  aren't worth keeping. Homes: a per-project file (`<cwd>/.claude/learnings.md`),
  global memory, or a `session_summary.learnings` field to query later. Unlike
  `key_decisions`, which is about the work, a learning is about the world: a
  constraint, a quirk, a convention.

## `npm run check` fails on files nobody is editing

`biome check` reports format errors in `client/.ladle/components.tsx` and
`client/src/ReplayView.tsx`, and an empty-title error on
`client/src/assets/icons/jq.svg`. Seen 2026-10-10 on a clean tree. Fix them or
exclude them, so the check means something again.

## UI rewrite (planned, not imminent; 2026-12-24)

No code is written. windease supports the dashboard wanted, one that rearranges itself constantly with
items sized by importance; the design below was made to test that, and stalled on the job model.

**What was wrong with 1.0:** too much on screen at once (dock, `top`-like widget, and eight transcripts), too
heavy, and glow effects that don't earn their cost. **Priorities, in order:** *is anything waiting for me
right now*; see timely artifacts without opening Preview and losing focus; timeliness over per-session
conversation flow.

**Settle first: jobs are the currency, not sessions, and one session can have content in more than one
band.** The earlier rank model was one card per session, with a session in the band promoted out of the grid;
all of it needs redoing against jobs. What a job is, how it's derived from a transcript, and its lifecycle
are undefined.

**Shell (provisional),** re-slotting the nested strips in `client/src/layout/store.ts`:

```
┌─────────────────────────────────────┐
│ topbar                    (sizing.h)│  root strip, axis y
├─────────────────────────────────────┤
│ attention band            (sizing.h)│  hidden when empty
├──────────────────────┬──────────────┤
│    priority grid     │  artifacts   │  workarea strip, axis x
│                      │   column     │  ← draggable seam
└──────────────────────┴──────────────┘
```

- The band is a new root-strip pane, hidden with `hideNode` when nothing waits, so its presence answers "is
  anything waiting" from the corner of an eye.
- The sidebar pane becomes the artifacts column, keeping its `hints.maxSize` cap and its seam.
- The processes widget becomes a pinned tile in the grid, which deletes the `main-area` strip level.
- **The dock is deleted.** Overflow is not rendered; finding old work moves to search.
- The grid's capacity is `maxRows`, derived from a minimum legible cell height, not an arbitrary N.
- Rank changes have hysteresis: promote at once, demote only after the condition holds. windease's `dwell` is
  keyed to its own machines, so this is brainhouse's own pure function.

**Four specs, in this order:**

1. Shell, attention model, and priority grid. Blocked on the job model.
2. Artifact surfacing: extract every artifact a session produces, store it, render it inline. The largest
   piece, and the thing most wanted. It can land into an empty region without blocking the shell.
3. Recently closed, which with transcript search (built 2026-10-08) makes deleting the dock safe.
4. The job model, which blocks 1 and may belong inside it.

**How windease fits:** `gridStrategy`. Priority is `childOrder`; importance is `placement.span`, in cells; it
packs first-fit, so a later small item fills the hole a big one left; `maxRows`/`maxItems` push the rest to
`unplaced`; reordering animates at `settleMs`; pinning outranks everything. Against thrash, `stagger` is the
most valuable of the `ThrottlePolicy` levers for a busy wall.

**Copy `~/src/portfolio`, not the 1.0 client:** `src/components/TileWorkspace.tsx` and `src/lib/tileLayout.ts`
are a working precedent, one `gridStrategy` container with a flat `childOrder`. Lift four things, checking its
windease version against brainhouse's first:

- Register once and never unregister. Filtering is `hideNode`/`showNode`, so `childOrder` is never rewritten
  and an iframe or video survives a filter change. This is most of the answer to layout thrash.
- The responsive column policy: forced columns below breakpoints, `maxCols` above. **Trap:** the store deletes
  only config keys handed to it as `undefined`, so an omitted `cols` lingers. Always pass every key.
- `useSyncExternalStore` with a by-value signature string, to make the item list settle.
- `settleMs` gated on a motion mode, the lever for "the effects aren't worth what we pay."

Mockups of the options chosen between are in `.superpowers/brainstorm/` (`sections.html`, `regions.html`;
ignored by git, so only on the Mac).
