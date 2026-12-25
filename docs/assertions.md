# Brainhouse — behavioral assertions

A running list of declarative statements about how the app should behave.
These are intent records, not implementation notes: each entry is a rule the
UI/server is meant to uphold. New entries go at the bottom.

## UI

- Project badges pick their own text color. Their backgrounds come from a
  hue hash or a repo's `.hued` theme and run from near-black to pale
  yellow, so the badge stays white-on-color only while that clears 4.5:1;
  below it the ink inverts to black (`lib/contrast.ts`). Whichever of the
  two wins always clears 4.58:1, so no background can render an
  unreadable badge.
- The top widget lives in the main column, above the grid — not in a
  full-width strip under the topbar. The dock therefore spans the whole
  height beneath the topbar. A draggable seam sits between the widget and
  the grid; the widget opens at 300px and keeps whatever height the seam
  was last dragged to, scrolling inside `.processes-scroll` either way.
  Closing it hides its pane, which drops it out of the strip entirely —
  the grid takes the whole column and the seam goes with it.
- The topbar is chrome, not a pane: it is sized by its own content and its
  strip emits no seam, so there is nothing to drag it taller by.
- When opening or restoring a session window, always scroll to the bottom
  — *unless* sessionStorage has a recent (<60s) saved scroll position for
  that panel, in which case restore the saved position. That exception
  exists only for the "page refresh" case; restoring a panel from the
  dock explicitly clears its saved position first, so dock-restores
  always snap to the bottom regardless of how recently it was hidden.
- When a session window receives an update, always scroll it to the bottom
  — unless the user has actively clicked inside that panel within the last
  30 seconds *and* the browser window currently has focus, or its state has
  been frozen (a forthcoming concept). If the browser window loses focus or
  the tab is hidden, every panel snaps to the bottom immediately.
- When the user cancels a query mid-turn (ctrl-c), the in-flight assistant
  bubble is grayed out and its contents are struck through; tool capsules
  that were part of the canceled work are dimmed.
- The next user_text after a `[Request interrupted by user]` marker is
  classified by its timestamp delta from the marker:
  - `< 3s` → **queued interrupt**: the user typed while the agent was
    working and ctrl-c'd to flush it. Treated as a continuation of the
    prior prompt — grafted onto the prior user bubble with a sawtooth
    tear.
  - `>= 3s` → **full interrupt**: the user composed a fresh follow-up
    later. An `interrupt-divider` view item is emitted ("user
    interrupted" centered between two rules), and the follow-up renders
    as its own user bubble.
- The lightbox is a navigation stack, not a single view. Opening a
  lightbox while one is already up pushes (the prior view stays
  underneath); a ← button appears whenever there is a view to return
  to. Esc zooms out one level — it only closes the lightbox from the
  root view. ✕ and backdrop click always close fully. Popping restores
  the underlying view's theme and variant; any close drops the whole
  stack, so reopening starts fresh. A close guard (e.g. unsaved prefs)
  gates leaving its view by pop as well as by close.
- In the lightbox, a terminal command is broken onto a new line after
  each top-level `;` (quote-, escape-, and paren-aware; `;;` stays
  together) so chained one-liners read as a script. The same command in
  a panel body stays inline, with whitespace after each `;` normalized
  to a single space.
- On reload, panels whose `last_event_at` is more than 30 seconds old are
  routed straight to the dock instead of the main grid.
- On reload, if the grid lands empty but the dock holds at least one
  panel whose status is `live`, those live dock panels are auto-restored
  to the grid. Fires at most once per page load — later state changes
  that leave the grid empty don't retrigger the restore.
- "Minimized for idleness" and "user-dismissed" are distinct intents. A
  panel that landed in the dock because it went idle or was stale on
  reload pops back to the grid automatically when new activity arrives.
  A panel the user explicitly dismissed stays in the dock until the user
  restores it, regardless of activity.
- The thinking indicator inherits the panel's hued theme color (matching the
  dominant bubble — assistant in default view, user in iMessage view).
- While a panel is actively waiting on a model response, the titlebar's
  session timer is replaced by a waiting badge showing a spinner and the
  elapsed time since the request was submitted.
- "Waiting on the model" spans the entire agentic turn, not just the gap
  before the first model token. `user_text` and `tool_result` set the
  pending flag; only `assistant_text` clears it. A mid-turn `tool_use`
  leaves pending unchanged, so the titlebar sweep + waiting badge stay
  visible across tool loops until Claude produces a user-visible reply.
- Promoting a panel from dock to grid (or vice versa) commits the state
  mutation inside `document.startViewTransition()` so the browser
  crossfades / morphs between the pre- and post-layout instead of
  repainting in two stutter frames. Each panel carries a unique
  `view-transition-name` so its own box morphs, while non-named elements
  (dock chrome, etc.) crossfade as part of the root. Falls back to a
  plain state commit when the API is unavailable.
- Session panel headers and project widget headers share a single
  layout (`<TitleBar>`): a fixed-width leading column for the status
  light (with action buttons stacked below it on mini panels, separated
  by a rotated-T divider), and a two-row body — title on the left of
  the first row with worktree chip + waiting/idle on the right, cwd on
  the left of the second row with account + meta capsule trio on the
  right. There is no third column; consumers compose anything they need
  into the title/subtitle asides.
- `?freeze=1` on the URL freezes every CSS animation + transition
  globally (sets `data-freeze` on body). Useful for inspecting layout
  without motion fighting you. `?debug=1` toggles the debug tile but
  no longer affects animations.
- Session IDs listed in `prefs.blacklist.sessionIds` are filtered out
  of the panels map in `App.tsx` before any downstream consumer
  (notifications, project rollups, slot allocator, render trees)
  observes them — they never appear in the grid, dock, or project
  widgets. The server keeps ingesting events; removing the id from the
  list (via Prefs → Blacklist) brings the panel back. Shift-clicking
  the × on a mini panel header or a project widget × opens a confirm
  modal that adds the relevant session id(s) to the list (a project
  widget's × blacklists every session in its rollup).
- **Dismissing a project widget (its plain ×) is sticky**, unlike
  dismissing a session panel. Widget hide lives in `useHiddenWidgets`
  (`lib/hiddenWidgets.ts`), keyed by the `project:<repo_root>` pseudo-id:
  presence in the set = hidden, with no `last_event_at` comparison. This
  is deliberately *not* `usePanelDismissal`, whose `isHidden` resurrects
  on the next activity bump and whose prune drops any id absent from the
  live `panels` map — both fatal for a widget, whose `last_event_at`
  aggregates a whole (possibly-active) project and whose id is never a
  real panel key. Closing also unpins the widget (a dock-chip click pins
  it on promote; a pinned widget always claims a grid slot, so leaving it
  pinned would resurrect it). State persists through the shared
  `hidden_at` intentions column and re-seeds as hidden on reload; only an
  explicit `show` clears it.
- The `/clear` artifact trio that Claude Code emits at the top of a
  post-clear session — `<local-command-caveat>`, `<command-name>/clear`,
  `<local-command-stdout>` — is replaced by a single "prior session
  cleared" divider styled like the session-ended terminator. Caveat and
  stdout are dropped silently; only a command-name matching
  `/clear` produces the divider, so other slash commands still render.
  Only the first two arrive as `user_text`: the stdout echo is a
  `system` record with subtype `local_command`, so any "is this command
  scaffolding?" check has to cover both kinds or it will read the echo
  as real session activity.
- While work is in flight, a highlight travels through the pinned
  checklist's in-progress task text (`background-clip: text` on the
  label — through the glyphs, not a band behind them) and across the
  filled part of its progress bar. Applies on live panels and on docked
  (`render-mini`) tiles that haven't ended, never on an ended panel.
  Travel is a fixed pixel period (320px per 1.6s, linear), so every bar
  and label shimmers at the same speed regardless of length; a
  percentage-based travel would make a nearly-empty bar crawl and a
  nearly-full one race.
