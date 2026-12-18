# destinationMode — model specification

Authoritative rules for `src/stores/destinationMode.ts`. The store owns which
destination the main screen's card shows — the one Connect targets — and when an
unattended switch happens: only while auto is on. It holds no DOM knowledge and
performs no side effects: every input is one of seven events, every output is
store state.

When this document and the code disagree, the document is right and the code is
a bug. When this document and reality disagree, change the document first, then
a test, then the code.

## Vocabulary

| term          | meaning                                                                           |
| ------------- | --------------------------------------------------------------------------------- |
| **card**      | the main screen's exit: the location card, or the centred exit in the simple view |
| **active**    | the destination the card shows and the one Connect targets                        |
| **candidate** | the destination auto will switch to when its countdown ends                       |
| **selection** | the user's own pick; it holds until they pick again or choose Auto                |
| **live**      | the backend reports a connection: connected, connecting, or reconnecting          |
| **score**     | the daemon's 0–100 quality of an exit, `route_health.quality.score`               |
| **checked**   | the score includes a round trip measured on the exit, by probe or quick probe     |

## State

```ts
interface AutoPending {
  candidateId: string;
  countdownEndsAt: number; // armedAt + SWITCH_COUNTDOWN_MS
}

type Mode =
  | { mode: "auto"; pending: AutoPending | null }
  | { mode: "selected" } // never expires
  | { mode: "live"; auto: boolean }; // auto was on for this tunnel

interface DestinationMode {
  active: string | null;
  mode: Mode;
  listOpen: boolean;
  confirming: boolean; // Connect waits on the exit cost view
  preferredLocation: string | null; // one shot, spent when it becomes active
  resumeLastSession: boolean; // the first cold start resumes status.recent[0]
  quickProbe: string | null; // the better exit auto wants checked
}
```

`listOpen` and `confirming` live in the store rather than in a component: they
gate whether auto may act, and a gate the store cannot see is a gate the tests
cannot cover.

## Timing

| constant                      | value  | owner                                              |
| ----------------------------- | ------ | -------------------------------------------------- |
| `SWITCH_COUNTDOWN_MS`         | 5000   | model — the card's visible countdown (a ring)      |
| `STATUS_POLL_MS`              | ~2300  | service (`src-tauri/src/commands.rs`)              |
| `STATUS_POLL_FAST_MS`         | 500    | service — cap while the list is open               |
| `QUICK_PROBE_LIST_REPROBE_MS` | 60000  | probing — the list does not redo a younger result  |
| `QUICK_PROBE_TIMEOUT_MS`      | 35000  | probing — daemon budget is 30 s                    |
| `BLOCKED_RECHECK_MS`          | 900000 | auto — a failed or full check is redone after this |
| `HOVER_REST_MS`               | 300    | probing — rest on a row before it is quick-probed  |
| `PROBE_RETRY_MS`              | 5000   | probing — pace of a repeated probe or unprobe      |

**Deadlines are truth; timers are an optimisation.** Every deadline is an
absolute timestamp re-checked on each `statusUpdate`. A timer that is throttled,
or a machine that sleeps, changes nothing about the outcome — the next status
response applies whatever the clock says should already have happened. No
behaviour may depend on a timer having fired.

## Derived predicates

```
quality(d)           = d.route_health?.quality ?? null   // { score, confidence, inputs }
score(d)             = quality(d)?.score ?? null         // 0–100
checked(d)           = quality(d)?.inputs has status_rtt_ms with a value

refused(d)           = d.state.type === "not_allowed"     // the service refuses Connect
hasRoute(d)          = d.state.type is not not_allowed | no_route
isSelectable(d)      = quality(d) !== null
                       || (d.id === liveId && d.state.type === "full")
isReadyForDisplay(d) = d.id === liveId || isSelectable(d)

bars(score)          = >= 80: 4, >= 60: 3, >= 40: 2, else 1
grade(d)             = !isSelectable(d) || verdict(d) is blocked -> blocked
                       : checked(d)                            -> confirmed(bars(score(d)))
                                                               : unconfirmed(bars(score(d)))

ranked               = status.destinations in the daemon's order   // best first
sortHead             = ranked.find(isSelectable)                  // may be null
effectiveCandidate   = isUnspent(preferred) && isSelectable(preferred) ? preferred : sortHead

effectiveActive(now) = pending && now >= pending.countdownEndsAt && !isStale(pending, now)
                         ? pending.candidateId
                         : active
isStale(p, now)      = now - p.countdownEndsAt > STATUS_POLL_MS

suspended            = listOpen || confirming
liveId               = connection.type === "disconnected" ? null : connection.destination
```

