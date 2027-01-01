# 0030 — DSH Go native write controls and a dedicated settings panel

- Date: 2026-12-25
- Device evidence updated: 2026-12-29
- Status: Accepted
- Deciders: Tower owner (accepted 2026-12-25; grilling answers 2026-12-25); proposed by mission M336
- Ref: #371, ADR 0023, ADR 0027

## Context

ADR 0023 shipped a deliberately read-only DSH Go adaptation in 2.15.0 and deferred any
write or settings surface to a separate owner decision. #371 tracks that follow-up.
The 3.0.0-rc.1 package already delivers two live native tool cards (`tower_mode` and
`tower_script`) and keeps the manifest surface to one composer action (`tower-open`), one
composer strip (`tower-strip`) and one read-only overview panel (`tower-overview`). No
native write handler, native settings form or settings write path exists today.

### Real-device evidence

The phone-side DSH Go Agent and the Tower owner recorded the first real-device pass in
the #371 device reports (the intake and design-direction comment is
<https://github.com/louifinn/dsh-tower/issues/371#issuecomment-8046326485>). The observed
device was DSH Go App **2.3.3**, build **12231739**, bridge **0.5.0**, engine DSH
**0.3.0-rc.2** on Node **24.22.3**, with `dsh-tower@3.0.0-rc.1` installed in the `web`
profile and App locale `zh-CN`. The desktop rc.3 release does not change these App facts
and was not phone-tested.

Live-verified read-only surfaces:

- the one-line status strip and the `Tower 状态` composer capsule render when the
  composer is idle and open the overview panel on tap; both are hidden while a turn is
  generating;
- the strip slot is shared and rotates among plugins (three probe strips plus Tower
  rotated; a fourth never entered the rotation, so the observed cap is likely four and
  is not a promise);
- the overview panel renders its headline, metrics and bounded mission rows, and the
  `chat.panel` inline placement was verified owner-assisted;
- native `tower_mode` and `tower_script` cards render their bounded read-only details,
  while other tools keep the generic native row.

The first read-only pass also established constraints that shaped the design:

- A panel `actions` button, an `options` selection and a `confirm` payload invoke the
  registered handler; `toast`, `insert` and the manifest-static `open` work. A panel
  action returning a `command` effect had **no effect** on App 2.3.3: Tower mode stayed
  on and no feedback appeared. The observed callback payload carried the panel/action
  id, locale and value, and no `userGesture` field was seen.
- `settings.items` is advertised in the negotiated capabilities but is **not an editable
  settings UI** on App 2.3.3. The Tower plugin's settings page shows that settings are not
  supported there; a disposable probe declaring `settings.items` showed no controls and
  the App never requested its settings-data feed. The generic plugin settings path is a
  dead end for now and the existing read-only `towerUi` service stays read-only.
- The published protocol gives a v2 root 26 additional components (24 input/structure
  components plus the empty state and gallery), says a form submit carries
  `{ values: { 'data.path': value } }`, caps `options` at 24 entries, and treats client
  validation as convenience only. Capability negotiation alone is not rendering proof,
  so the first pass left view-v2 controls for the follow-up probes below.
- The published protocol expects a handler shaped `(scope, event)`; the invoke request
  carries `scope.sessionId` (1–256 characters) and optional `locale`/`userGesture`.
  Effects are whitelisted and limited to a three-second window from the tap; deferred
  `pending` is allowed for limited effects for up to 60 seconds. The first pass had not
  yet confirmed that `scope.sessionId` actually arrived at the handler.
- `userQuestions` rendering and the unavailable/declined fail-closed path were not
  reachable in the read-only pass. The overview's two-second refresh under changing
  state, rotation, background and leave were also not measured, and `confirm`
  cancellation had not been tapped.

### Follow-up real-device probes for ADR 0030 (2026-12-25)

The phone-side agent ran the follow-up probes on the same App 2.3.3 / build 12231739 /
bridge 0.5.0 / engine DSH 0.3.0-rc.2 device (`dsh-tower@3.0.0-rc.1`, locale zh-CN), using
disposable local plugins only; all probe plugins and profile entries were removed and no
Tower, repository or real config state was modified. The results close the protocol
uncertainties they exercised and leave the gaps listed at the end:

- **G1 callback shape and session binding — PASS.** Owner taps delivered
  `(scope, event)`. `scope` had only `["sessionId"]`, present and equal to the session
  the panel was opened from. `event` keys were
  `["surface","id","locale","signal","action","value"]`; `locale` was `zh-CN` and
  `userGesture` was absent. Observed values: an `actions` button `{}`, a single `options`
  choice `{"value":"b"}` (the chosen value, not an index), confirm accepted
  `{"confirmed":true}`, and confirm cancelled `{"confirmed":false}`. Cancellation is
  reachable and distinguishable; authority must not depend on gesture metadata.
- **G2 view-v2 controls — PASS for bound controls nested inside a form.** A v2 root with
  `toggle`, `select` and `number` rendered editable on 2.3.3, and form submit delivered
  `{"values":{"data.enabled":false,"data.mode":"required","data.maxWorkers":9}}`: keys
  were the verbatim `bind` paths under `data.*`, `false` survived, and the number stayed
  a number. Inputs outside `<form>` contributed nothing (`{"values":{}}`), so the form's
  submit and its inputs must be one component subtree. The first probe used literal
  `value` and was stateless; the owner observed a reopened form showing the pre-save
  values, so a follow-up stateful pair compared literal and bound controls. Literal
  `value` behaved as a frozen initial value: after a save and after close/reopen the
  Host returned new data, yet the panel kept showing the initial values. With
  `value: {}` data bindings (`bind: "data.<field>"`) and the Host pushing stored state
  through the panel `data` feed after each save and on subscribe, the panel updated
  immediately and still showed the new values after close/reopen. The first P2 verdict
  is therefore transport-only; persistence and re-render are proven only with data
  binding. The report did not separately exercise a failed handler or show a rendered
  base-revision form value; those remain explicit test and, if needed, follow-up items.
- **G3 entry points, live data feed, refresh, background and rotation — PASS for entry
  and bound data rendering.** One plugin declaring two `composer.actions` with static
  `open: "panel:<id>"` effects rendered two capsules, each opened its own panel, and both
  panels requested their data. A handler on an overview-panel `actions` button returning
  `{"open":"panel:entry-b"}` fired and the App then requested `entry-b` data. A second
  probe panel driven by a data callback emitting `{counter, at}` every 1000 ms showed
  lazy subscription: `data` was not called before the panel opened, and opening started
  exactly one `panel-data` subscription. Its data-bound `text`/`keyValue` fields ticked
  about once per second while open. The feed kept advancing while the App was
  backgrounded for roughly five seconds and through a screen rotation, with no
  unsubscribe/re-subscribe storm. In the previous round-trip probe, a save handler
  returning `{"refresh":true}` caused the App to request the panel `view` again about
  10 ms later. The remaining unmeasured point is narrower than the earlier pass: whether
  an already-open panel's visible `actions`/tappables themselves rebuild to stay
  state-appropriate when data changes. This 2026-12-25 pass rendered refreshed values
  only through data-bound text fields; the 2026-12-29 report below closes that question.
  A data subscription starts only when a panel is visible, so the overview's two-second
  refresh bound is a per-open render-time concern, not a background timer while the
  panel is closed.
- **G4 Host settings — read path, atomic multi-field write and stale-revision CAS
  rejection PASS.** In the DSH Go engine `ctx.get('settings')` exists and exposes
  `describe()` and `mutate()`. `describe()` listed about 40 namespaces, including
  `tower-host` at revision 0 with the normal schema/revision/applies/base/user shape.
  `mutate()` must run in a request/panel-handler context (calling it from the plugin's
  own `apply()` threw `HMR transactions cannot be nested`), and only fields declared
  `volatile()` are writable through it. The first probe declared one volatile boolean and
  issued a single `set`: `probeFlag=true` produced revision 1 and the value persisted in
  the profile's `cordis.patch.yml` `config:` block. A follow-up probe declared two
  volatile fields (`probeFlag`, `probeMode`). One `mutate` carrying two `set` operations
  at revision 0 committed both fields together at revision 1. A write that presented an
  outdated revision was rejected with `SettingsConflictError`,
  `code: "SETTINGS_CONFLICT"`, and inspectable `expected`/`actual` values rather than a
  message to parse. A third call with two `set` operations at revision 1 restored both
  values at revision 2. Revisions were monotonic per namespace and the written values
  persisted, so one multi-field form submission can be one atomic Host transaction and a
  stale revision has a typed rejection shape.
- **G5 Host approval dialog — not demonstrated in this pass.** A disposable probe could
  not reach a Host
  `userQuestions` prompt: the paths that raise one need a session cwd change or real
  Tower repository/mission state, which this pass must not touch. App-level permission
  chips and tool cards are not a Host approval question. No evidence yet shows the
  dialog rendering or fail-closed handling of unavailable/declined/cancelled/unanswered
  channels, so every approval-gated action remained disabled after this pass. The
  2026-12-29 follow-up below records a partial PASS; the unavailable/no-provider path
  is still unmeasured and approval-gated actions remain disabled.

### Follow-up real-device report: G3 action list, overview feed, G5 dialog (2026-12-29)

The phone-side agent recorded the next probe in
<https://github.com/louifinn/dsh-tower/issues/371#issuecomment-8182194643>. The same
DSH Go App **2.3.3** / build **12231739** / bridge **0.5.0** / engine DSH **0.3.0-rc.2**
(Node 24.22.3), `dsh-tower@3.0.0-rc.1`, locale zh-CN was used. The probes were
disposable local plugins plus in-memory pass-through tracing; they were removed
afterwards and changed no Tower source, repository state or config. These remain facts
about that device and package, not a phone validation of later releases.