- The non-live panel terminator reads "session cleared" instead of
  "session ended" when `ended_provenance === 'hook_session_start_supersede'`
  (i.e. the panel was retired by a follow-up `/clear` or `/compact`).
- Between two consecutive view-items whose timestamps fall on different
  local-calendar days, the pipeline inserts a `day-divider` view-item
  styled like the session-ended terminator (e.g. "Tuesday, May 26").
  Dividers are emitted only between real items — never leading,
  trailing, or two adjacent — so a day with no activity produces no
  divider. Owned by the `insertDayDividers` stage-2 transform.
- **Cold-start surfacing gate.** `SessionStore.snapshot()` — the single
  chokepoint feeding both the `snapshot` query and the delta-subscription
  hello frame — only surfaces a panel when its owning process is live OR it
  was active within `discovery.uiWindowSeconds` (default 48h). Older non-live
  panels stay in the in-memory map (lifecycle intact, queryable) but never
  reach the client on load, so a cold start can't dump hundreds of stale
  UUID-titled panels. Sessions older than the window but within
  `discovery.backgroundMaxAgeSeconds` (default 90d) are summarized into
  `session_summary` by a throttled `BackgroundIndexer` (`indexer.ts`) — no
  panels, no deltas — so project widgets/history stay complete. `last_event_at`
  and the cutoff are both in **seconds**. Bootstrap's live-ingest window and
  this gate share `uiWindowSeconds` so they agree.
- **Cold-start replay settles by age — no `live` flash.** A bootstrap replay
  re-feeds the trailing JSONL window through `apply()`, but a *stale* event
  (one older than `idleSeconds`, with no live owning process) no longer
  promotes its panel to `live`. Instead `apply()`/`ensurePanel` settle it
  straight to the age-appropriate status via `settledState`: `done` if within
  the done→mini window, `mini` once past `idleSeconds + miniSeconds`, with
  `status_changed_at` back-dated to the threshold crossing so subsequent ticks
  stay correct. Genuine activity (event within `idleSeconds`, or
  `isSessionLive(owner)` true) still surfaces `live`. This kills the restart
  "god view" — replayed sessions land as docked `mini` (or a few capped-`done`
  tiles) rather than a wall of full-size `live` panels that slowly collapse. A
  still-active session re-promotes to `live` the moment it emits a fresh event.
- **Subagents settle on their own recency, never the parent's process.** A
  subagent is a finite Task with no `claude` process of its own, so it does
  *not* inherit the parent session's process liveness — `isOwnerProcessLive`
  returns true only for a `kind === 'parent'` panel. Concretely: a completed
  subagent demotes `live → done → mini` on its own idle gap even while the
  parent process is alive (`tick`), is created/replayed `live` only when its
  own last event is recent (`isLiveActivity`), and stops force-surfacing once
  its own last event ages past `uiWindowSeconds` (`isSurfaceable`). Without
  this, every completed subagent of a long-running session rode `live`
  forever — pulsing in the grid, never reaping, and surfacing regardless of
  age — most visibly after a restart replays a session's whole subagent
  history at once. (Force-surfacing still cascades from a *user-kept* parent so
  `reopenSession` can rebuild the tray.)
- **A record's default age comes from its file's mtime, never wall-clock-now.**
  Claude Code omits the inline `timestamp` on side-channel records (custom-title,
  last-prompt, ai-title, file-history-snapshot, permission-mode). When a panel is
  first seen via such a record, its age must not default to "now" — that pins
  every such session's age to server-start (so the whole pile reads "age = how
  long brainhouse has been up"). Instead the watcher stamps the backing file's
  mtime (≈ last write) as the event ts, which for an expired session is exactly
  its last activity. This defaulting lives in ONE place — `Watcher.stampFallbackTs`
  — and every file→events path (live tail, `.meta.json` sidecar, on-demand
  reopen, background indexer) runs through it, so the paths can't diverge (the
  tail path silently lacking the meta path's mtime fallback was the original
  bug). Only the per-path file *reading* differs; the ts default is shared.