**The daemon judges, the app draws.** The daemon scores every exit it could
connect to and reports `route_health.quality`: a 0–100 `score`, the share of its
weight that was measured (`confidence`), and every input with its weight, value
and points. It also lists the destinations best first. The app keeps no exit
health of its own: no path values, no latency comparison, no ages, no memory of
failed checks. It changes what the daemon knows only by issuing `quick_probe`
and `probe`.

`route_health.state` is a phase ladder (`not_allowed`, `no_route`, `routable`,
`probing`, `check_failed`, `incompatible`, `full`, `ready`). `quality` is
present exactly for `routable`, `probing` and `ready`: those are the exits that
can still lead to a connect, and they are what `isSelectable` means. A failed,
incompatible or full check keeps its phase until the next check, so such an exit
has no score and no bars. The service refuses Connect only for `not_allowed`; it
waits out every other phase with its own probe.

Our own live exit stays selectable when it reads `full`: holding the last slot
must not make our own exit unpickable.

**`checked` comes from the score's inputs.** An exit is checked while its score
includes a measured `status_rtt_ms`: a quick probe, or a probe's ping, within
the daemon's own age limit. When the daemon stops counting an old check, the
exit reads as unchecked again; the app applies no age of its own.

**The app owns the bar cuts.** `>= 80` → 4 bars, `>= 60` → 3, `>= 40` → 2,
else 1. The score is absolute, so one exit's bars do not move when another exit
appears or leaves.

`route_health.walked_at` is null until the first walk, which is what tells
"Checking…" apart from "No route".