- **G3 visible action-list rebuild — PASS.** A probe panel bound one `actions` block's
  `items` to a whole `data.actions` array emitted every three seconds, alternating
  between state `off` with the enter action and state `on` with the exit action. The
  owner confirmed the state text and button label followed the feed. Taps routed to the
  current bound action id (`enter` after an `off` emission, `exit` after an `on`
  emission) across repeated cycles. The action list and text updated through data
  bindings; over the run there were 72 data emits but only 12 `panel-view` requests, and
  no view re-request was driven by data. The locally accepted and App-verified form is a
  whole-list `actions.items` binding to `data.actions`; per-item bindings on `label` /
  `action` were rejected by the local checker and were not tested on the App. An open
  panel can therefore stay state-appropriate without a view rebuild, closing the former
  G3 visibility point.
- **Tower overview production feed — PASS for its live refresh, transition and
  lifecycle checks.** In-memory pass-through tracing of the live `towerUi.snapshot`
  service showed the Host called `snapshot({sessionId, limit:20})` every two seconds
  while the App subscribed, matching `DSH_GO_REFRESH_INTERVAL_MS = 2000`. With both the
  strip and overview subscribed, two calls appeared per two-second interval; no gap
  exceeded 3.5 seconds in the recorded 10:07:31–10:12:30Z window, including background
  and rotation steps. The open panel updated by itself from Tower off to on at the next
  approximately two-second read, showing revision 509, two missions, two done, zero
  open/in-progress/executing and ids M2/M1 without reopening. About five seconds in the
  background, rotation, close and reopen remained normal, and Tower was restored off.
  Not measured in that pass: switching to another session while the panel is open,
  disabling the Tower plugin while the panel is open, or the unavailable overview state.
- **G5 Host approval dialog — PARTIAL PASS.** A disposable model-facing tool invoked the
  same `ctx.get('userQuestions').ask({ agent: exec.agent, signal: exec.signal, questions
  })` channel used by Tower approval gates. The App rendered the header, question,
  `detail` and two options; choosing allow returned `selected:["允许"]` and choosing
  reject returned `selected:["拒绝"]`, so caller-visible answers were distinguishable
  labels rather than indices. When the owner declined a follow-up question, the engine
  returned `UserQuestionError` with `code:"ASK_CANCELLED"` and the tool result had
  `isError:true`; a declined question cannot be read as approval. No separate approval
  presentation was needed for the Tower-style question. The
  service-unavailable/no-provider path was not triggered: this device always exposed
  `userQuestions`, so that composition-level failure remains covered by code and tests
  rather than by an on-device observation. The render, accept, reject and cancel paths
  are verified; unavailable/no-provider and other non-decision channels not exercised by
  this report remain unmeasured, so approval-gated controls stay disabled.
- **Other limits recorded by the report.** Still unmeasured on device are EN-locale
  manifest rendering (only zh-CN was examined), `session.tab` as a distinct placement,
  and the candidate-only omitted slots (`composer.tools`, `session.actions`,
  `message.actions`, `turn.note`, denied rows). None blocks the first slice. The
  missing `userQuestions` unavailable-path evidence is the remaining G5 limit for later
  approval-gated controls, none of which is in the first slice.

### Owner decisions (grilling answers and acceptance, 2026-12-25)

The Tower owner accepted this ADR on 2026-12-25 after the grilling answers below.
Acceptance settles the design authority and staging in this record; it does not implement
or enable any native write. The first slice's required real-device mechanisms now have
evidence: G1 scope binding, G2 bound view-v2 controls, G3 state-appropriate live action
lists and the overview production feed, and G4 Host settings read and atomic CAS write.
Failed-handler diagnostics and explicit carriage of the rendered base-revision form field
were not separately observed and remain implementation test obligations. G5 verified
rendering and accept/reject/cancel, but unavailable/no-provider and other channels not
exercised remain unmeasured on device, so approval-gated later controls stay disabled.
The first slice is therefore ready for implementation under these decisions; none of it
exists or is enabled yet. These decisions are settled:

1. Plan the complete write-control surface in this ADR and implement in slices. The first
   slice is only **mode enter/leave** plus a **dedicated native settings panel**. No write
   surface ships from this record. Ownership takeover, review decisions, spawn, merge,
   interrupt/stop, teardown, rebase/landing, scheduler controls, batch/lease/import and
   other actions stay in Web and tools until separately enabled through the same gateway
   after their interaction and approval paths are verified.
2. Direct human taps use the human `/tower` path, bound to the trustworthy protocol
   `scope.sessionId` for the current session. The UI or event value can never choose
   another session or repository. Mode enter/leave reuses the existing user-actor session
   mode entry/exit semantics and is not gated by the model-only `allowAgentControl`. All
   existing workspace, ownership and gate checks stay. Without a trustworthy
   `scope.sessionId`, no native write is enabled.
3. The dedicated settings panel writes through the Host settings service with the same
   `resolveTowerConfig` validation authority; it never writes `config.json` or repository
   files directly. Its first-slice fields are exactly `review.mode`, `ui.enabled`,
   `spawn.defaults.worker`, `spawn.defaults.reviewer`, `spawn.defaults.survey`,
   `spawn.maxLiveWorkers` and `spawn.nodeModules`. No arbitrary config editor.
   `ui.enabled` is labelled as the **Web UI** switch; DSH Go native surfaces are not
   governed by it. Profile-versus-repository-override truth is shown where relevant and
   each field states its real timing.
4. View-v2 controls are gated on a phone probe. Only if the probe confirms they render
   and submit may they be used for settings; otherwise the settings surface is
   read-only/unavailable. Host revalidates every value. `settings.items` is not used.
5. Host-approval-gated actions stay unavailable natively until verified. Review
   decisions, artifact acceptance, plan human handling (pass/revise/reject), autoGitInit
   authorization, rule editing and similar human gates remain out of the first native
   slice and only go through existing Host `userQuestions` approval after the phone proves
   rendering and unavailable/declined fail-closed behaviour. Never auto-approve.
6. Other slots remain candidates, not commitments. `composer.tools`, `session.actions`,
   `message.actions`, `turn.note`, the chat-page overlay, assets and denied-tool rows stay
   disabled for this slice; `toast` is only action feedback and the strip stays one short
   line. Revisit with later device evidence.

### Authority and configuration state in the repository

- `host/dsh-go-native.js` is the optional bridge registration. It enters through
  `ctx.inject(['dshGo'], ...)` inside `installDshGoNative(ctx)`, registers the overview
  panel and strip through `registerDshGoBridge(inner, options)`, tracks feed timers and
  in-flight reads, and withdraws everything through idempotent disposers tied to the
  plugin scope. Web hosts and hosts without the bridge register nothing. There is no
  `on` handler today. Every native read goes through the read-only `towerUi` service
  (`host/tower-ui-service.js`, `domain/tower-ui-projection.js`), whose `snapshot` resolves
  the live Agent from `scope.sessionId` through `ctx.get('agents').get(sessionId)`,
  returns `mode-off` when Tower mode is off for that session, and `session-unavailable`
  when the session cannot be resolved. `domain/dsh-go-native.js` classifies only the
  explicit `mode-off` answer as `off`; everything else non-active is `unavailable`.
- Human `/tower on|off` lives in `host/mode-command.js`. It uses the session-mode path in
  `host/mode-state.js`: `enterMode(ctx, key, agent, 'user', message, { workspace })` and
  `exitMode(key, 'user', message)`. On a real transition into mode it first runs
  `assertRuntimePreconditions(ctx, config)` and resolves the entry workspace, and records
  Ralph release through `recordRalphRelease`. Entry handling covers mode identity,
   Ralph/plan/team/goal reconciliation and its `pausedGoal`, `ralphReleased`, `releasedTeam`
   and `planModeCleared` outcomes, then persists the existing mode store; exit persists an
   off tombstone, rolls back on a failed save so a failed off is still on, and releases the
   workspace lock only after a persisted off. The store records
   `lastChange: { by, action, reason, at }` and marks human entries
  with `by: 'user'`.
- Model `tower_mode` is a separate, authorized tool path (`index.js` around the direct
  registration and `host/session-tools.js`). Its writes require
  `mode.allowAgentControl === true`, a non-empty model reason, and for entry the optional
  `requireHumanAckOnFirstEntry` acknowledgement. Its takeover uses Host `userQuestions`
  approval and records `human.answer`. Those are model-control restrictions, not the
  human path. `allowAgentControl` and the requiring checks do not block `/tower off` or
  other human transitions.
- `host/facade-rule.js` is the existing Host-settings persistence precedent. For a
  human-gated, tower-only rule edit it loads descriptors with `ctx.get('settings')`
  (`describe()`), finds the entry where `row.ns === 'tower-host' || row.id === 'tower-host'`,
  calls `settings.mutate('tower-host', [{ op: 'set', path: [...], value }], descriptor.revision)`,
  and never edits config files directly. Its approval path uses Host `userQuestions` and
  fails closed with `approval-unavailable`/`approval-declined`; the settings write is
  authoritative and the activity record is best-effort.