- **`reopenSession` is durable + restores subagents.** The on-demand
  fast-load (`monitor.reopenSession` → trpc → `openSessionFromWidget`) parses a
  reaped session's transcript and feeds it through `ingest()`, so the panel
  reaches *already-connected* clients via `panel_upsert` deltas. It also
  enumerates the session's `subagents/` dir and ingests each subagent's
  `.jsonl` (and its `.meta.json` sidecar first, for titles) so reopen rebuilds
  the nested tray, not just the parent. To survive a reload it marks the owner
  **force-surfaced** — bypassing the `uiWindowSeconds` gate — and persists
  `user_kept = true` in intentions; the allowlist is re-seeded from those
  intentions on `hydrate()`. Transcript path resolution tries both
  `<root>/<encoded-cwd>/` and `<root>/projects/<encoded-cwd>/` because a
  configured root may sit at the account level (`~/.claude-pw`) or the
  transcripts level (`~/.claude-pw/projects`, the `defaultRoots()` shape).
  Resolution does **not** require a `session_summary` row: when `getSession`
  misses (the background indexer hasn't reached the session yet), reopen
  falls back to scanning each root's project dirs (and `projects/<…>`) for a
  bare `<id>.jsonl`, recovering the cwd from the transcript's own records on
  ingest. So "open regardless of status" works for an un-summarized session —
  if the file is on disk, clicking its row surfaces it. A session the server
  already holds is not re-parsed (its events would all dedupe, and no client
  would hear of it): it comes out of the bin and the dock, and
  `SessionStore.resurface` upserts it with its events and its subagents.
- **Back-fill is durable across restarts.** `BackgroundIndexer.runToCompletion`
  drains the deferred queue once per start, so a pass interrupted by a restart
  would otherwise re-walk from the top and drop the same tail every time —
  leaving a band of older sessions permanently unsummarized (and therefore
  invisible to widgets *and* un-reopenable). Bootstrap fixes this by **not
  re-deferring** files the store has already summarized: a parent is queued
  only when no `session_summary` row exists for it whose `rolled_up_at` is at
  least as fresh as the file's mtime (`TranscriptWatcher.alreadySummarized`).
  The queue shrinks to outstanding work, so each restart re-queues only what's
  still missing and progress is monotonic. No store (persistence off) → nothing
  is treated as summarized. A summary row with a **blank `cwd`** (written by an
  older indexer pass, and invisible in cwd-keyed project widgets) is treated as
  *not* summarized, so the back-fill re-runs it and `summarizeOffline` recovers
  the cwd from the transcript.
- **Force-surface allowlist.** `SessionStore.snapshot()` surfaces an
  out-of-window panel when its owner is in the force-surface set, kept in sync
  with the persisted `user_kept` intention: restoring a panel from the dock or
  reopening a session adds it (and the panel survives reload); dismissing it
  (`user_kept → false` via `intentions.upsert`) removes it. This fixes the
  latent bug where a user-kept session silently vanished on reload once it aged
  past the window.
- **`setRoots` restarts the `BackgroundIndexer`.** A runtime root hot-swap
  builds a fresh watcher with a fresh deferred-file queue, so `setRoots` stops
  the prior indexer and starts a new one (shared `startBackgroundIndexer()`
  helper) — newly out-of-window files get summarized immediately instead of
  waiting for the next process restart.
- Each panel carries a `repo_root` field: the closest ancestor of its
  `cwd` containing a `.git` directory, or, for a linked worktree, the main
  checkout its `.git` file points to. A sibling-dir worktree that no longer
  exists (`<repo>-wt/<name>`, `<repo>-worktrees/<name>`) resolves to `<repo>`
  when that is a repo.
  Resolved server-side via `findRepoRoot()` at panel creation and
  cached. Persisted in the panels table so a restart preserves it.
  Project widgets key on `repo_root` first so sessions run from
  arbitrary subdirectories of the same checkout cluster into one
  widget. `cwd`'s leaf segment is only used as a fallback for non-repo
  scratch directories.
- The process tracker's cwd-heuristic attribution tier only walks
  *descendants* of a session's `cwd` when that session has a `repo_root`.
  A session opened outside any repo (`$HOME`, `/tmp`, a scratch dir)
  claims a process only on an exact `cwd` match. Otherwise one session
  started in `$HOME` promotes every unrelated process under the home
  directory from `discovered` to `heuristic`, which drags host-wide
  listeners (Steam, Dropbox, Music) into the top widget's Network view
  even with Show-all off.
- A process no session can claim still names its project when its `cwd` is
  inside, or in a worktree of, a repo any Claude session has worked in. The
  known repos come from the persisted panels and session summaries at startup
  and from each `session_pid` record after that, never `$HOME` itself. The
  row stays `discovered`, so a portless process gains no row from it, and
  anything a session says about the row replaces it.
- A panel whose title was explicitly set via `/rename` (any non-
  suppressed `custom-title` meta record) carries `manually_renamed:
  true` on its DTO and renders a `❖` (U+2756) glyph immediately before
  the title in both the grid header and the lightbox title. Once flipped
  the flag never clears — subsequent auto-titles don't affect it, and
  the flag round-trips through the persisted panels row.
- Auto-titling keeps a session's name current. Claude Code's own
  `ai-title` names it once; brainhouse's titler rechecks the name after
  every 15 prompts or 45 minutes (with at least one new prompt), whichever
  comes first. A repeat of an `ai-title` already adopted never overwrites
  a later title. A manually renamed panel is never retitled.
- A title names the session's current work, not its opening question.
  The titler reads the most recent signals, newest first: typed prompts
  of three words or more, commit subjects, subagent task descriptions,
  the bolded verdict sentence that opens an assistant reply, and only
  the latest plain reply. Acks ("ok", "gogogo") and subagent transcripts
  never reach it.
- Timeline view is a third way to look at a slice of activity, parallel
  to Conversation and File. The `<Timeline>` component plots events
  (raw `Event`s) or view-items (coalesced) on a **vertical** time axis
  with lanes as columns, one color per kind. A horizontal mini-chart
  above it doubles as a range scrubber — it always shows the full data
  range with a draggable+resizable window overlay that drives the main
  chart's visible range. A direction toggle flips top↔bottom between
  oldest-first and newest-first. Marks render as HTML capsules (via
  `<foreignObject>`) so they share the visual language of inline
  `ToolCapsule`s — icon + label + status pill — with per-lane tinting.
  Mouse interactions on the main chart: hover → highlight, click →
  drill into a detail pane, vertical drag → brush a time range (lists
  the contained items), scroll-wheel → zoom about the cursor. The
  component is container-agnostic — sized via ResizeObserver — so it
  can drop into any sized host.
- Parent-panel title derivation ignores slash-command artifact user_texts
  (`<local-command-caveat>`, `<local-command-stdout>`, `<command-name>`,
  `<command-message>`, `<command-args>`). The panel keeps its short-id
  placeholder until the user's first real prompt arrives, which then
  becomes the title.
- Hook instrumentation overhead: each brainhouse hook that injects
  context (UserPromptSubmit `additionalContext`, SessionStart
  `additionalContext` / `initialUserMessage`) records its estimated
  token cost (~chars/4 proxy) via a `hook_overhead` side-channel record
  written by `hooks/lib/overhead.mjs`. The server accumulates these onto
  `panel.hook_overhead_tokens` and the context-size tooltip shows the
  absolute total plus its share of the current context window. Counter
  is in-memory; resets on server restart (re-accumulates as the watcher
  replays the side-channel JSONL).
- **A per-prompt hook speaks only when what it would say has changed.**
  Every injection stays in context and is re-read by each later call, so
  the background-process reminder and the wait-loop reaper's suspect list
  are said once per change (`hooks/lib/said.mjs`), and again after
  SessionStart (new, resumed, or compacted context). The process reminder
  never lists the session's own `claude` process or anything above it.
- Agent-emitted retitle: a `meta` record with `record_type:
  'session-title'` and `raw.title` routes through the auto-title path
  (`panel_upsert`, synthetic `auto-title` breadcrumb, `auto_titled`
  cue). No string-heuristic on later `user_text` events — mid-session
  prompts routinely reference unstated context ("oh and that should
  also take a param like the other two"), so a length/word heuristic
  reliably degrades titles instead of improving them. Real re-titling
  needs context (LLM, agent self-report); until that's wired, only the
  explicit `session-title` meta channel re-titles in-band.
- Auto-titling (gated on `display.autoTitle`): the server's titler
  fires when the panel has no custom title yet AND the user has typed
  ≥2 prompts, then on the recheck cadence above. The model receives
  the session's recent activity and replies with either `KEEP` or a
  new title (≤14 words). On
  accept, the server emits a `panel_upsert` (title), an `event_append`
  with a synthetic meta event (`record_type: 'auto-title'`), and a
  transient `auto_titled` delta that drives a title-flash animation +
  a 5-second panel-anchored toast. The synthetic meta event renders
  inline as a permanent breadcrumb so the rename is auditable on reload.
- **A subagent kickoff triggers an immediate title evaluation of the
  parent panel.** A `PreToolUse` hook on the Task/Agent tool emits a
  `subagent_start` sidecar record (`hooks/dispatcher.mjs`); the monitor
  routes it to `titler.scheduleEvaluation(sid, 'subagent_start')`, which
  bypasses the 30s debounce (like `stop`) and lowers the
  placeholder-title turn threshold from 2 to 1 — one prompt that fans
  out into subagents is a long run worth naming *during* the run, not
  after its Stop lands. All other titler gates hold: manually-renamed
  panels are never touched, already-titled panels only recheck on the
  every-20-turns cadence, and single-flight/cooldowns apply — so a
  burst of Task spawns costs at most one API call.
- Debug mode (`debug.enabled`, off by default) gates dev affordances in
  the UI:
  - Topbar: `+ mock session`, `+ counter subagent`, Scenarios picker,
    Transforms picker, Flows viewer. `clear all`, Stats, connection
    status, theme toggle, and Prefs remain visible regardless.
  - Panel toolbar: `+sub` / `+count` (on parents) + `!title` (preview
    auto-title animations).
  The pref lives under a dedicated Debug section in the prefs modal.
- An `AskUserQuestion` tool_use renders as a synthetic assistant bubble
  (bolded question + bulleted options); the matching tool_result is
  swallowed rather than emitted as an orphan tool capsule. When the
  result is available, the answer is emitted as a *separate user-side
  bubble* immediately after the assistant bubble, so the exchange looks
  like a real chat turn (assistant asks, user replies). Single-question
  answers render as the chosen label(s) verbatim; multi-question forms
  render `Question → label` per line. Multi-select answers come through
  joined as comma-separated labels. A rejected/cleared result
  (`is_error`) renders the user-side bubble as `_(no answer)_`. Answer
  labels are not emphasized — they render as plain text.
- A `/btw` queued prompt detection flags the *next assistant bubble* as
  btw (left accent + "↩ btw" chip on the reply, not the prompt). The
  user bubble carrying the queued prompt renders plainly. Detection
  honors both of Claude Code's delivery shapes:
  - **Inline (Claude Code ≥ 2.1.13x):** the queued prompt arrives as an
    `attachment` record with `attachment.type === 'queued_command'`. No
    follow-up `type:user` record exists; the attachment IS the user
    input, and a plain user bubble is synthesized from
    `attachment.prompt`. `pendingBtwAssistant` is set so the following
    assistant bubble gets the chip.
  - **Deferred (older flow):** the queued prompt eventually arrives as a
    normal `type:user` record. A preceding `queue-operation` enqueue
    stashes the content; the matching user_text emits a plain user
    bubble and sets `pendingBtwAssistant`.
  All `queue-operation` records (enqueue/dequeue/popAll/remove) are
  consumed without rendering — they're queue bookkeeping. Non-`queued_command`
  `attachment` shapes (hook_success, hook_additional_context, …) are
  absorbed by the default-event handler. A non-/btw user_text (fresh
  prompt) clears any pending flag so a new turn doesn't inherit the
  chip.
- A manual `/clear` arms inherited-title suppression on the new
  session. Claude Code re-emits the prior session's `custom-title` into
  the fresh transcript; the first such record (and any identical
  subsequent ones) is dropped. The suppression ends on the user's first
  real `user_text` post-clear (slash-command artifacts like
  `<command-name>` do not count), or earlier if a *different*
  `custom-title` arrives — that's treated as an explicit `/rename` and
  honored immediately. `/compact` does not arm suppression (the
  conversation continues, so its title legitimately carries forward).
- Panels are not dimmed merely for going idle. A panel only dims after we
  have an explicit "this session is over" signal — currently, the
  SubagentStop hook on a subagent panel. The dim level is user-controlled
  via the Display prefs slider (defaults to 50%, floor 20%) and applies
  live via the `--idle-opacity` CSS custom property on `.panel.ended`.
- `thinking` events render as an *agent thought bubble* — a dashed-edged
  balloon with a two-dot tail, attributed to the assistant. **Redacted
  thinking events** (`payload.text` empty or whitespace-only, common
  in modern Claude transcripts where the model returns an encrypted
  signature but no visible content) are dropped at the pipeline level
  by `defaultEventItem`. Without this filter, every redacted block
  would render as an empty thought bubble stranded above the assistant's
  real reply; with it, only thinking events that actually have content
  surface as their own bubble. Synthetic user_texts flagged
  `is_meta: true` that aren't absorbed onto a Skill capsule (i.e. the
  Claude-Code-injected residue we previously rendered as giant user
  bubbles) render as a *user thought bubble* in the user column. The
  `body.hide-thinking` pref hides agent thought bubbles alongside the
  legacy thinking row.
- **The 1Hz time tick is a leaf subscription, never a panel-level state.**
  Elapsed/relative-time displays (idle counter, thinking timer, checklist
  durations) read a single app-wide clock via `useClock()` (`lib/clock.ts`)
  — one shared `setInterval` for the whole app, not one per panel. The
  subscribing components are *leaves* (`PanelHeader`, `ThinkingIndicator`,
  `ChecklistPin`, and the Processes widget's `IdleCell`), so the per-second
  tick re-renders only those small subtrees, never `PanelCard`/`EventList`
  nor the (potentially large) process table. This is load-bearing for
  memory: when the tick lived in `PanelCard` as `useState`, every second
  re-rendered + repainted the whole panel ×N, churning renderer-native
  raster tiles into a PartitionAlloc high-water mark that never returned
  (a visible tab grew to ~9 GB; headless stayed ~95 MB). The same trap
  recurred in `ProcessesPanel`, whose panel-level `now` state repainted the
  entire process/session table every second — fixed by moving the read into
  the leaf `IdleCell` (`useClock()`); `ProcessesPanel` keeps only a
  per-render `Date.now()` *snapshot* for idle-column sorting, never a tick.
  Do not thread a `now` prop down through `PanelCard` or `ProcessRow` —
  subscribe at the leaf instead.

- **A session can reveal the iTerm2 pane it runs in — from both the grid
  tile and the top-widget row.** The `session-start-procs` hook captures the
  launching pane's `$ITERM_SESSION_ID` GUID (the part after the colon) into
  the `session_pid` record. That GUID reaches the UI along two independent
  paths so the affordance works whether or not the process widget is open:
  (1) the reconciler stamps it as `ProcessRow.iterm_session_id` on the
  session root and inherits it down the subtree with the same sticky-once
  propagation as `account_label` (top-widget sessions view); (2) the monitor
  stamps it onto the owning `Panel`/`PanelDto` via
  `SessionStore.setItermSessionId` (grid tile). The panel copy is **not
  persisted** — it re-stamps from the replayed `session_pid` hook on the next
  boot, like tokens re-accumulate — and only parent panels carry it
  (subagents share the parent's process and have no pane of their own). A
  panel/row carrying a GUID renders a `↗` reveal action; clicking it calls
  `processes.revealInIterm`, which shells out to `osascript` (iTerm2's
  AppleScript `id of session` equals that GUID) to select the tab and focus
  iTerm2. Best-effort and macOS-only: off macOS, with iTerm2 closed, or once
  the pane has exited the mutation returns `found: false` and the UI no-ops
  rather than stealing focus. Sessions not started under iTerm2 carry a null
  GUID and show no reveal action. Note the GUID only lands on sessions
  started *after* this hook was installed — it's captured at SessionStart.

## Threaded replies (side-channel assistant turns)

- A background-task `<task-notification>` `queued_command` record renders as
  a compact one-line **notification anchor** entry in the conversation — never
  as a raw user bubble.
- A message from another Claude Code session (a `<cross-session-message>`
  envelope, delivered either as a `queued_command` attachment or as a plain
  `user_text`) renders as a user-side bubble carrying **only the message
  body**, labeled with the sending session's name. The delivery preamble,
  the envelope markup and the trailing peer-message notice are stripped, and
  the bubble is never mistaken for a `/btw` the user typed.
- A peer bubble wears the **sending session's `.hued` color, darkened**
  (background mixed 70% toward black, `.hued` foreground for text). The
  sender's name is a link that opens its panel. The sender is found through
  the panel's `peer` identity, which the server stamps from Claude Code's
  session registry (`<config>/sessions/<pid>.json`) on the 10s theme poll;
  a sender never seen registered falls back to the project color matched by
  name stem (`emilia` from `emilia-93`), with no link. (2026-11-13)
- Idle-watch traffic between sessions renders as a one-line **peer notice**,
  never a user bubble: the watcher's `[Cross-session idle notice]` prompt reads
  "`<name>` went idle at HH:MM — `<harness summary>`", and the watched side's
  "asked to be told when this session is next idle" system record reads
  "`<name>` asked to hear when this session goes idle". Peer notices are not
  folded into op-strips. (2026-11-13)
- A linked worktree's `repo_root` is its **main checkout**, so a
  worktree-isolated subagent labels as the repo that spawned it. (2026-11-13)
- An assistant turn triggered by a side channel (a `/btw` interjection, a
  `<task-notification>` completion, or a peer session's message) shows a
  small, dimmed single-line quote of what it is replying to, directly above
  the bubble body. The single-side accent color encodes kind: `/btw` =
  neutral tint; task = a cool/info tint; peer session = a warm tint, and the
  quote is prefixed with the sending session's name.
- The old standalone `↩ btw` chip is **gone** — the quote line replaces it
  and is self-describing.
- Clicking the quote opens the panel/log lightbox and scrolls to + pulses the
  original entry. When the target event is outside the client's live event
  window it is fetched on demand via the `eventByUuid` query before scrolling.

## Lifecycle

- A `SessionStart` hook with `source ∈ {clear, compact}` retires the prior
  live panel in the same terminal pane when pane identity is available:
  the dispatcher stamps the SessionStart record with the iTerm2 GUID from
  `ITERM_SESSION_ID`, and the non-ended parent panel already holding that
  GUID (stamped via its own `session_pid` record) is the predecessor *by
  identity* — no recency window applies, and ties (multiple non-ended
  panels on one GUID) resolve to the most recent occupant. Only when no
  pane match exists (not iTerm, GUID never stamped) does the cwd+recency
  heuristic run: encode each candidate panel's `cwd` (`/` and `.` → `-`)
  and match against the basename of the new session's `transcript_path`
  dirname. The candidate must additionally be non-ended, kind=parent,
  not the new session itself, have last activity within the last 5
  minutes, and — because several concurrent sessions routinely share one
  cwd — must NOT be process-live per the tracker (the true predecessor's
  pid re-attributes to the new session id; a candidate still attributed
  live is a sibling in another terminal). The most recently active match
  is ended with provenance `hook_session_start_supersede`; its live
  subagents are demoted and marked ended with the same provenance.
  `source ∈ {startup, resume}` never supersedes.

- A session whose `claude` process exits without a `session_end` (a crash, a
  kill, a reboot) ends with provenance `process_dead`, and its unended
  subagents with it, once two consecutive `ps` samples lack the pid its
  `session_pid` record named. An empty sample counts as a failed `ps`, not
  as a death. A process that started after the record is a different one that
  got the same pid: it counts as absent, and neither it nor its children are
  attributed to the session. A live panel moves to `done`; a docked one stays
  docked. Resuming the session clears the end: a real event with a `ts`
  after the death was noticed un-ends the panel, while last lines that are
  merely read late do not.

- A supersede is the only *heuristic* end, so it self-heals too: a truly-cleared session never writes its transcript again,
  so a real event (not meta, not a slash-command artifact) with `ts`
  strictly newer than the panel's `last_event_at` arriving on a panel
  ended with `hook_session_start_supersede` clears `ended` and its
  provenance, letting normal status promotion resurrect the panel.
  Replayed history is never strictly newer than the hydrated
  `last_event_at`, so bootstrap re-reads cannot resurrect; authoritative
  ends (`hook_session_end`, `hook_subagent_stop`, `progress_complete`)
  are never undone by activity. After the dim, the panel (and any demoted subagents)
  are forced to `mini` 5 seconds later — bypassing the usual
  `done → mini` wait — *unless* the panel is pinned at fire time, in
  which case it stays dimmed in the grid. The auto-minimize step is
  gated by `prefs.workspace.autoMinimizeOnClear` (default on); flip it
  off to keep cleared sessions visible until the normal lifecycle
  ticks them down.

- The *new* session a manual `/clear` starts is born `mini` (in the dock,
  not the grid) under the same `autoMinimizeOnClear` gate — an empty
  post-clear panel shouldn't hold a full-size grid slot. The slash-command
  artifact trio and meta records do not lift it; the first real event
  (genuine prompt, assistant text, tool use) promotes it back to `live`.
  If the JSONL watcher creates the panel before the SessionStart hook
  lands, the hook demotes it retroactively — unless real activity already
  arrived, in which case the panel stays live. `/compact` starts are
  never born-mini (the compacted conversation is mid-work). Not persisted:
  a brainhouse restart mid-window lets the panel settle normally.

- A live `claude` process extends its parent panel's `live` status past
  `idleSeconds` only within `prefs.timings.liveProcessGraceSeconds`
  (default 30 min). Beyond the grace, an open-but-untouched window ages
  through the normal `done → mini` lifecycle dated from its last log
  activity — at cold-start settling and in the runtime tick alike — so
  days-idle open windows land in the dock, correctly aged, instead of
  holding grid slots. They still surface (process-alive force-surfacing
  is unchanged), and any new event promotes them straight back to `live`.

- A subagent panel (`kind === 'subagent'` with a `parent_panel_id`) has a
  `↗` pop-out affordance in its tool palette. Clicking it opens
  `?panel=<id>` in a new browser window named `brainhouse-panel-<id>`, so
  re-clicking the same panel focuses the existing window rather than
  spawning another. The popped-out window subscribes to the same delta
  stream and renders the panel via the focused-panel route.

- Path-shaped tokens in assistant/user bubbles, tool capsule labels, tool
  lightbox content, file-change rows, and the file-change lightbox title
  render as `filename-link` anchors that open in the user's configured
  editor. A path must contain `/` AND either include an extension on its
  last segment OR carry a `:line` suffix — bare-folder relative paths like
  `to/the` don't linkify. URL paths (`https://...`) are excluded. Inside
  fenced code blocks (`<pre>`) the text stays verbatim; inline `<code>`
  spans DO linkify (agents commonly write `` `src/foo.ts:42` ``). Relative
  paths resolve against the panel's `cwd`. `~/` is expanded against an
  explicit `home` if available, otherwise inferred from cwd
  (`/Users/<n>/...` or `/home/<n>/...`) — editor URL handlers don't expand
  `~` themselves. The editor URL template is a user pref
  (`editor.urlTemplate`) with `{path}`, `{line}`, `{col}` placeholders;
  an empty template disables the feature.

- A coalesced file-change row (multiple Read/Edit/MultiEdit/Write ops on
  the same path) shows an inline `+N −M` summary after the op-count
  breakdown (e.g. `1 read · 2 edits · +12 −4`). Counts come from
  `diffStats(reconstructFile(ops))` — per-hunk `diffLines` totals — so
  unchanged lines inside an edited region don't inflate the numbers.
  Read-only sequences omit the `+/−` (both zero).

- Within a single `MultiEdit` tool call, sub-edits that fall within
  `2 × CONTEXT_LINES` of each other collapse into one visual diff hunk
  in the lightbox. Sub-edits separated by a wider unchanged gap stay as
  separate hunks. Implemented by diffing the pre-MultiEdit snapshot
  against the post-MultiEdit snapshot (`splitDiffIntoHunks` in
  `fileSnapshot.ts`), so adjacency is measured in real line distance,
  not sub-edit ordering.

- The op-strip lightbox (compact one-liner between bubbles) supports two
  view modes via a header toggle: **conversation** (default — sub-items
  in original order) and **file** (file-changes regrouped by path, each
  rendered as stacked hunks; non-file ops collapse into a single "Also:
  N Bash · M Grep …" summary strip). Mode is session-local — resets when
  the lightbox closes. Single-file lightboxes (`FileChangeLightbox`)
  don't get the toggle since there's nothing to regroup.

- The panel-header token capsule headlines an **input-equivalent total**
  — each bucket weighted by its billing coefficient (input ×1,
  cache_create ×1.25, or ×2 for a write that lasts an hour, output ×5,
  cache_read ×0.1 or the model's deeper discount) — not a naive sum. A
  project widget's total weighs the same way. After a model switch, each
  model's tokens keep that model's discount and price.
  The chip stays in token units; a $ estimate (via the per-model
  pricing table in `server/src/tokenPricing.ts`) appears only in the
  hover tooltip alongside per-bucket counts and the raw sum. A model missing
  from that table gets no estimate, never its family's price, and neither
  does a session that used one. The chip
  background color shifts to amber (`mixed`) or red (`poor`) when the
  cache hit rate `cache_read / (cache_read + cache_create + input)`
  drops below 70% / 40% respectively, gated on ≥50k cacheable tokens
  so fresh sessions don't read as broken.

- A parent panel held in mini past `removeAfterSeconds` is NOT reaped while
  any of its subagents (docked or broken-out) is still non-ended. The gate
  guards against orphaning the placeholder breadcrumb in the tray and
  against silently removing docked children whose work outlives the
  parent's own activity. Once every subagent is gone, the parent reaps on
  the next tick. Server-side, this lives in `session.ts:tick`'s mini→remove
  branch via `hasLiveSubagents()`.

- A panel is **only reap-eligible once it has actually ended** (`panel.ended`
  is true — set by Stop / SubagentStop / SessionEnd hooks, by a
  follow-up `/clear` that supersedes the prior session, or by the session's
  process dying). A still-alive session that simply went quiet ages through `live → done → mini` on the
  clock but stays in the tray indefinitely so the user can always see
  recent sessions regardless of how long ago they last did anything. The
  full slot-allocation rules (which decide grid vs tray placement on top
  of this lifecycle) are in `client/src/lib/slotAllocator.ts`.

- A subagent can be **broken out** of its parent's nested tray into the
  top-level grid (or dock, via a drag onto the mini strip). When broken
  out, the parent's tray renders a thin status-mirrored placeholder row in
  place of the panel; clicking the placeholder re-docks. The detached
  panel itself carries a `↩ <parent title>` breadcrumb chip in its
  subtitle row — clicking re-docks too. The drop-target for re-dock by
  drag is the entire parent's grid slot (the slot lights up
  `.redock-target`-green while a valid re-dock drag hovers it). The
  placeholder lives until the subagent re-docks OR the subagent panel is
  permanently removed. Click the `⇲`/`⇱` toolchip on a subagent for the
  click-equivalent of drag-to-grid / drag-to-parent.

- Meta-kind events (`subagent-meta`, `custom-title`, `last-prompt`,
  `ai-title`, `permission-mode`, `agent-color`, `pr-link`,
  `file-history-snapshot`, `attachment`, …) do NOT bump a done/mini panel
  back to `live`. They're sidecar metadata, not activity. Terminal close
  flushes a batch of these long after the session went idle; treating
  them as activity would resurrect retired panels. Only
  `user_text` / `assistant_text` / `tool_use` / `tool_result` /
  `thinking` / `resource_usage` / `system` events revive a non-ended panel.

- Every `Event` returned by `parseLine` carries a `tags: Tag[]` array
  computed at parse time. Downstream code (transforms, session-store
  activity checks, view renderers) should classify events via tags —
  `hasTag(event, 'meta')`, `hasTag(event, 'artifact')`, etc. — rather
  than re-deriving from `kind` / payload shape. Centralizing the
  classifier keeps Claude Code JSONL schema changes isolated to
  `parser.ts`. The full taxonomy lives in
  `docs/transforms-schema.md#event-tags`.

## State

- User **preferences** persist globally in `localStorage` (theme, debug
  toggle, workspace prefs, etc.).
- **Panel-scoped layout state** — panel order, wide / pinned / broken-out
  flags, client-mini / hidden routing — persists in the server-side
  `intentions` table, keyed by panel id. A row outlives its panel, since a
  restart within the discovery window brings a reaped session back; it goes
  30 days after the session was last active. Pinned and kept panels and
  hidden project widgets keep theirs. Hooks: `usePanelDisposition` (panelOrder.ts) wraps the
  pinned / wide / broken-out sets; `usePanelDismissal` (hiddenPanels.ts)
  wraps the hidden / client-mini routing; `useIntentions` round-trips
  both to the server.
- **Awaiting-input notifications** fire on the false→true *transition*
  of `panel.awaiting_input`, not on steady state — a panel stuck
  awaiting for ten minutes never re-toasts, re-chimes, or re-flashes the
  title. Three channels are independently togglable in prefs
  (`notifications.tabTitleFlash`, `browserNotification`,
  `audibleChime`). Tab-title flash is the only one default-on (no
  permission cost); the others require explicit opt-in. Clicking a
  browser-toast focuses the brainhouse tab and scrolls the panel into
  view. The tab-title flash is a *steady-state* effect with two
  conditions (any awaiting panel AND `document.hidden`); it reverts the
  moment either clears.
- **Project widget session list** is sourced from the persistent
  `session_summary` table, not just the in-memory panels Map. The
  `ProjectWidgetCard` fires a `trpc.sessions.forProject` query on mount
  keyed on the widget's repo root, merges the result with the
  `recentSessions` rollup (live rows win on id collision so their live
  status keeps displaying), and renders the union sorted by last
  activity. Without this, old sessions that have aged out of the
  live→done→mini→removed lifecycle would silently disappear from the
  widget — the table that's a project's primary "what have we done
  here" surface.
- **A project widget outlives its sessions' panels.** Its session, token, and
  file counts cover every session ever summarized in the repo, from
  `trpc.projects.rollup`, asked for on mount, on window focus, and every five
  minutes. A session that still has a panel counts from the panel, so nothing
  counts twice. The files are a lower bound, since a summary lists only the
  files edited most, and the tokens leave out sessions summarized before
  their totals were recorded ("—" when that is all of them). Once its last
  session is reaped, a repo keeps its widget for 30 days after that
  session's last activity, or for good if pinned. Its account is that of the
  latest session. Blacklisted sessions count nowhere, and neither do reaped
  ones that ran outside any repo.
- **A restart never empties a session's summary.** The replayed hooks end
  turns and sessions before their transcripts are read again, when a panel
  holds no events, so a panel without events leaves an existing
  `session_summary` row alone.
- **The startup scan knows how much is left.** It lists every transcript it
  has to read before it reads the first, so `trpc.scanProgress` can say how
  many are done, of how many, for the recent ones and for the older ones
  summarized in the background.
- **Ephemeral UI state** — drag-hover ghosts, lightbox open/closed,
  scroll positions — lives in component state or `sessionStorage` and
  doesn't outlive the tab.
- **Per-panel client stores are released when the server forgets a
  panel.** Any module-scoped store keyed by panel id (the trace store,
  transform-toggle map, scroll-memory keys) must not grow unbounded over
  a long-lived tab. They're pruned against the *unfiltered* `allPanels`
  set in `AppMain` — so a blacklisted-but-live session keeps its state —
  with each store guarding entries that still have live subscribers.
  When adding a new per-panel store, wire it into that prune effect
  rather than relying on a TTL or a never-called `clear()`. Server-side,
  the `is_http` probe cache is the analogue: `retainOnly()` drops entries
  for ports no longer listening after each (non-null) lsof sweep.
- **Bash tool capsules show the *salient* command, not the raw line.**
  `salientBashCommand()` (`lib/tools.ts`) drops pure-setup segments
  (`cd`/`pushd`/`popd`), variable-declaration segments (`export FOO=bar`,
  `declare`/`local`/`readonly`/`typeset`), and leading inline
  env-assignments from a chained command, then re-joins the survivors
  with their operators
  (`cd repo && FOO=1 npm test` → `npm test`; `a && b` keeps both).
  Newlines are statement separators too (after `\`-continuations are
  folded into one logical line), so a multi-line launch script whose
  leading lines are assignments + `cd` resolves to its real command
  (`M=…\ncd "$M"\nPORT=1 bash run.sh` → `bash run.sh`). Splitting and
  env-prefix stripping are quote-aware (`T="a b" cmd` → `cmd`; a quoted
  `&&`/`;` never splits) and a pipeline (`|`) is never broken.
  Redirections anywhere in a segment are dropped as plumbing noise
  (`bash run.sh 2>&1` → `bash run.sh`; `npm test 2>&1 | tail -20` →
  `npm test | tail`), and so are flag words (`grep -rn "p" src` →
  `grep "p" src`; `ls -la` → `ls`) — a flag's *separate* value word
  survives (`git commit -m "x"` → `git commit "x"`), since dropping it
  would need per-CLI knowledge and the value is often the salient part.
  A quoted redirection- or flag-looking arg (`grep ">" f`, `echo "-n"`)
  is preserved. Wrappers
  like `sudo` stay visible — only the icon's `parseBashCommandHead` looks
  past them, and the icon now resolves off the salient command so a
  leading `cd` no longer masks the real CLI. `summarizeTool` is the
  single chokepoint, so every capsule host (transcript, expanded,
  broken-out) inherits this.
- **A session waiting past the grace window posts a macOS notification.**
  The server-side `AlertQueue` (`server/src/alertQueue.ts`) owns every
  decision: `notification` hook → grace timer (`notifications.graceSeconds`,
  default 30s; waits answered inside the window never alert), optional
  immediate `turn_complete` alerts on Stop (`macNativeTurnComplete`, off
  by default), one alert per wait-episode, 10-minute expiry, and
  read-time revalidation (an alert for a no-longer-awaiting panel is
  never delivered). Only *fresh* hook events (≤120s old) may trigger
  alerts — the hook watcher replays unread sidecar lines on restart, and
  old notification records for long-stuck awaiting panels must not
  enqueue as a post-boot banner flood. The menu bar helper is a dumb
  delivery arm: it polls `GET /api/alerts?after=<cursor>` on its existing
  5s cadence, seeds the cursor silently on its first poll (helper
  restarts never replay), and posts via `UNUserNotificationCenter`
  (which requires the helper's `.app` bundle identity, which `perch
  install` builds and signs — see `menubar.yaml`). The delivery arm is
  `menubar/Sources/Alerts.swift`, hand-written because perch's schema
  cannot say "fire once on a transition".
  `notifications.muteAll` gates every
  channel — server queue and client channels alike — and is flippable
  from both the prefs modal and the helper's menu toggle
  (`POST /api/notifications`), which share the prefs file and therefore
  never disagree.
- **A stopped icehouse archive shows on the menu bar item and sends one
  banner.** icehouse records each hourly run in a file off its store's drive
  and owns the rule for when that record means trouble; `ArchiveHealth`
  (`server/src/archiveHealth.ts`) reads its verdict once a minute and never
  opens the store. While it warns, `/api/summary` carries the reason in
  `archive_warning`, and `menubar.yaml` swaps the status item's icon for a
  snowflake and adds an "icehouse: …" menu line. A warning that has held ten
  minutes sends one banner per episode through `AlertQueue.notice`, the one
  alert with no panel; `notifications.muteAll` silences it like any other.
  The server words every banner (`body`), so the helper chooses none.
- **Notification clicks raise the iTerm window without stealing focus.**
  Click → `POST /api/reveal` → `revealItermSession(guid, {focus:false})`:
  the same window/tab/pane `select` walk as the focusing variant, then a
  System Events `AXRaise` instead of `activate` — the window tops the
  global z-order while keyboard focus stays put. `notifications.clickFocus`
  flips clicks to the focusing variant; the dashboard's reveal button
  always focuses. Requires an Accessibility grant for the server process;
  when missing, osascript errors, the call resolves `false`, and the pane
  is still selected inside iTerm.
- **Every titler call is cost-metered into its own bucket.** Each
  completed auto-titler request — API key path or `claude -p` CLI
  fallback — records one `titler_usage` row (tokens per bucket, source,
  CLI-reported cost) via `Titler.recordUsage` → `Store.recordTitlerUsage`.
  This is a separate bucket from `hook_overhead_tokens`: those tokens
  ride the user's own sessions, titler calls are brainhouse-initiated.
  The CLI path passes `--output-format json` so usage comes back parsed;
  non-JSON stdout still titles but goes unmetered. Rollup grouped by
  (model, source) is served by `trpc.titlerUsage` and rendered in the
  Stats view, with api-path cost estimated from tokens at Haiku list
  prices. cli-path cost (the CLI's `total_cost_usd`) rides subscription
  auth, so it is never presented as billed spend — the Stats view renders
  it muted/parenthesized as a list-price reference, matching the
  `roots[].metered` convention in prefs ("a list-price estimate would
  misrepresent what they actually pay").
- **Claude Code's built-in `ai-title` records are adopted, and preempt
  our own titler.** CC writes `{"type":"ai-title","aiTitle":...}` into
  the transcript after the first real turn and keeps it current;
  `session.ts:maybeProposeAutoTitle` adopts each one through the normal
  `applyAutoTitle` path (same dedupe/flash/toast). Manual renames always
  win, and while post-/clear title suppression is armed the record is
  dropped — CC replays the prior session's ai-title into the fresh
  transcript, same hazard as inherited `custom-title`. Once a panel's
  events carry an ai-title record, `titler.ts:shouldFire` never issues a
  brainhouse-initiated titler call for it; subagent transcripts have no
  ai-title records, so subagent panels remain the out-of-band titler's
  job.
- **The bootstrap snapshot ships a capped event window, never full
  backlogs.** `snapshot()` sends no events for mini panels (they render
  as title strips) and only the trailing `SNAPSHOT_EVENTS_CAP` events
  for live/done panels; scroll-back backfills older events from the
  JSONL via `panelHistory`. The client offers its oldest few uuids as
  the cursor, since an event the server added itself (an auto-title marker)
  isn't in the JSONL to page back from. Promoting a panel out of mini reseeds its
  events on the `panel_upsert` (capped at `RESEED_EVENTS_CAP`, matching
  the client's `LIVE_WINDOW`); when the server holds no events for it —
  hydrated after a restart, file outside the bootstrap window —
  `restorePanel` reloads the transcript from disk before promoting, and
  a reseed never carries `events: []` (that would wipe the client's
  copy; the field is omitted instead).
- **Replayed hook records never flip panel status.** The hook watcher
  re-reads every sidecar file on boot (its offsets are in-memory), so
  `stop` / `session_end` / `subagent_stop` only forceStatus a panel when
  the record is fresh (`ALERT_FRESHNESS_SECONDS`); stale replays would
  otherwise stamp `status_changed_at = now` and yank every settled mini
  panel back to `done` for a full `miniSeconds` after every restart.
  Durable facts on stale records still apply (`ended`, summaries) — only
  the lifecycle flip is gated. The tick settles stale panels from their
  real last activity.
- **Scroll-back never fetches while the view is at the bottom.** A live
  window shorter than the panel body is "near top" and "at bottom" at
  once (a fresh `/clear` on a long session); fetching there loops:
  prepend 500 events → stick-to-bottom snap → return-to-tail drops the
  buffer → shrink clamps `scrollTop` to 0 → scroll event → refetch, a
  ~10Hz panel strobe plus a `panelHistory` query per flash. The hook's
  `onScroll` requires `scrollTop <= TOP_TRIGGER_PX` *and* more than
  `BOTTOM_SLACK_PX` of content below the viewport before calling
  `loadOlder`.
- **Image bytes never ride the event stream.** Transcript records inline
  pasted images and tool screenshots as base64 (200KB apiece is typical);
  `parseLine` swaps each blob for an `ImageRef` and `ingest` writes the
  bytes to `~/.brainhouse/images/<sha256>.<ext>` before anything stores or
  broadcasts the event, so panels, deltas and the persisted event index
  carry a hash. The picture comes back over `GET /api/image/<sha256>.<ext>`,
  which is immutable and browser-cacheable because the name is the content.
  A ref that reaches a client without a `sha256` never got stashed and
  renders as a placeholder, not a broken image.
- **`[Image #N]` resolves to the image it stands for.** Claude Code leaves
  that token in the text of a message it pasted an image into, and writes
  the image as a sibling content block. `inlineImages` folds the block back
  onto its record's bubble as a thumbnail and drops the token; an image
  whose record produced no bubble gets one of its own rather than vanishing.
- **A subagent panel keeps its project label.** The subtitle slot used to
  be either/or — `agent_type` for subagents, the `projectLabel` cwd chip
  for everyone else — so a Task subagent rendered as `general-purpose`
  with nothing tying it to its repo, even though its `cwd` and
  `repo_root` were populated exactly like the parent's. Both now render
  (`BLITSKLIEG · general-purpose`), separated by `.panel-subtitle-sep`;
  a subagent with no `cwd` still shows the agent type alone.

- **`brainhouse init` owns exactly what it can re-create.** Install strips
  every entry it recognizes as its own — tagged with the `brainhouse`
  marker, or untagged but invoking a script from the repo's `hooks/` dir —
  then re-adds the canonical table, so a legacy install de-duplicates
  instead of stacking. The corollary is that a hook script with no registry
  row gets deleted and never comes back: a tagged but unregistered
  `handoff-resume.mjs` vanished on every run. Adding a script to
  `hooks/` means adding its row to `hookRegistry`.
- **The panel checklist needs the task-list tools turned on.** Claude Code
  gates `TaskCreate`/`TaskUpdate` off for an allowlist of model versions
  (opus 4.8, sonnet 5, fable 5, mythos 5); a gated session emits none, so
  `todoWriteToChecklist` has nothing to consume and the pinned checklist
  stays empty with no error anywhere. `brainhouse init` sets
  `CLAUDE_CODE_ENABLE_TODO_TOOLS=1` in `settings.json`, which is read at CLI
  launch — already-running sessions keep the gate they started with.


- **Service logging never goes through a worker thread under launchd.** A pino
  `transport` (pino-pretty) formats in a worker, and when that worker dies the
  main thread keeps serving while every log line silently stops — a failure
  invisible by construction, because the log is the thing that broke. It cost
  two days on 2026-08-19: the server ingested transcripts the whole time and
  nothing restarted it. `server/src/index.ts` attaches the transport only when
  `process.stdout.isTTY`, so launchd gets raw JSON written by the same thread
  that serves requests.
- **The supervisor restarts on unresponsive, not just on exit.**
  `scripts/watch-service.mjs` polls `/health` every 30s and replaces the child
  after three consecutive failures. Watching `exit` alone cannot catch a server
  that holds its process open while it has stopped doing its job, and a
  `restarting` guard keeps the probe from racing a rebuild-triggered restart.
- **launchd logs rotate by copy-truncate.** launchd opens `StandardOutPath`
  itself and holds that fd `O_APPEND` for the life of the job, so renaming the
  file would leave every later write landing in the orphaned inode. The
  supervisor copies to `stdout.log.1` and truncates in place past
  `BRAINHOUSE_MAX_LOG_BYTES` (128MB default). Rotation is enabled by
  `BRAINHOUSE_LOG_DIR`, which `install-service.sh` bakes into the plist —
  absent in a terminal run, where there are no launchd logs to rotate.
- **Memory accounting runs on the unfiltered process set.** The top widget's
  RSS rollup and reclaimable banner build their own parent-link map from every
  tracked row, not from the display-filtered one. A wrapper row (`npm exec`
  heading an MCP server) is hidden from the view by default but holds real
  memory — 1.0 GB across 21 rows when this was measured — so a total derived
  from the visible tree would silently undercount and would change when the
  user toggled the Wrappers checkbox.
- **A tree's RSS total is an upper bound.** Summing `rss_kb` across a subtree
  counts shared pages once per process. A collapsed session root displays its
  subtree total; expanding it shows each process's own footprint. The cell's
  tooltip says so rather than pretending to a precision `ps` cannot give.
- **The reclaimable banner excludes sessions it has no activity record for.**
  It counts a session tree only when that session has a panel whose
  `last_event_at` is older than the selected threshold. A root with no panel
  (started before brainhouse, or unwatched) is unknown, not idle.
- **brainhouse never kills a process on its own.** Every kill is a user click.
  Any row serving a listening port — directly or via a descendant — shows a
  warning glyph beside its ✕, and the batch kill button names how many of the
  checked rows are serving, so nothing is quietly excluded from a reclaim
  total on the user's behalf.
- A top-widget project chip takes its color from that project's `.hued`,
  read server-side and stamped on the process row, whether or not any panel
  for the project is loaded. Only a project with no `.hued` falls back to the
  name hash. `.hued` values ignore anything after the value (`#fa8072  # salmon`).
- **Transcript search reads the same roots the watcher does.** The search
  index covers `resolveRoots` and nothing else. Its database
  (`~/.brainhouse/search.db`) is derived data: a schema version change deletes
  and rebuilds it.
- **A transcript Claude Code deleted stays searchable while icehouse holds
  it.** Its rows are pruned only when the store is readable and has no copy,
  or when icehouse is not set up at all. A store that is set up and cannot be
  reached (the drive is unplugged) prunes nothing.
- **One transcript is one search result, wherever its file sits.** A session
  whose files moved to another project directory is indexed from the live
  path alone, even though the store still holds the old one.
- **The search index is capped, and only deleted sessions pay for it.** Past
  `storage.searchIndexMaxGb`, stored-only sessions leave search oldest first.
  A live transcript is never dropped, and nothing brainhouse does removes a
  file from the store.
- **brainhouse holds no file open on the icehouse store between calls,** so
  the drive can always be ejected.
- **A search hit is always visible in the reader.** The reader renders indexed
  events directly, never through the panel view pipeline, because the pipeline
  folds tool output into capsules and most matches are in tool output.
- **A panel's activity times come from the server, never from when a delta
  arrived.** `event_append` and `panel_status` carry `last_event_at` and
  `status_changed_at`, so a late or replayed delta can't make a panel look
  fresher than it is.
- **A panel revived during its fade-out stays.** Each removal carries a token,
  and the delayed delete only fires if the panel still holds that token; an
  upsert or snapshot in between clears it.
- **A replay can be cut at any event.** The slider above the replayed panel
  (and `←`/`→`, with Shift from prompt to prompt, and `Home`/`End`, unless a
  text field or a lightbox has the keys) picks how many events the panel gets,
  all of them at first. Its elapsed times read as of the last event shown,
  never the wall clock, and short of the end the session shows as still live.
  `?at=<n>` keeps the cut across a reload of a `?replay=` path. A dropped file
  has no address to come back to.
- **A panel opened in the lightbox scrolls back past the live window,** like
  the panel itself: nearing the top loads older events from the transcript
  and keeps the reader's place.