**`grade` has three tiers, from the list's verdict.** `verdict` here is the
exit's own (see [the list's verdict](#the-lists-verdict)), without the other-VPN
gate: that one is about the host, so it blocks the row's button but grades no
exit down.

| tier | grade         | when                        | bars                           |
| ---- | ------------- | --------------------------- | ------------------------------ |
| 1    | `confirmed`   | scored and checked          | filled, from the score         |
| 2    | `unconfirmed` | scored, not checked yet     | outlined, from the score       |
| 3    | `blocked`     | no score, or verdict blocks | none; the row or card says why |

**`ranked` is the order of everything that sorts or picks.** The Quality tab,
the cold-start sort head, the startup pick, auto and the list's quick-probe
queue all take the daemon's order. The app adds no tie-break: the daemon's order
is already total.

**`grade` is shown as bars only.** Every exit, in the list and on the card,
draws its grade: confirmed bars filled and colored green, green, orange, red; an
unconfirmed exit's outlined in neutral; none for a blocked one, whose row or
card names the reason instead (No route, Full, Not responding, …). No word sits
next to them. The tooltip gives the score and each measured, weighted input's
points, e.g. "Score 72 of 100: path 80, latency 65, last session 70", and adds
"not checked yet" for an unconfirmed exit.

**The open list re-sorts on a grade change.** Its rows hold their order until
the frozen order is no longer sorted by bars (blocked last), then take the
daemon's current order; score changes within one bar count move nothing. The
pointer over the list holds every row change, and moving rows glide to their new
place.

**`effectiveActive` is the only reader.** Display and connect target are the
same function, so the visible card and what Connect targets cannot disagree. The
commit is defined by the clock crossing `countdownEndsAt`; the store write
merely re-renders it. The `isStale` guard keeps a slept-through pending — one
the next `statusUpdate` will discard — from being reported as active in the
meantime.

## Invariants

Asserted after every transition, and in every test:

1. `pending !== null` ⇒ its candidate is not `active`
2. `mode === "selected"` ⇒ `active !== null`
3. `pending !== null` ⇒ `!suspended`
4. `pending !== null` ⇒ `active !== null`
5. `mode === "live"` ⇒ `active !== null`

Invariant 4 is the one that pins cold start down. A countdown is a switch _away
from_ something, so there is nothing to arm until a destination is active — cold
start promotes first, and auto only ever arms afterwards. Invariant 1 does not
cover this: it compares the candidate against `active`, which passes vacuously
when `active` is null.

After every `statusUpdate`, additionally: a non-null `active` is offered or is
the live destination, and a pending candidate is offered — see
[the baseline](#statusupdate).

## Events

The complete input surface. Nothing else reaches the model.

| event                                             | source                                  |
| ------------------------------------------------- | --------------------------------------- |
| `statusUpdate(status)`                            | one per backend status response         |
| `listOpened`                                      | the card's exit row or "More locations" |
| `listClosed(canceled)` \| `listClosed(picked id)` | the exit-node list                      |
| `autoResumed(status)`                             | the list's Auto row                     |
| `connectIssued(id, auto?)`                        | a connect command being sent            |
| `confirmOpened` \| `confirmClosed`                | the exit cost view, before a connect    |

Disconnect is **not** an event — it arrives as a `statusUpdate` with no
connection.

## statusUpdate

**Precondition.** `status.probe` is the daemon's probe view, or null.
`keys(status.destinations)` and the ids of `status.availableDestinations` are
the same set; `appStore.ts` builds both from one `response.destinations` array.
The model ranks over the former and prunes against the latter, so a divergence
would let it arm a candidate it then immediately prunes. It also means an empty
health map implies an empty destination list — there is nothing to promote
either way.

Applied in this order:

**1. Baseline.** Prune `active` to `availableDestinations`, and disarm a pending
whose candidate is no longer offered — its successor, if any, counts down afresh
rather than inheriting the vanished one's deadline. No exemption for the live
destination: the service always offers what we are connected to.

**2. Live.** `liveId !== null` → `active = liveId`, pending cleared, mode `live`
— even when the prune removed it or the connection was started outside the app,
so invariant 5 holds. Entering live records whether auto was on: `auto` →
`live.auto = true`, `selected` → `false`; already live keeps it. If `listOpen`
and we were not already live, close the list — a connection we did not initiate
should not leave the list covering it. `confirming = false`: a tunnel is what
the cost view was waiting for. A list opened over a live connection stays open,
polls included: the user opened it deliberately, and picking from it issues a
new connect (see `listClosed(picked)`).

**3. Leaving live.** `mode === "live" && liveId === null` → back to what the
tunnel came from, on the destination we were connected to: `auto` when
`live.auto` (or nothing is active), else `selected`. A tunnel the user picked
stays picked; one auto chose hands back to auto, which may then move on. Does
not close the list.

Steps 2 and 3 outrank suspension: the backend's own connection state is never
frozen by an open list.

**4. Suspended.** Write the baseline only; leave the mode alone. If the baseline
nulled `active`, end the suspension (close the list, end `confirming`) and fall
through to cold start — a selection whose target no longer exists cannot be
preserved.

**5. selected.** Hold, regardless of readiness or of anything better: only the
user (a pick, Auto) or a vanished destination ends a selection.

**6. auto.** In order:

- pending and `now >= countdownEndsAt` → stale by more than one poll interval?
  discard the pending. Otherwise commit: `active = candidateId`, pending null.
- `active === null` → [cold start](#cold-start).
- pending → keep it while its candidate `isSelectable`, else disarm. A running
  countdown is never retargeted.
- an unspent selectable preferred location other than `active` → arm toward it.
- otherwise run [the search](#auto-search).

Arming sets `countdownEndsAt = now + SWITCH_COUNTDOWN_MS`.

### Auto search

Every status response asks two separate questions:

```
armTo   = ranked.find(d => d.id !== active && isSelectable(d) && checked(d)
                           && bars(d) > bars(active))     // unscored: 0 bars
probeTo = ranked.find(d => d.id !== active && isSelectable(d) && !checked(d)
                           && score(d) > (score(active) ?? 0))
recheck = ranked.find(d => d.id !== active && no probe on d
                           && phase(d) is check_failed or full
                           && now - quick_probe.checked_at >= BLOCKED_RECHECK_MS)
```

- `armTo` → arm the countdown to it.
- otherwise `quickProbe = probeTo ?? recheck`. `appStore.ts` issues
  `quick_probe(probeTo)` unless the daemon already reports `quick_probing_since`
  on it; the model never issues it itself. Checked exits are passed over, so
  auto walks the unchecked exits above ours one quick probe at a time; `checked`
  lapses in the daemon, and then an exit is probed again.

The daemon keeps a failed or full check until the next one, and such an exit has
no score, so without `recheck` it would leave auto's pool for good while the
list stays closed. `incompatible` is not re-checked: a server version does not
change in minutes.

A higher score only earns a check; a switch needs a checked exit a bar above
ours, so a few points never move the card and two close exits never trade
places. The list's Auto row is different: it names `sortHead`, the top score.
The card's score includes its user probe's live checks, so the comparison is
between two measured exits. A failed check takes the candidate's score away,
which ends its candidacy without any bookkeeping in the app.

There is no dwell: the countdown starts on the first status response that shows
an exit checked a bar above ours, usually the one right after its quick probe
succeeds. `quickProbe` is recomputed on every status response and cleared by
going live, `listOpened`, `confirmOpened` and `connectIssued`.

### Cold start

`active === null`: at launch, or mid-session after a prune or a service restart.
Any armed pending is discarded first — a countdown is a switch away from
something, and there is nothing to switch away from. Then direct promotion, no
countdown:

1. `status.recent[0]`, the service's most recent exit, if it is offered — no
   readiness or capacity check, it is simply where the last session left off.
   Then clear `resumeLastSession` unconditionally; it is consulted once per app
   launch and never again.
2. otherwise `effectiveCandidate`, so an unspent selectable preferred location
   lands immediately with no countdown, and a plain start lands on the best
   destination.

Precedence: `mostRecent > preferred > sortHead`. Promotion is unconditional: as
long as the backend offers anything at all, a status update leaves `active` set.
`active` is null only when there are no destinations, and then there is no
candidate to arm either. The view hides the card behind its no-exits notice
while nothing is live and no destination `isSelectable`; `active` survives
underneath, so a selection outlives a route outage.

**Every launch starts in `auto`.** The most recent exit is only where the card
starts; auto moves on as soon as it finds a better checked exit. The preferred
location is an [input to the candidate](#the-preferred-location), never a
selection of its own. A startup connect needs no hold of its own: if auto arms
toward something in the meantime, the connect makes us live and clears it.

### The preferred location

One shot, and only an input to which destination is the best candidate — never a
transition of its own. While unspent and `isSelectable`, it _is_
`effectiveCandidate`: cold start lands on it, and in steady state auto arms
toward it without a search, unless a countdown already runs.

It is spent when it becomes `active`, by any path. If it stops being selectable
before that, the shot survives and it may become active later. A user choosing
something else does not spend it; choosing Auto does, since the Auto row named
`sortHead`. Its value is captured when the store is created, so a change in
Settings applies at the next launch or after a `reset()`, not mid-session.

## listOpened

Stop the switch timer, drop the pending, `listOpen = true`. A selection is left
as it is.

While the list is open, its Auto row names `sortHead` from the live status, even
while the rows hold still under the pointer, and never the exit auto is on.

Dropping the pending honours the clock: past `countdownEndsAt` and not stale,
the switch has already happened — `effectiveActive` reports the candidate — so
it is committed (`active = candidateId`), not discarded. Discarding would snap
the reported active back to the outgoing destination, and whether the switch
happened would depend on whether the switch timer beat the click. Stale, it is
discarded exactly as `statusUpdate` would.

The mode is otherwise untouched, and needs no saved copy: `auto`-with-pending
becomes `auto`-without, which is still `auto`, so the mode is its own memory of
what to resume.

## confirmOpened / confirmClosed

The exit cost view opening on Connect, and closing however it closes: Cancel,
its own Connect, or the card moving away. While it shows, the location is
chosen, so auto holds off exactly as for an open list: `confirmOpened` commits a
due pending (the exit Connect resolved), drops any other, and sets
`confirming = true`; `confirmClosed` clears it, and auto resumes on the next
poll. `connectIssued` clears it too.

## listClosed(canceled)

`listOpen = false`, resume the mode as it stands.

## listClosed(picked id)

`active = id`, whether or not anything was active before.

Mode is `selected`. Disconnected, both a click on the row and the row's Connect
button pick: the exit lands on the card, and Connect — after the exit cost view,
when the user still wants it — goes there. With a tunnel up or on its way, the
row's Switch closes the list with `listClosed(canceled)` instead, so the card
keeps the tunnel until the switch is confirmed; the confirmed connect then
carries `auto = false` (see `connectIssued`). Should a pick still arrive while
live, it is the user's: `live.auto = false`. A pick whose tunnel is already up
or going away only brings it back to the card. Picking the destination that is
already active selects it, taking it from auto.

## autoResumed(status)

`listOpen = false`. A live tunnel is never switched: `live.auto = true`, so auto
resumes once it ends. The Auto row is always clickable and makes the exit it
names auto's. Connected, it fires `autoResumed` only when the tunnel is already
on that exit; otherwise both its body and its Switch go through the cost view to
a connect carrying `auto = true`. Disconnected, the body only lands on the exit;
its Connect also connects. Otherwise `auto` with no pending, the preferred
location is spent, and `sortHead` over `status` — the last status `appStore.ts`
saw — becomes `active` at once when there is one. The user asked for auto's
pick, so there is no countdown to it, and the card reads "Current Best Location"
straight away. With nothing ready, `active` stays; auto arms on a later poll as
usual.

## connectIssued(id, auto?)

`active = id`, pending cleared, `confirming = false`, mode `live` optimistically
— we are ahead of the service, and the next status response is expected to
confirm. `live.auto` is `auto` when given: a switch confirmed while connected
says whose pick it is — a listed exit's Switch `false`, the Auto row's `true` —
since nothing about the old tunnel says so. Otherwise it is recorded as in
[step 2](#statusupdate): from `auto` `true`, from `selected` `false`, from
`live` kept. Because live is inert, nothing can arm a countdown during the
attempt. A connect that disagrees with the promotion — connect-on-startup
landing on the first ready destination rather than the unready one we promoted —
simply moves `active`.

A failed connect needs no special handling: the next status response reports no
connection, and _leaving live_ returns to what the attempt came from — the
selection on the destination we tried, or auto.

## Probing

Outside the model. `appStore.ts` owns these side effects; the model only
supplies `effectiveActive` and `listOpen`, and receives what the daemon reports
back through `statusUpdate`.

**The user probe follows one target.** The daemon keeps one user probe beside
the connection's own; `probe(id)` replaces whatever it held, and `unprobe`
closes it without touching the connection's probe.

```
switchPreview = the exit a cost view shows while switching (connected), else null
probeTarget   = switchPreview !== null && switchPreview !== liveId -> switchPreview
                live                                               -> null
                                                                   -> effectiveActive
```

- `probeTarget` set and no probe on it in `status.probes` → `probe(target)`.
- `probeTarget` null, `live`, and a probe on an exit that is neither `liveId`
  nor `active` → `unprobe`.
- Either command repeats at most every `PROBE_RETRY_MS` while the status still
  disagrees.

So the cost view of a switch opens the second session on the exit it shows.
Confirming connects: `active` moves to that exit before the status does, so its
probe is not unprobed, and the connection takes it over. Cancelling leaves
`active` on the tunnel's exit, so the preview's probe is a leftover: `unprobe`.
Disconnected, the cost view shows the card's exit, which the probe already
follows. The tray's quit handler disconnects, then issues `unprobe`, so the
worker may idle once nobody reads the results.

**The hovered exit gets its own quick probe.** While the list is open, the exit
the pointer rests on for `HOVER_REST_MS` (a row, or the Auto row's named exit)
is quick-probed whenever it is a sweep candidate (see `candidates` below),
checked on the rest and on every `statusUpdate` until the pointer leaves. So a
missing result is fetched at once and one that goes stale under the pointer is
redone. Beside the sweep's slot, it deduplicates on `quick_probing_since` only.

**A re-check keeps what it refreshes.** While a quick probe runs the daemon sets
`route_health.quick_probing_since` and keeps the previous result in
`quick_probe` and in the score, so re-measuring an exit never blanks its data.

**The list opening starts quick probes, one at a time.** On `listOpened`, cap
the status poll at `STATUS_POLL_FAST_MS` and start the loop; on `listClosed`,
lift the cap and stop issuing. A quick probe in flight when the list closes
finishes on its own and its result is kept.

The loop is a pure scheduler over `statusUpdate`:

```
candidates(now) = ranked
                    .filter(id => id !== activeId && no probe on id)
                    .filter(id => hasRoute(id) && !refused(id))
                    .filter(id => quick_probing_since is null)
                    .filter(id => quick_probe is null
                               || now - quick_probe.checked_at >= QUICK_PROBE_LIST_REPROBE_MS)

inFlight done   = its quick_probe is Checked or Failed with checked_at >= issuedAt
                  || now - issuedAt >= QUICK_PROBE_TIMEOUT_MS
                  || the daemon answered anything but Probing

on each statusUpdate while listOpen:
  if inFlight, not done and not probed -> wait
  else                                 -> inFlight = candidates(now)[0] ?? null; issue it
```

The freshness guard is what makes the loop cycle rather than spin: once every
candidate has a result younger than `QUICK_PROBE_LIST_REPROBE_MS`, `candidates`
is empty until the oldest result ages out, and the next poll picks it up. The
active destination and any exit with a probe are skipped because the probe
already reports on them, and the daemon would refuse anyway. Picking the exit in
flight stops the wait at once: the daemon hands that check's session to the new
probe, and the loop moves on instead of stalling up to `QUICK_PROBE_TIMEOUT_MS`.
Deadlines are truth here too: a lost result is abandoned by the clock, never by
a timer.

### The list's verdict

A row offers Connect or Switch only once a check found nothing that blocks a
connect. Every rung reads the daemon's status; the app keeps no result of its
own.

```
verdict(d) = other_vpns non-empty and not live -> blocked("Other VPN active")
             phase is check_failed               -> blocked("Not responding")
             phase is incompatible               -> blocked("Incompatible server version")
             !isSelectable(d)                    -> blocked(phase label, or "Full")
             !checked(d) && probe on d           -> probing
             !checked(d)                         -> unmeasured
             else                                -> clear
```

`unmeasured` shows Connect or Switch, which selects the exit so its probe judges
it; a quick probe still running on it changes nothing visible. `probing` shows
the button disabled, `blocked` its reason and no button, and `clear` the enabled
button. The list's quick probes walk the exits in `ranked` order. While the
card's exit is not live and its verdict reads "Not responding", a banner names
it as not responding and opens the list to choose a different one. A re-check
keeps the last result, so a row keeps the button its last result allowed. The
main Connect button waits for the card exit's verdict to be `clear`, the same
rule as a row, and a running re-check does not take it away. Its tooltip names
the step still pending: route information, the route, no check yet, or the probe
connecting or reconnecting. It is disabled and neutral while `other_vpns` is
non-empty and nothing is live, since the service refuses that first connect; a
live tunnel still switches.

## Deliberate non-rules

- **A selection never expires.** Only the user ends it (a pick, Auto) or its
  exit disappearing; nothing better, however long it waits, moves it.
- **Auto never switches away from an unscored `active`.** It reacts to the
  candidate only; an unscored `active` counts as score 0, so any scored exit
  beats it, but nothing moves while no exit is scored.
- **Auto never switches to an unchecked exit.** A higher score on path and
  history alone earns a quick probe, not a switch.
- **Live is inert.** It never proposes a better destination, and a live tunnel
  is never torn down automatically — the list is the only way to another
  destination.
- **The model owns no animation.** It publishes state and deadlines; the view
  decides how to show them — the card's ring reads `countdownEndsAt`.
- **Flapping is fixed in the model, never in the order.** If auto switches too
  eagerly, tighten arming (countdown, a dwell) here. The daemon's order stays as
  it is: it also drives cold start and the quick-probe queue.

## Appendix: daemon semantics

What the service does with the target, from `gnosis_vpn-lib`'s `core/mod.rs` at
the pinned rev. Re-check there before relying on it in a review.

- **Target without a connection.** `status.target` (the app's
  `targetDestination`) is set by every accepted connect and cleared by
  Disconnect or by stopping the worker (stop, mode switch). While no runner is
  up, `connection` reads `Connecting` at step `CheckingExit`, or `Disconnected`
  when discovery does not know the exit yet or its route is not allowed; either
  way the service still means to connect. A worker restart after a final
  connection error keeps the target, since root replays it.
- **Connect there only swaps the target.** No tunnel is up, so nothing is torn
  down and the killswitch is untouched. A ready exit connects, a waiting one
  becomes the new target and waits, and a `NotAllowed` exit is refused with the
  old target kept. An `Incompatible` verdict may predate an exit upgrade, so the
  connection's probe checks it again before anything connects.
- **Switching while connected tears down first.** A connect to another exit
  while connected or connecting starts the old connection's teardown, which
  shows in `disconnecting`; the new attempt starts once that teardown closes its
  bridge session.
- **A user connect is never a reconnect.** Every accepted connect clears the
  reconnect state, so `Reconnecting` always means the service retrying on its
  own.
- **"Parked" is app wording.** The app's code calls a target without a
  connection "parked"; the client and the protocol have no such term.