- `domain/config/schema.js` and `host/config.js` define the layers: code defaults <
  profile config < repository config at `<git-common-dir>/dsh-tower/config.json`.
  `review.mode` (`off`/`optional`/`required`, default `optional` in the resolver) and the
  profile-only `ui.enabled` boolean (default `true`, under the volatile `ui` section) are
  already volatile Host-settings fields. `spawn.rule.text` is the other volatile leaf.
  The chosen spawn fields `spawn.defaults.{worker,reviewer,survey}`,
  `spawn.maxLiveWorkers` (natural 1..64, default 4) and `spawn.nodeModules`
  (`none`/`link`, default `none`) are ordinary, non-volatile fields today. `ui.enabled`
  governs Web Client rendered surfaces only; `host/dsh-go-native.js` does not read it.
  `resolveRepoConfig` lets a repository override `review.mode`, select
  `spawn.defaults.{worker,reviewer,survey}` (a profile-defined alias or `inherit`) and set
  ordinary spawn tuning; it refuses a repository `ui` section and never lets a repository
  define `spawn.models` or other profile-only routing. A profile edit therefore may not
  change the effective value in a repository that overrides it.
- `domain/facade/acl.js` and `docs/reference/tools.md` define the complete model-facing
  surface behind `tower_script` (and direct `tower_mode`/optional `tower_reload`). The
  facade has role-gated tower/worker/reviewer/survey roles and existing human gates; there
  is no human facade role, and this record does not invent one or bypass any gate. Human
  `/tower` is a separate direct path, as is the existing Host settings service.

## Decision

**Plan the complete native write-control surface now, ship nothing from this record, and
implement in slices behind one optional allowlisted Host gateway.** The first slice is
only desired-state **mode enter/leave** on the existing overview panel and a dedicated
**`tower-settings`** panel that edits seven Host-settings fields. Every other control in
the inventory below stays in Web and tools until its own interaction, approval and
recovery gates are verified through the same gateway. This ADR is design-only; no
runtime code, manifest entry, view, settings handler or test for future code is added by
this mission.

### Gateway and security boundary

1. **One optional, allowlisted native Host gateway.** Native action handlers are
   registered only from the existing optional `ctx.dshGo` bridge injection in
   `host/dsh-go-native.js`, in the same registration that owns the panel/strip feeds, and
   are withdrawn by the same idempotent disposers when the plugin scope or registration
   is disposed or reloaded. Web hosts and hosts without the bridge continue to register
   nothing. There is no top-level `dshGo` injection and no change to Web behavior. The
   existing `towerUi` service remains read-only; native writes never route through it.
2. **Explicit action allowlist, no generic command or script channel.** The gateway keeps
   one static dispatch table keyed by action id. For this first slice it contains only
   `tower-mode-enter` and `tower-mode-exit` on the overview surface and the settings save
   action (`tower-settings-save`) on the settings surface. The optional settings entry
   fallback, if used, is the navigation-only action `tower-settings-open`, which requests
   a static panel open and mutates nothing. Any other action id is refused without
   reading or writing Tower state and without touching Host settings. There are no raw
   command strings, no shell, no evaluation of `tower_script` code or any user-supplied
   code from a UI callback, and no generic JSON config editor. Protocol-envelope fields
   outside the action payload (for example a display locale or `userGesture`) never
   authorize or supply targets: the scope binding still comes only from decision 3, locale
   only selects copy, and gesture metadata is not authority. The action-specific
   `event.value` (or confirmed form values) is a strict allowlist: unknown properties,
   unexpected parameters, wrong types and prototype paths are refused before any read or
   write; there is no permissive pass-through to authority.
3. **Session binding comes only from the protocol scope.** The published protocol expects
   a handler `(scope, event)`. A handler reads the binding session only from the first
   argument's `scope.sessionId`, which must be a non-empty string within the protocol's
   1–256 character bound. It resolves that session to a live Agent on the Host through
   the same registry lookup the read-only projection uses
   (`ctx.get('agents').get(sessionId)`), deriving the Agent key (`agentKey(agent)` =
   `agent.id ?? agent.session`) and the session cwd from the Host's live Agent, never from
   the callback payload. Any session id, agent key, cwd, repository path or mode value
   found in `event` or `event.value` is ignored or refused. A missing, malformed, stale or
   unresolvable scope, or a session that is not live, disables every native write for
   that callback: no state, mode, settings or activity change occurs. Phone gate G1
   confirmed the two-argument call, the presence and equality of `scope.sessionId` and
   the handler's locale; the implementation must still enforce every binding rule above
   on each callback, and any failure disables the native write.
4. **Direct human taps use the human authority path with actor `user`.** Mode handlers
   call the existing human session-mode entry/exit semantics with the bound Host Agent
   and actor `user`; they never call the model `tower_mode` tool path, the model
   `runTowerControl` body, or any facade method on behalf of a fabricated human role.
   `mode.allowAgentControl` is a model-control restriction and does not gate a human tap
   any more than it gates `/tower off`. All existing workspace locks, mode identity,
   runtime preconditions, ownership/workspace checks and gates remain in force. The
   security boundary is UI authorization plus these existing authorities, not obfuscation
   of action ids.
5. **Effects are declared feedback only.** A handler may return only the protocol's
   declared effects: `toast` and `refresh`, both verified on App 2.3.3. A save handler
   returning `refresh:true` made the App re-request the panel view about 10 ms later.
   `refresh` is still a hint and never state truth. `toast` is action
   feedback, never state truth. No Tower write ever returns `command`; the device proved
   `command` has no effect from a panel. `insert` works on the device but is not used by
   any Tower write. `open` is used only from the manifest as the already-verified static
   composer-action navigation; a handler-returned `open` was also verified and is allowed
   for `tower-settings-open` navigation only. Deferred
   `pending` is not used, and no effect is required for correctness.
6. **Strict validation, localized bounded feedback, no leakage.** Every handler validates
   the action id and its exact payload (types, ranges, enums and allowlisted field paths)
   before any authority call. Expected validation and business refusals return short,
   friendly localized toast text; unexpected exceptions return a generic localized
   message. Raw stacks, absolute paths, tokens, configuration dumps, provider/model routes
   and internal error details never reach the panel or toast. Locale comes from a verified
   invoke/subscription source: the subscribe caps carries the locale today, and the
   invoke `locale` field is confirmed by the follow-up probe; the locale only selects
   copy, never policy or values. A locale starting with `zh` selects Chinese, every other
   value deterministically falls back to English, reusing the existing locale
   normalization. Toast strings are short single-line copy bounded to the protocol's
   published toast code-point limit, pinned by tests rather than by a new config key.
7. **A response is a hint; the panel re-reads truth.** The handler's return value and
   toast never turn on, turn off or save anything in the UI model. After every action
   attempt, including refusals and no-ops, the bound panel data feed re-reads actual mode
   from `towerUi` or actual Host settings from `settings.describe()` and the existing
   resolver, and emits a fresh snapshot when it changed. There is no optimistic client
   state and no client cache authority; the client cannot claim a value was saved or that
   mode is on/off. Reopening or reconnecting a panel re-reads disk/Host truth.

### Mode controls (first slice)

8. **Only desired-state enter/exit on the existing overview panel.** Using the verified
   `actions` buttons, the overview view adds stable allowlisted action ids
   `tower-mode-enter` and `tower-mode-exit` (localized labels). It shows only the action
   appropriate to actual state derived from the authoritative snapshot: `off` shows enter,
   `on` shows exit, and `unavailable` (missing/unreadable service, unresolved session,
   malformed snapshot or any other unavailable reason) shows no mode action. No takeover,
   ownership or other mutating action is added here. The only possible non-mode action on
   this panel is the navigation-only `tower-settings-open` fallback allowed by decisions 2
   and 13: its handler returns only `open: 'panel:tower-settings'` and changes no Tower,
   mode or Host-settings state. The view must not present an action that is wrong for the
   current state. The App probe proved that data-bound field values can repaint live
    while a panel stays open. The 2026-12-29 follow-up then proved the live mechanism:
    build a whole `data.actions` array from the authoritative state and bind the
    `actions` block's `items` to it. The owner saw the button label follow state, and taps
    reached the current bound action id without a view rebuild. Use that verified
    whole-list binding. If a runtime or capability set cannot supply this
    state-appropriate action update, the mode buttons must not ship in a form that could
    display an action wrong for the actual state; fail closed to no mode action.
9. **Reuse the human session-mode path, not the model tool.** The implementation factors
   the human transition semantics out of the `/tower on|off` command handler into a
   shared Host entry point used by both the command and the native handler. For a native
   enter on a session whose actual mode is off, that path runs the same runtime
   preconditions, mode identity/workspace resolution and `enterMode` with actor `user`
   and no carried message, including the existing Ralph, plan, team and goal reconciliation
   and its `pausedGoal`, `ralphReleased`, `releasedTeam` and `planModeCleared` outcomes
   (plus `goalNote`/`teamNote` when present), and persisted mode-store records. For a
   native exit on an actual on
   session it runs the same `exitMode` with actor `user`, including off-tombstone
   persistence, rollback on failed save and lock release only after a persisted off. A
   native handler never routes through `model tower_mode`, never checks
   `allowAgentControl`, never requires the model's non-empty reason or the model-only
   human-ack rule, and never changes those model-path rules. Errors follow the existing
   outcomes: a pre-transition refusal leaves mode unchanged; an enter that only persisted
   in memory is reported as not durable; an exit that could not persist leaves the
   session on and says so.
10. **Idempotent desired-state, never a flip.** Before any transition the handler reads
    the actual authoritative mode for the bound Agent key from the existing live mode
    state. Enter while actual mode is on returns unchanged success and performs no
    transition, no store write and no side effect; exit while actual mode is off returns
    unchanged success and likewise writes nothing. The handler never toggles or negates
    the current state and never chooses a transition from UI state or the tapped button's
    prior view. A stale panel that still shows "enter" after mode was enabled elsewhere
    therefore cannot turn it off, and a duplicate tap after a completed transition is an
   unchanged success. Native action execution is serialized per bound session key in the
   gateway (so two quick taps or callbacks cannot interleave the check and transition),
   on top of the bridge's per-panel dispatch and the existing mode-store/workspace locks.
   That gateway mutex covers only native callbacks: the existing `/tower on|off` command
   path does not take it. A concurrent explicit human command is a separate intentional
   authority, so the native handler never relies on the mutex for truth: it re-reads the
   actual mode before acting, treats a state already at its desired target as unchanged,
   never flips to the opposite state, and rereads/reports actual mode after any concurrent
   outcome. Existing mode-store persistence, mode identity and workspace-lock checks
   remain authoritative over both paths.
11. **Existing persistence and audit only.** Mode state remains owned by the existing
    mode store and persisted by `persistModes`/`saveModesDetailed`; no new state field,
    config key, process event or error code is introduced for mode controls. The existing
    human records carry the audit: the mode entry's `lastChange.by` is `user` with the
    timestamp (and a null reason for a tap with no carried instruction), and Ralph release
    records use the existing activity path exactly as `/tower on` does. The existing mode
    store does not distinguish a native-panel human tap from a `/tower` command beyond
    that human actor, and this slice adds no second mode audit store or extra source
    field for mode; any need to distinguish the channel is a later explicit change.

### Dedicated settings panel (first slice)

12. **A real panel, not `settings.items`.** Add a new DSH Go panel with id
    `tower-settings` and localized title `Tower 设置` / `Tower settings`, registered
    through the optional bridge beside `tower-overview`. It is placed consistently with
    the existing panel in `session.tab` and `chat.panel`. The panel never declares or
    pushes through `settings.items`; on App 2.3.3 that advertised slot rendered no
    editable controls, requested no settings data and the plugin page said settings were
    not supported there. The existing `towerUi` service and the generic plugin settings
    page are not modified.
13. **Entry point is admitted by the multi-action probe.** The preferred entry is a second
    `composer.actions` entry (stable id, for example `tower-settings-open`) whose effect
    is the same proven manifest-static `open` to `panel:tower-settings` used by
    `tower-open`. Its bilingual label must stay within the protocol's composer action
    label bound (`Tower 设置` in Chinese; `Settings` in English, since `Tower settings`
    exceeds the 10-character action-label limit); the panel title `Tower settings` fits
    the 16-character panel-title bound. Whether one plugin may declare two composer
    actions that render two capsules and open two distinct panels was confirmed by phone
    gate G3. If two actions are unavailable at runtime, the fallback is a
    `tower-settings-open` action button on the overview panel whose handler returns only
    `open: 'panel:tower-settings'`; the handler-returned `open` effect was also verified
    on the phone. If neither entry works, the settings panel has no reachable entry and
    its writable controls do not ship. Manifest text is bilingual and mirrored in the
    English and Chinese bundle strings; the manifest stays within the 16 KiB manifest
    bound.
14. **Capability-driven view-v2 form with a read-only fallback.** The
   settings view is a pure capability-driven builder. It emits a v2 root using only the
   v2 `toggle`, `select`, `number`/`stepper` and `form` controls (plus ordinary read-only
   layout/text) when the App caps advertise the required components. The 2026-12-25
   follow-up probes confirmed that those controls render and edit inside a form and that
   a bound form submits typed values, including `false` and numbers. They also fixed an
   implementation rule for this App build: every editable input must sit inside the one
   `<form>`, use a data binding (`bind: 'data.<field>'`, `value: {}`) rather than a
   literal value, and the Host must push fresh stored settings through the panel `data`
   feed on subscribe and after each write. A literal `value` is only a frozen initial
   value and showed stale values after writes and reopen; client values are never
   authority. The base-revision form field is carried as another bound `data.*` value and
   validated by the Host; its carriage and failed-handler diagnostics were not separately
   reported by the probe and remain items for implementation tests or a follow-up probe.
   For any caps without the required components, or where a required mechanism cannot be
   shown available, the builder renders a localized v1 read-only unavailable view that
   presents no inputs, toggles, selects, Save button or other writable controls; when
   settings are readable it may show the values as plain read-only facts. No `minApp`
   bump is made without evidence; selection is capability-driven. `settings.items` is
   not a fallback.
15. **Read authority: Host settings plus the existing resolvers.** The panel data feed
    reads the Host settings service (`ctx.get('settings')` / `ctx.settings`) lazily per
    read, calls `describe()`, finds the `tower-host` descriptor with the same
    `ns === 'tower-host' || id === 'tower-host'` lookup as `host/facade-rule.js`, and takes
    the profile-layer values and `revision` from that descriptor. It derives resolved
    profile values/defaults through the existing `resolveTowerConfig`/`runtimeConfig`
    authority and repository-override truth through the existing repository config
    readers and `resolveRepoConfig` for the bound session's repository (the session comes
    from the same scope-bound Host Agent resolved under decision 3). If the settings
    service, descriptor or its values are missing, unreadable or malformed, the panel
    renders a clear localized unavailable state and no write is permitted. The panel
    writes only the profile layer through the Host settings service; it never writes
    repository config files, `config.json`, Tower state files or activity, never uses
    activity as a settings store and never falls back to filesystem edits when Host
    settings is unavailable. A confirmed save produces only that Host settings mutation
    and no Tower activity breadcrumb (decision 24). Repository config is read only through
    the existing read-only readers to display override truth; it is never edited by the
    panel.
    Phone gate G4 confirmed that the DSH Go engine exposes the Host settings service with
    `describe()`/`mutate()`, a `tower-host` namespace and a readable descriptor; the
    runtime must still render unavailable whenever that service or descriptor cannot be
    read.
16. **First-slice field allowlist and controls.** Exactly these seven fields are
    editable, each mapped to one exact Host settings path:

    | Config path (op path) | Control | Allowed values and default | Effect, timing and truthful labels |
    |---|---|---|---|
    | `review.mode` (`['review','mode']`) | select | `off`, `optional`, `required`; omitted resolves to `optional`; friendly localized labels | Existing volatile review policy read live. For ordinary branch landing with no applicable exemption, `optional` records reviews without gating and `required` gates non-acceptance missions on a clean review at the branch tip. An explicit mission exemption (`reviewPolicy: 'none'` with a non-empty reason when `gates.allowReviewExemption: true`) can bypass that requirement outside PR mode. Two existing shape/landing rules take precedence and must be stated in the row's panel copy instead of claiming `optional` never blocks or `required` always uses a reviewer: (a) a build mission with `landing: 'pr'` always enforces Tower's review gate, even when `review.mode` is `off`/`optional` or the mission requested no review, and no exemption applies (`domain/gate.js:402-405`); (b) an acceptance-shaped artifact mission is judged by the tip-bound human acceptance record even when `review.mode` is `required`, so it gets the acceptance/acceptance-stale blockers instead of reviewer blockers (`domain/gate.js:406-421`). A profile-level `off` also omits the review submission binding at plugin apply, so turning reviews on from `off` may require a reload/restart before review submission is available; the panel must say so rather than promise immediate availability. A repository may override `review.mode` (but cannot re-enable a profile-level `off`). |
    | `ui.enabled` (`['ui','enabled']`) | toggle/switch | boolean `true`/`false`; default `true`; strictly boolean, no coercion | The **Web UI** switch, profile-only (a repository `ui` section is refused). It governs Web Client rendered surfaces only (tool cards, composer dock, denied-tool rows, mode chip, overlay status strip, the native Web session-panel Tower section and its UI dictionary). It does not govern DSH Go native surfaces: the strip, overview, native cards and this settings panel remain available and the panel remains usable to turn the switch back on. Existing volatile `ui` behavior syncs it to a connected Web Client without remounting; a newly loaded/reconnected Web page reads current truth. Label copy must name the Web UI explicitly and state that DSH Go native surfaces are not affected. |
    | `spawn.defaults.worker` (`['spawn','defaults','worker']`) | select | a profile `spawn.models` alias or reserved `inherit`; omitted means inherit the parent session; localized "follow parent/current" wording for inherit | Default for the next applicable build/artifact worker spawn; already spawned workers and explicit per-spawn `spawnModel` choices are unaffected. A repository override or explicit spawn selection can win. Stored as the exact alias or `inherit`. |
    | `spawn.defaults.reviewer` (`['spawn','defaults','reviewer']`) | select | alias or `inherit`; omitted inherits the tower/current model; localized inherit label | Default for the next applicable reviewer spawn; existing agents unaffected; repository/per-spawn selection can win. |
    | `spawn.defaults.survey` (`['spawn','defaults','survey']`) | select | alias or `inherit`; omitted inherits the parent session; localized inherit label | Default for the next applicable survey spawn; existing agents unaffected; repository/per-spawn selection can win. |
    | `spawn.maxLiveWorkers` (`['spawn','maxLiveWorkers']`) | number/stepper | integer `1..64`; default `4`; strict integer, no strings, floats, NaN or coercion | Admission limit for future live worker entries per repository; applies at the next admission. Lowering it does not stop or interrupt workers already running; those continue and only new admissions respect the lower value. |
    | `spawn.nodeModules` (`['spawn','nodeModules']`) | select | `none`, `link`; default `none` | Future worktrees/spawns only. `none` gives a worktree no `node_modules`; `link` lets spawn create the recorded junction to the baseline checkout's installed `node_modules` (the target must already exist). Existing worktrees are unchanged. |

    No other config path is writable, and there is no free-form JSON, text or raw-file
    editor. `spawn.maxLiveWorkers` and `spawn.nodeModules`, like `review.mode`, are
    layered fields a repository may override; `ui.enabled` is profile-only.
17. **Spawn-default alias options are bounded, deterministic and never drop the current
    value.** Options for each `spawn.defaults.*` select are the profile's `spawn.models`
    aliases plus the reserved localized `inherit` choice, at most 24 entries including
    `inherit`. Labels are alias names only (and the localized inherit wording); provider
    and model details and any secrets are omitted. The deterministic order is `inherit`
    first, then the current stored alias (if any and not already placed), then the
    remaining profile aliases in their profile declaration order up to the cap. A valid
    generated alias is by construction one of those `spawn.models` keys, and the current
    stored alias is placed explicitly, so the current value is never dropped. If more
    aliases exist than fit, the panel says other aliases remain editable in profile
    config. If the stored current value is malformed or is not a valid alias for the
    loaded profile, that field renders read-only/unavailable rather than dropping or
    replacing the value. The server revalidates the chosen alias against the live profile
    `spawn.models` and Host routing policy regardless of the option list.
18. **Omitted versus explicit current values.** An omitted `spawn.defaults.<slot>` is
    displayed as `inherit` marked as the default. Choosing inherit when the slot is
    omitted or already stored as `inherit` is a no-op (no mutate, no "saved" claim).
    Choosing a different alias writes that exact alias; choosing inherit while an
    explicit alias is stored writes the allowed reserved value `"inherit"`. The stored
    value is never silently rewritten by mere display or refresh. This no-op rule is
    general and is evaluated against the resolved values the form displayed, not only
    against raw stored keys: an omitted `review.mode`, `ui.enabled`,
    `spawn.maxLiveWorkers` or `spawn.nodeModules` is displayed as its resolved default
    (`optional`, `true`, `4`, `none`) and an untouched form submits those values. Such a
    submission, or choosing the same value as the displayed resolved default while the
    key is omitted, is a no-op and must not materialise an explicit profile value. Only a
    submitted selection that differs from the displayed baseline is written, using the
    exact selection. Explicitly stored values that happen to equal defaults stay stored,
    and an untouched form still performs no mutate. All submitted values
    are typed exactly as allowed: booleans are real booleans, numbers are real JSON
    integers, selects are exact allowed strings; stringified booleans/numbers are refused
    as invalid, not coerced.
19. **Profile truth versus repository override truth.** For every layered field the
    panel shows the profile value it can edit and the effective truth for the bound
    session's repository. When a repository layer supplies an override for
    `review.mode` or a spawn field, the panel labels it explicitly (for example "This
    repository overrides the profile with `<value>`; the profile edit may not change the
    effective value here"), and a successful profile save must not claim that the effective
    value changed while the override still wins. The panel never edits or removes the
    repository layer. For `ui.enabled` it states that the key is profile-only and a
    repository cannot set it. If the repository layer cannot be read or is invalid, the
    override/effective truth is shown as unavailable rather than guessed; profile values
    may still be shown from the Host settings descriptor, and no effective-value claim is
    made. Repository truth uses only existing read-only config readers.
20. **Write transaction: fresh truth, base revision, validation, one CAS mutate.** A v2
    form submission is accepted only in the confirmed form-submit payload shape carrying
    `values` keyed by allowlisted `data.<field>` bindings. The form also carries the
    descriptor `revision` it was rendered from as a form value (for example
    `data.revision`), populated from the same data emission as the displayed field
    values; this base revision is a concurrency token, never an authorization. The
    handler then, inside the gateway's per-session serialization:
    1. validates the payload strictly: only the seven allowlisted field keys plus the
       base revision, no unknown keys, no prototype-polluting paths, and no arbitrary
       `{op,path,value}` supplied by the client;
    2. reads `settings.describe()` afresh and finds the `tower-host` descriptor. A
       missing/unreadable service or descriptor refuses with unavailable feedback and no
       mutate;
    3. compares the submitted base revision with the fresh `descriptor.revision`. If
       they differ, a stale panel or concurrent change is detected: no mutate occurs and
       the handler returns explicit localized conflict copy with refresh/retry, then
       re-reads and re-renders actual truth;
    4. recomputes the same display baseline from the fresh descriptor and profile config
       using the existing resolver (omitted `review.mode`, `ui.enabled`,
       `spawn.maxLiveWorkers` and `spawn.nodeModules` compare as their resolved defaults
       `optional`, `true`, `4`, `none`; omitted `spawn.defaults.<slot>` compares as
       `inherit`), then compares submitted allowlisted values with that baseline. The
       handler never materialises omitted defaults merely because a form submitted them.
       Zero changed fields is a no-op: no mutate, no saved claim, just fresh truth;
    5. validates each changed field's type, range and enum, then builds a candidate
       profile config by applying the changes to the current profile layer and runs the
       existing `resolveTowerConfig` authority on it, together with the existing routing
       alias checks and live Host allowed-route validation used at load/save/repository
       open. Any `config-invalid` or routing/Host-policy refusal means no mutate and
       friendly localized validation feedback (field label, allowed range/values);
    6. builds exactly one operation per changed field in the form
       `{ op: 'set', path: [...], value }` using the exact op paths in the field table,
       and calls `settings.mutate('tower-host', ops, descriptor.revision)` once. The
       revision CAS is the descriptor revision the handler just read and compared with
       the displayed base; no direct config-file, repository-file or state write occurs.
21. **Atomicity and partial-failure truth.** The save is one Host `mutate` call carrying
   one `set` operation per changed field. The follow-up probes confirmed both the
   single-field case and a two-operation `mutate`: two `set` operations committed
   together at one revision, and an outdated revision was rejected as
   `SettingsConflictError` with `code: "SETTINGS_CONFLICT"` and inspectable
   `expected`/`actual`. Multi-field saves are therefore admitted as one atomic
   transaction through the same validation and read-back rules. If `mutate` rejects, the
   handler never claims the save succeeded. It immediately reads back fresh descriptor
   values and actual runtime config: when the rejection is a typed settings conflict it
   returns localized conflict copy with refresh/retry and current truth; other failures
   return generic localized failure copy and current truth. If read-back contradicts a
   rejection by showing a changed value, the handler reports what stored truth shows and
   never promises a client-side rollback. It never attempts a file-level rollback.
22. **Read-back, no fabricated success, recovery.** After every `mutate` that resolves,
    the handler re-reads `settings.describe()` and the resolved profile/runtime config
    (and the repository-effective truth for display) before declaring success. A
    successful save is claimed only when read-back shows the intended profile values
    stored; the success copy distinguishes "saved to the profile" from a changed
    effective value when a repository override still applies. If read-back fails or does
    not show the values, the handler reports that the save could not be confirmed rather
    than claiming saved, and pushes the best available truth or an unavailable state. A
    missing or failed read-back never fabricates success. On reload, reconnect
    or reopen the panel re-reads Host/disk truth; no client cache is authoritative. A
    failed or partial save leaves a recoverable state by exposing actual stored values
    for correction or retry; the Host settings persistence remains authoritative.
23. **Making the selected spawn fields live-mutable.** `review.mode` and `ui.enabled`
    are already volatile Host-settings fields. The selected spawn fields
    (`spawn.defaults.worker/reviewer/survey`, `spawn.maxLiveWorkers`, `spawn.nodeModules`)
    are ordinary fields today; the implementation slice must make them mutable through
    Host settings using the existing `.volatile()` convention (as already used for
    `review.mode`, the `ui` section and `spawn.rule.text`) or an approved equivalent, with
    live reference updates reaching every reader (runtime config resolution, spawn
    admission, worktree/node-module linking and effective-config views). This adds no
    config key or section: config key/section counts and state schema v5 stay unchanged,
    and the model-facing tool schema is unchanged. If a field cannot be persisted live
    through Host settings, the panel displays it read-only and names the limitation; it
    never falls back to direct file editing. Because the Web Plugins-page generic
    settings form may also render volatile fields, their descriptions and panel copy must
    remain suitable for both surfaces or explain the difference.
24. **Host settings is the only persistence; no first-slice Tower audit breadcrumb.**
    Host settings persistence is authoritative for the seven profile fields. The first
    slice deliberately writes no repository activity entry, `activity.jsonl` record,
    Tower state file or repository file from a settings save, and does not copy old/new
    values into a second audit ledger. Read-back through `settings.describe()` and the
    existing resolvers is the confirmation of what was stored (decision 22); success copy
    must not claim that an audit record exists. A separate operation/audit trail for
    settings changes is a later explicit design if the Host settings service does not
    already provide one; it must not be retrofitted as a best-effort side effect of this
    write path. Mode changes reuse existing mode records under decision 11; there is no
    second settings store and no new persistent state.

### Complete write-control inventory and staging

25. **Inventory, authority and stage.** The table covers the complete known write
    surface. "First slice" means the only work authorized for implementation after the
    gates; "later" is a candidate for a separate slice that must pass its own gates and
    is not committed or enabled by this record; "non-goal" is never a native control.
    Every later native control would go through the same allowlisted gateway, session
    binding, validation, localization and truth rules above.

    | Control / action | Authority path and existing gate | Stage | Native interaction | Execution class |
    |---|---|---|---|---|
    | Mode enter/leave | Human `/tower on` / `/tower off` path (`host/mode-command.js` -> `host/mode-state.js` enter/exit with actor `user`); runtime preconditions, mode identity, workspace lock, Ralph release (`ralphReleased`), goal pause (`pausedGoal`), Agent Team release (`releasedTeam`), plan-mode clearing (`planModeCleared`) and other existing mode handling, mode-store persistence. Model `tower_mode` writes are separate and require `allowAgentControl` + model reason. | **First slice** | Overview `actions` buttons `tower-mode-enter` / `tower-mode-exit`, state-appropriate; no native confirm/form | Fast synchronous, no durable job; idempotent desired-state |
    | Dedicated settings save (Host settings edit, not a Tower action) | Host `ctx.settings.describe()`/`mutate('tower-host', ops, revision)` with `resolveTowerConfig` and existing routing/Host-policy validation; Host persistence authoritative | **First slice** (G2/G4 passed) | `tower-settings` panel view-v2 `toggle`/`select`/`number`/`form` on bound probe-confirmed controls; v1 read-only unavailable fallback | Fast synchronous one CAS transaction, atomic for multiple changed fields; no durable job |
    | Ownership takeover | Human `/tower takeover <reason>` (`host/mode-command.js` -> `assertModeEntryIdentity`, `openTowerFor`, `host/ownership.js` `performTakeover` -> `app/ownership.js` `transferOwnership` under the state lock and existing workspace/ownership/liveness checks, with activity/audit). Model `tower_mode active:"takeover"` is a different path requiring `allowAgentControl` and Host `userQuestions` approval; `agent.takeover` is a roster replacement spawn, not ownership transfer. | Later; stays Web/`/tower` | Native `confirm` plus a non-empty reason (form/text) bound to the current session's Human path semantics; no invented model-only `userQuestions` requirement for a direct human tap; if trustworthy scope/confirm/reason cannot be bound it stays disabled | Synchronous under existing locks; no durable job |
    | Review verdict submission (`review.submit`) and human review-decision controls | `review.submit` is tower/reviewer model work through `tower_script` ACL and the review policy; not a human write control. Human acceptance/decision gates are the approval rows below. | Non-goal for a reviewer-verdict native control; any future human review-decision gate is later and approval-gated | None for verdict submission; approval-gated decisions would rely on Host `userQuestions`, never a synthetic confirm | Agent work / Host approval dialog; never auto-approved |
    | Artifact acceptance | `mission.accept` tower-only admin through `tower_script`, synchronous human acceptance gate through Host `userQuestions` (with the existing acceptance authority); declined/unavailable changes nothing | Later, approval-gated, unavailable natively | Host `userQuestions` dialog through existing gate only after App rendering plus unavailable/declined fail-closed are verified; never auto-accept or auto-approve | Synchronous with blocking human dialog; not a durable job; stays disabled until gate |
    | Plan human handling (pass/revise/reject) and plan auto-review | `mission.revisePlan` tower-only action with explicit human decision through Host `userQuestions`; `mission.requestPlanReview` arms re-review but never overrides a human decision; auto-review is model/orchestrator work | Later, approval-gated for human handling; auto-review is not a human native control | Host `userQuestions` after verification; complex plan edit/review stays Web/tools | Synchronous human dialog; stays disabled until gate |
    | Spawn (new worker/reviewer/survey, roster takeover/replacement, scheduler auto-spawn) | `agent.spawn` / `agent.takeover` tower-only admin via `tower_script`; preflight (up to long budgets), routing defaults, `maxLiveWorkers` admission, worktree/nodeModules creation; scheduler auto-spawn uses existing scheduler authority | Later; stays Web/tools for now | Would need structured form and job observability; not in first slice | Long/heavy: must use existing durable job acceptance and observable state if ever exposed; never inside the 3s window or `pending` |
    | Merge / rebase / PR landing | `mission.merge` tower-only admin via `tower_script`, default async durable job, full review/acceptance/tests merge gate; `mission.rebase` tower-only admin synchronous under the gate; `landing.open`/`sync`/`land` tower-only synchronous forge actions sharing the gate and provider merge | Later; stays Web/tools for now | Native confirm/form only after verified; long ones need job state UI | Merge/PR landing long: durable job acceptance + panel re-read/events/job state only; never deferred `pending`; rebase gate-bound sync; if not idempotent/observable stays Web/tool |
    | Stop / interrupt | `agent.interrupt` tower-only admin via `tower_script` (lifecycle interrupt); not `agent.send` preemption, which is messaging | Later; stays Web/tools | Explicit native `confirm` (destructive) required after probe; not first slice | Fast synchronous control when enabled; no durable job |
    | Teardown | `repo.teardown` tower-only admin via `tower_script`; dry-run preview and eligibility checks (never a live agent; force rules for dirty worktrees, orphan sweep) | Later; stays Web/tools | Explicit native `confirm` after a dry-run summary; not first slice | Potentially heavy Git work: only after job/observability or stays Web/tool |
    | Scheduler pause/resume/hot edit | `mission.pauseScheduler`, `mission.resumeScheduler`, `mission.hotEdit` tower-only admin via `tower_script`; hot edit is all-or-nothing under expected revision CAS and editability matrix (bounded ops) | Later; stays Web/tools | Pause/resume could use explicit confirm later; hot edit needs structured form/complex editor and CAS truth, not first slice | Fast synchronous under CAS; scheduler continues running workers; no durable job |
    | Rule editing (`rule.set`) | `rule.set` tower-only admin via `tower_script`, gated `spawn.agentCanEditRule === true`, text-only bounded, Host `userQuestions` approval by default, Host settings persistence for `spawn.rule.text`, structured activity audit | Later, approval-gated, unavailable natively; likely stays Web/tool beyond first slice | Only after `userQuestions` render and fail-closed verified; large text editing not a first-slice control; never auto-approve | Synchronous with blocking human dialog; not a durable job; disabled until gate |
    | autoGitInit authorization | `repo.init` tower-only admin via `tower_script`; `init.autoGitInit` policy plus Host `userQuestions` authorization dialog before `git init` (ADR 0029), missing/declined -> `approval-unavailable`/`approval-declined` with no side effects | Later, approval-gated, unavailable natively; stays disabled | Host `userQuestions` only after verification; never auto-approve or replace the dialog with a native confirm | Synchronous with blocking human security dialog; disabled until gate |
    | Batch / lease / import / admin misc | Optional component rows `tower-batch` (`batch.create`/`close`/`abandon`), `tower-leases` (`lease.acquire`/`release`), `tower-import` (`import.snapshot`/`map`), plus other tower-only admin actions (`repo.adopt`, `mission.updateMany`, `resolveWiden`, `foldNotes`, `finding.update`, `lock.clearStale`/`clearWorkspace`, `inbox.ack`, etc.) through `tower_script` ACL/components | Later or non-goal for native; all stay Web/tools in first slice | No native controls planned; any exceptional future candidate needs its own confirm/form and verification; never first slice | Fast sync helpers vs potentially heavy imports/lease ops; no durable native job promised; stays Web/tool by default |
    | Generic script runner / `tower_script` evaluation from UI | Model-facing `tower_script` (ADR 0026) is agent-only; no human native path | **Non-goal** | None; never evaluate UI-supplied code, raw commands or a generic script runner | Never |
    | Generic JSON config editor / raw file editing / plugin or host administration | Host settings and config authorities are typed; permissions/tool approvals are Host-only; plugin management is App/Host-owned | **Non-goal** | None; no arbitrary config editor, `config.json`/repo file editor, shell, plugin install/remove, host switch, permission-mode change or tool-call approval from native handlers | Never |

26. **Ownership takeover, when later admitted.** A future native takeover reuses the
    human `/tower takeover <reason>` authority: it binds to the current session key
    resolved from trustworthy scope, requires an explicit native `confirm` with a
    non-empty reason in the confirmed payload (strictly `confirmed === true`; cancel or
    missing confirmation is a zero-effect refusal), and keeps the existing mode identity,
    workspace/ownership/liveness checks, state-lock facts, audit and `lastChange`/ownership
    records. A direct human action does not need the model-only `tower_mode` path's
    `allowAgentControl` or `userQuestions` requirement; no new approval requirement is
    invented for it. If the implementation cannot bind trustworthy scope and confirmed
    reason, takeover stays disabled. It is not part of the first slice.
27. **Approval-gated controls stay disabled until the Host approval contract is
    proven.** Review decisions, artifact acceptance, plan human handling
    (pass/revise/reject), autoGitInit authorization, rule editing, ownership-transfer
    model gates and any similar human gate never ship natively until gate G5 proves
    `userQuestions` renders in the App and that unavailable, declined, cancelled,
    aborted or unanswered channels fail closed with zero side effects (existing
    `approval-unavailable`/`approval-declined`). The 2026-12-29 report observed
    rendering, distinguishable accept/reject answers and cancellation mapped to
    `ASK_CANCELLED`. It did not trigger the service-unavailable or no-provider path, and
    abort/unanswered channels beyond that observation were not newly established.
    Approval-gated actions therefore remain disabled natively, and any later enablement
    needs the missing zero-side-effect evidence established and accepted first. They
    must go through the existing Host gate and answers; a native action may at most ask
    the Host gate to run, never synthesize, pre-select, replay or auto-approve an answer.
    None is in the first slice.
28. **Long jobs never use the tap window or deferred pending.** First-slice mode and
    settings handlers are fast (typically well under the three-second effect window) and
    complete their own work within the protocol window. No mutating Tower work runs inside
    that window, and no first-slice or future control abuses the limited deferred `pending`
    window for mutating Tower work. Future long controls (spawn, merge, PR landing,
    teardown, verification/test-heavy or other durable work) use Tower's existing durable
    job acceptance and ledger (ADR 0013) plus panel re-read, automatic events/notices and
    job state; the handler only performs bounded acceptance and observation. Closing or
    disconnecting the panel must never silently cancel an accepted durable job. If a
    control cannot be made idempotent and observable, it stays Web/tool.
29. **Non-goals and deferred slots.** Never native: arbitrary script runner or
    `tower_script` evaluation from UI callbacks; raw file editing or arbitrary JSON
    config editing; plugin install/removal; host switching; permission-mode changes or
    approving tool calls from native handlers (the protocol notes these are never
    available to plugins); any attempt by an agent to use panel callbacks to elevate its
    own authority. Agent model surfaces, facade roles and Host gates are unchanged. Other
    DSH Go slots (`composer.tools`, `session.actions`, `message.actions`, `turn.note`,
    the chat-page overlay, assets, denied-tool rows) remain candidates, not commitments:
    they stay disabled for this slice and are revisited only with later device evidence.
    `toast` is only action feedback and the shared rotating strip stays one short line.

### Failure semantics

30. **Every failure is honest, localized and recoverable.** The table covers the
    first-slice paths; all expected refusals leave state unchanged, and every outcome
    ends with the panel re-reading actual truth.

    | Condition | Behaviour | State / feedback / recovery |
    |---|---|---|
    | Missing bridge or Web/bridge-less host | Optional injection never runs; no handlers or surfaces registered | No state; ordinary Web behavior unchanged |
    | Missing/malformed/unresolvable `scope.sessionId`, stale session, or scope not confirmed (G1) | Native writes disabled; no authority call | No state; localized unavailable notice when a panel can render; never reads another session/repository |
    | Unknown action id or unexpected payload parameters | Refused by allowlist/strict validation | No state; short localized refusal toast; fresh data emitted |
    | Settings service/descriptor missing, unreadable or malformed | Panel renders clear unavailable state; save handlers refuse | No settings write; no direct-file fallback; localized unavailable toast/panel; fresh re-read |
    | Unsupported/unconfirmed view-v2 controls (G2) or missing caps components | Pure builder emits localized v1 read-only unavailable view | No writable UI, no submit path; no state |
    | Stale panel / base revision differs from fresh descriptor revision | Detected by the handler before mutate; the Host would also reject a stale CAS | No mutate; explicit localized conflict copy ("changed elsewhere; refreshed, review and retry"); re-read and re-render actual values; user may retry on fresh data |
    | Revision/CAS rejected by Host during mutate | Typed `SettingsConflictError` (`code: "SETTINGS_CONFLICT"`) with `expected`/`actual`; never success | No success claim; immediate read-back; localized conflict copy with refresh/retry, or generic failure for other errors; stored truth rendered |
    | Invalid field value/path/type/range/enum/alias or invalid candidate config | Rejected by strict handler validation or `resolveTowerConfig`/routing pre-validation | No mutate; friendly localized field/range copy; fresh values remain |
    | No-op submission (unchanged values, inherit when already omitted/inherit) | No write | No "saved" claim; unchanged view/state; optional neutral no-changes copy |
    | Duplicate tap / stale mode panel | Desired-state check sees actual state already equals target | Unchanged success; no transition, no store write, no opposite flip; fresh snapshot emitted |
    | Mode precondition/business refusal (workspace busy/lock, wrong identity, Ralph/plan/team/goal rule, etc.) | Existing human path throws/returns its refusal before or during transition; mapped by code to short localized copy | No partial state change beyond existing path guarantees; raw details never shown; panel re-reads actual mode |
    | Mode store persistence failure | Enter reports not durable when only memory applied; exit rolls back to on and reports failed off | Server truth remains authoritative; localized non-durable/failure toast; `towerUi` read reflects actual on/memory state, not UI assumption |
    | Handler timeout or bridge disconnect after a tap | The protocol window may drop effects; handler must finish fast; any write already done stands as stored truth | Never assume success from a missing toast; next panel open/reconnect re-reads actual mode/Host settings; no blind retry; duplicate tap idempotent; no deferred pending |
    | Unexpected handler throw | Contained by gateway; generic localized message; no raw stack/path/token | State unchanged unless authority already committed; re-read truth; warning logging sanitized |
    | `refresh`/handler-`open` effect unavailable or ignored | Both were verified on App 2.3.3, but correctness never depends on them; data feed re-read still emits when changed, panel reopen shows truth | No state impact; the static second-composer-action entry is preferred; the verified handler-open fallback ships only when that entry is unavailable at runtime; the data subscription remains the source of displayed truth |

### Verification plan for later implementation (not executed by this ADR)

- **Pure view/data builder tests**: v1 and v2 capability permutations (including caps
  that advertise controls that are not enabled), zh/zh-CN and non-zh/English fallback,
  all states (on/off/unavailable, missing/malformed service/settings, readable vs
  unreadable repository override), state-appropriate mode action visibility, v1 read-only
  fallback with no writable controls, seven-field allowlist and labels, alias option
  ordering/cap 24/includes current value/truncation notice, no provider/model details,
  secrets or paths in panel data, manifest bounds/unique ids/bilingual text/16 KiB
  manifest, view/data size and node bounds, and bounded toast code points.
- **Host action tests**: scope/session binding rejection (missing, empty, overlong,
  stale/unresolved; payload attempts to name another session/cwd/repo), live Agent
  registry resolution and agent-key use, actor-`user` human path invoked with
  `allowAgentControl:false` (still enters/leaves as a human), model `tower_mode` /
  `runTowerControl` not called, unchanged `tower_mode` model restrictions, idempotent
  enter-while-on and exit-while-off with no store write or side effect, stale panel and
   duplicate taps never flipping state, gateway serialization between two native
   callbacks, and a concurrent existing `/tower on|off` command check that rerenders
   actual truth without claiming the gateway mutex covers that command; existing
   lock/precondition/identity errors mapped to localized bounded copy with raw detail
   suppressed, persistence failure copies, disposal/reload withdrawing handlers and
   feeds, unknown action refused without state.
- **Host settings tests**: descriptor lookup and missing/unreadable service or
  descriptor, strict field/path/type validation (stringified boolean/number, floats,
  out-of-range, unknown alias, reserved/omitted inherit, unknown fields, prototype keys),
  candidate validation through `resolveTowerConfig` and routing/Host-policy checks with no
    mutate on invalid, no-op produces no mutate (including untouched forms on omitted
   `review.mode`, `ui.enabled`, `spawn.maxLiveWorkers` and `spawn.nodeModules` neither
   mutating nor materialising explicit defaults, and choosing the displayed resolved
    default on an omitted key remaining a no-op), base-revision stale conflict before
    mutate, a typed Host CAS rejection (`SETTINGS_CONFLICT` with `expected`/`actual`),
    atomic multi-field saves as one `mutate`, read-back success/failure never fabricating
    success, `ui.enabled` does not disable or
   gate DSH Go native surfaces and remains usable to re-enable, volatile live read for
   each selected spawn field after a settings write, repository override truth and
   profile-save-does-not-change-effective copy, the review-mode copy naming the PR-mode
   always-review and acceptance-shaped human-acceptance exceptions, a settings save
   attempting no repository/activity/state write and claiming no audit breadcrumb,
   success/conflict/unavailable copy in both locales within bounds.
- **Fake-bridge integration**: optional registration present/absent, allowlisted handler
  dispatch `(scope, event)`, effects limited to declared `toast`/verified `refresh`, no
  `command`/`insert`/`pending` for writes, response-is-hint re-read behavior, handler
  throw containment, disposal, reload and late-callback safety.
- **Real-device gates (follow-up probes from the #371 intake comment) — status after the
  2026-12-25 and 2026-12-29 device reports**:
  - **G1 callback/scope — PASS.** Two-argument `(scope, event)` delivery, only
    `scope.sessionId` present and equal to the opening session, `locale` and value
    presence, and both confirm outcomes were observed. Gesture metadata is absent and
    is not used for authority.
  - **G2 view-v2 controls — PASS for transport, typed submit and bound re-render.**
    `toggle`/`select`/`number` rendered and edited inside a `<form>`; submit preserved
    `false` and numbers under verbatim `data.*` paths; `value: {}` bindings plus Host
    `data` emission kept values fresh immediately and after reopen. The builder must emit
    those bindings inside the form; literal `value` is frozen and must not be used for
    editable values. Failed-handler diagnostics and explicit report of the rendered
    revision field were not separately observed; they remain test obligations, and
    where a required mechanism cannot be shown available the view degrades to read-only.
  - **G3 entry, live feed, refresh, background, rotation and visible action list — PASS.**
    Two static composer actions rendered two capsules and opened
    two distinct panels; an overview action handler returning `open: 'panel:entry-b'`
    switched panels. This admits the settings panel's second-composer-action entry and
    the verified handler-open fallback. A data-callback feed began only on open, pushed
    once per second through data-bound text fields, kept running through backgrounding
    and rotation without a subscription storm, and a handler returning `refresh:true`
    caused the view to be re-requested about 10 ms later. The 2026-12-29 probe then bound
    an `actions` block's `items` to a whole `data.actions` array that alternated with the
    state. The owner saw the button label follow state, taps routed to the current bound
    enter/exit id across repeated cycles, and no data emission required a view
    re-request. Mode buttons must use that verified whole-list binding when available;
    per-item bindings are not verified, and a form that cannot keep actions
    state-appropriate must not ship mode buttons. Separately, the Tower overview's own
    production feed was traced calling `towerUi.snapshot` every two seconds while
    subscribed, updating an open panel from off to on at the next read without reopen,
    and continuing through backgrounding, rotation and close/reopen. Switching to
    another session with the panel open, disabling the plugin while open, and the
    unavailable overview state were not measured.
  - **G4 Host settings under DSH Go — PASS, including atomic multi-field save and typed
    stale-revision rejection.** `ctx.get('settings').describe()` listed `tower-host` at
    revision 0; writes from a panel handler persisted in `cordis.patch.yml`; writes
    outside a request context fail and only volatile fields are writable. One `mutate`
    with two `set` operations committed both fields at revision 1; a stale revision was
    rejected with `SettingsConflictError` /
    `code: "SETTINGS_CONFLICT"` carrying `expected`/`actual`. Multi-field saves are
    admitted as one atomic transaction under decision 21; any unavailable
    service/descriptor still renders read-only.
  - **G5 Host approval dialog — PARTIAL PASS.** The 2026-12-25 probe could not reach
    `userQuestions`; the 2026-12-29 disposable tool called the same
    `userQuestions.ask({ agent, signal, questions })` channel Tower uses. The App rendered
    the question, detail and two options; allow and reject returned distinguishable
    selected labels, and owner decline produced `UserQuestionError` / `ASK_CANCELLED`
    with an error tool result, not approval. Service-unavailable/no-provider was not
    triggered on that device, and abort/unanswered paths beyond the observed
    cancellation were not newly established. Every approval-gated later control
    therefore stays disabled natively; missing zero-side-effect evidence and code/tests
    must be accepted before any separate enablement, and never auto-approve.
- **Not claimed by this record**: this ADR remains design-only. The device probes above
  added no runtime tests to this repository, and no implementation, manifest entry,
  handler, view or Tower settings write exists yet.

## Problems and remaining evidence limits

- The 2026-12-25 and 2026-12-29 device reports together verify the mechanisms required by
  the first slice: `(scope, event)` binding, typed bound view-v2 controls in a form, two
  composer-action entries and handler-returned `open`, state-appropriate live mode
  actions through a whole `data.actions` list bound to `actions.items`, the Tower
  overview's own production feed rereading every two seconds and updating across mode
  changes, Host settings read and atomic CAS write with typed stale-revision conflict,
  and `refresh` plus background/rotation continuation. The first slice is ready for
  implementation, subject to its deterministic tests and the ordinary review/merge
  gates; this record still implements nothing.
- G5 provides partial evidence only: rendering, distinct accept/reject answers and
  cancellation as `ASK_CANCELLED` were observed; service-unavailable/no-provider and
  other abort/unanswered fail-closed paths were not exercised on device. All
  approval-gated later controls remain disabled natively and are outside the first
  slice; their separate enablement must first establish and accept the missing
  zero-side-effect evidence. Market rollout, compatibility distribution and the
  candidate omitted slots are tracking/owner follow-ups on #371, not v1 implementation
  prerequisites.
- `settings.items` is advertised but unusable as an editable settings UI on this App
  build. It may change in a later App release, but this decision deliberately does not
  depend on it and uses a dedicated panel.
- The generic panel live feed, `refresh`, background and rotation were verified; the
  overview production feed and live action list were subsequently verified on the
  product surfaces. Still unmeasured on device are session switching while a panel
  stays open, plugin disable while open, the unavailable overview state, EN-locale
  manifest rendering, `session.tab` as a distinct placement, and the omitted candidate
  slots. None is a first-slice implementation prerequisite. Reopen or reconnect re-reads
  truth, and a panel must not rely on a literal input value or client copy for displayed
  settings.
- All device evidence above is from the named App/build/bridge/engine and
  `dsh-tower@3.0.0-rc.1`; later desktop or package releases were not thereby phone-tested.
  The desktop rc.3 release did not change those App 2.3.3 facts. Market rollout is out
  of scope here: the App market still showed
  `dsh-tower 2.12.0` without an adapted marker during the report while the device ran an
  installed `3.0.0-rc.1`; that remains tracked separately on #371.

## Consequences

- With the first-slice device mechanisms verified, the next implementation slice can
  add native behavior for a DSH Go user to enter or leave
  Tower mode with a human-authorized tap and edit seven reviewed settings from a
  dedicated native panel without editing files or opening Web. Until then the shipped
  read-only release remains unchanged and this ADR commits no code.
- The model-facing tool surface is unchanged: no new tools, facade methods, config keys,
  state fields, events or error codes; state schema v5 stays unchanged. Mode reuses
  existing mode records and settings reuse Host settings persistence.
- The DSH Go manifest and view payloads grow: a second composer action, a second panel,
  bilingual strings and v2 controls for settings (with a v1 fallback). Manifest size,
  label bounds and view/data budgets need continuing deterministic UI tests across
  capability, locale and state permutations.
- Making the selected spawn fields volatile widens what other Host settings surfaces
  (for example the Web Plugins-page generic form) may render; their descriptions and
  panel copy must stay suitable or explain differences. The chosen fields may appear
  there earlier than in DSH Go. Phone gate G4 verified the DSH Go settings service, but
  the runtime must still detect its absence or an unreadable descriptor on every request
  and degrade to read-only.
- The first slice deliberately leaves risky or complex operations in Web/tools: takeover,
  approvals, spawn, merge/landing, interrupt, teardown, scheduler, rule edits and admin
  helpers are not natively available; users still need Web or host tools for them.
- Correctness depends on the Host settings service existing in the DSH Go engine, on
  using the verified whole-list action binding and live overview feed rather than
  assuming a static button list stays correct, and on the Host approval channel for
  any later approval-gated control. If a required runtime mechanism is unavailable,
  the dependent capability stays unavailable rather than weakening authority, truth
  or security.
- The staged inventory creates a maintenance obligation: each later slice must revisit
  approval, idempotency, observability, any explicit audit design and device evidence through the same
  gateway. The security boundary remains UI authorization plus existing Tower/Host
  authority, never obfuscation or trusted client state.

## Rejected alternatives

- **Keep DSH Go read-only forever.** Rejected by the owner: the real App now proves
  read-only rendering and working panel actions/toasts, so mode enter/leave and reviewed
  settings can be valuable natively; the gap is a controlled write design, not the
  absence of a safe first slice.
- **Route writes through `command` effect strings.** Rejected: `command` had no effect
  from a panel on App 2.3.3 (mode stayed on, no feedback), would make a shell-like
  command channel out of UI callbacks, and bypasses typed handlers, session binding and
  Host validation.
- **Use `settings.items` for native settings.** Rejected: it is advertised but not an
  editable settings UI on App 2.3.3; the plugin settings page said settings were not
  supported there and a disposable probe showed no controls and no settings-data request.
  A dedicated panel is required; `settings.items` is not a fallback.
- **Add a second generic config editor or raw JSON/script runner.** Rejected: arbitrary
  paths, shell commands or `tower_script` evaluation from UI would turn a bounded panel
  into a privilege-escalation surface, bypass typed authority and expose secrets. Only
  allowlisted typed handlers are accepted.
- **Let the panel call generic `tower_script` evaluation or the model `tower_mode` path.**
  Rejected: those are model/role surfaces (`allowAgentControl`, model reasons, agent
  actors, role ACL) and would let a UI callback avoid the human actor path or claim agent
  authority. Direct human taps reuse the human session-mode path with actor `user`.
- **Trust client form validation, the event value, or client session/repo choices.**
  Rejected: the protocol treats client validation as convenience; event/client values can
  be stale, altered or from another context. The Host binds `scope.sessionId`, resolves
  the live Agent itself, revalidates every value with `resolveTowerConfig` and existing
  authority, and re-reads truth after every attempt.
- **Implement all write controls at once.** Rejected by the owner and by risk: approval
  dialogs, destructive confirmations, long jobs and schema-complex admin actions have
  different gates. The inventory is complete so later slices are deliberate; only mode
  enter/leave and the dedicated settings panel are first-slice.
- **Auto-approve human gates or reuse `pending` for long mutating jobs.** Rejected:
  auto-approval falsifies human authorization for acceptance/autoGitInit/rule edits/plan
  handling, and deferred `pending` is limited effect feedback, not a job ledger. Approval
  controls stay disabled until `userQuestions` render and fail-closed behavior are
  proven; long work uses existing durable jobs and observability or stays Web/tool.
- **Write `config.json` or repository files directly, or add a separate settings store.**
  Rejected: that would bypass Host settings authority/revision CAS, duplicate persistence
  and risk half-applied or unauthorized files. Host settings is the single authority for
  the seven profile fields. This first slice also refuses a best-effort activity
  breadcrumb: a settings save writes only Host settings (plus that service's own
  persistence) and never a second Tower audit log (decision 24); a later audit design
  must be explicit.
- **Treat App-advertised capabilities as implementation proof.** Rejected: App 2.3.3
  advertises `settings.items` even though the probe found no editable settings UI there,
  and ignored a panel `command` effect; view-v2 controls rendered only once the
  follow-up probes supplied bound controls inside a form. Capability negotiation alone is
  not evidence; device probes and explicit runtime availability checks decide enablement.
- **Gate `ui.enabled` on DSH Go native surfaces.** Rejected: `ui.enabled` is the
  profile-only Web UI presentation switch and the native bridge does not read it. The
  native panel must remain available to change it back and must label the Web UI scope
  explicitly; repository config cannot set it.
- **Bump `minApp` or hard-require v2 without evidence.** Rejected: no App-version proof
  is available for raising the floor; a capability-driven builder with a localized v1
  read-only fallback keeps older hosts safe and honest.
