"""Judgment layer, shadow stage: run the rule table per window and ask Jev in the background.

judge() is synchronous and only changes the session state. observe() also records the window and, when
an experiment arm is on, schedules the Jev stages as a background task, so the /features response never
waits for Jev; the answers are attached to the window's record as they arrive (jev_deadline:
next_segment). Nothing here reaches the screen unless the demonstration switch DECISION_SEND_SUPPORT puts
observe()'s decision in the /features answer (sessions/service.support_answer); Jev answers never do, with one
exception: under JEV_CHOICE_APPLY (with that switch, a client and the state_scores stage) the 3-1 choice is held one
window: the session's next placed window fixes it as Jev chose, when a valid answer came by then, else as the rule
table's default (JP 0-7), and it opens in that window when it is measurable, else in the first measurable one after it.
"""

from __future__ import annotations

import asyncio
import copy
import dataclasses
import json
import logging
import os
import time
import traceback
from collections.abc import Mapping, Sequence
from datetime import datetime, timezone

from app.infrastructure.external.jev_client import JevClient
from app.infrastructure.external.jev_schemas import ChoiceAnswer, JevRequest, NoulAnswer, ScoreAnswer
from app.modules.decision.jev_questions import DEFAULT_STAGES, JevStage, ScoreStage, StageInput, SupportChoiceStage
from app.modules.decision.repository import DecisionRepository
from app.modules.decision.rule_table import apply, choose, decide, react, tick
from app.modules.decision.schemas import (
    CHANGE_EVENT, CHANGED, PILOT_PARAMS, SCREEN_FLOW, STALE, ChangeNote, Decision, DecisionParams, JevRecord,
    PairedVision, SessionState, VisionWindow, WindowInput, WindowRecord,
)
from app.modules.sessions.schemas import FeatureWindowRequest, SceneTag, VisionWindowRequest

logger = logging.getLogger(__name__)


def steps_left(screen: str | None) -> int | None:
    """Screens left before the order ends, from the kiosk screen order; None for a screen not in it."""
    return len(SCREEN_FLOW) - 1 - SCREEN_FLOW.index(screen) if screen in SCREEN_FLOW else None


def window_input(window: FeatureWindowRequest, measurable: bool, situation: dict | None = None,
                 gaze: bool | None = None, previous_screen: str | None = None,
                 between: Sequence[str] = (), options_open: bool | None = None,
                 pause_s: float | None = None, **extra) -> WindowInput:
    """One rule-table line from a /features window.

    The contract's five touch counts fill what they can: presses, misses and backs (this window's own as
    misses_segment and backs_segment; misses_recent and backs_recent are these too unless extra gives the span sums
    DecisionService._input makes of them). The screen id gives the steps
    left and, against the previous window's screen, whether the order moved forward (cart_progress). The pause and
    the options dialog come from the order screen's pilot block under the demonstration switch only
    (sessions/service.interaction_inputs), None otherwise. The vision situation and gaze come from the AI engine
    window paired with it (paired_vision), None without one. extra: the further WindowInput fields the session
    service gives under the switch (cart_items, the scene-signal counts of this window) and the span sums
    DecisionService._input makes of them (fixes_recent, zoom_attempt; misses_recent and backs_recent in both modes);
    None otherwise, so near-miss fixes stay None without the switch.
    """
    touch = window.touch
    # Progress is known only between two screens of the flow: with a screen id outside it (the voice API's
    # "menu_list", a new screen) or no window before, it is None, not "no progress". A window lost in between
    # (menu, then complete) is still a step forward. `between` holds the screens of the windows since
    # previous_screen that were not measurable: as in the vision chain, one step forward anywhere on the way
    # is progress (review, back to the menu unseen, review again).
    known = previous_screen in SCREEN_FLOW and window.screen_id in SCREEN_FLOW
    path = [SCREEN_FLOW.index(s) for s in (previous_screen, *between, window.screen_id) if s in SCREEN_FLOW]
    forward = known and any(later > earlier for earlier, later in zip(path, path[1:]))
    counts = {"misses_recent": touch.miss_tap_count, "backs_recent": touch.back_count, **extra}
    return WindowInput(
        t=window.window_end.timestamp(), measurable=measurable, situation=situation, screen=window.screen_id,
        steps_left=steps_left(window.screen_id), gaze=gaze, pause_s=pause_s, taps_segment=touch.tap_count,
        progress_segment=forward if known else None, options_open=options_open,
        misses_segment=touch.miss_tap_count, backs_segment=touch.back_count, **counts,
    )


def change_events(scene_tags: Sequence[SceneTag]) -> list[str]:
    """The new-customer events of one engine window (2-2): the event ids main_user_changed@<frame> (CHANGE_EVENT) in
    the evidence of its user_changed tag when that tag is true, each once, in order. A true tag without such an item
    gives none and is not an event: without the engine's id the backend cannot tell a new change from the same change
    seen again in the next overlapping window. The engine's user_changed is true only with these events (vision
    situation.user_changed), so only another sender's body is left out this way."""
    ids: list[str] = []
    for tag in scene_tags:
        if tag.name == CHANGED and tag.status is True:
            ids += [e.event_id for e in tag.evidence if e.event_id.startswith(CHANGE_EVENT + "@") and e.event_id not in ids]
    return ids


def recent_signals(own: dict, earlier: Sequence[tuple], t: float, span_s: float, start: float | None = None) -> dict:
    """fixes_recent (4-1), zoom_attempt (2-1), misses_recent and backs_recent (4-2) of the window ending at t: its own
    counts (own: fixes_segment, zoom_attempts_segment from the scene signals; misses_segment, backs_segment from the
    contract's touch counts) summed with those of the earlier windows' input lines (`earlier`: (end, inputs) or (end,
    inputs, start), times in epoch seconds) that ended in (t - span_s, t), span_s = touch_span_s (window-granular: a
    /features window counts whole when its end lies in the span; with the order screen's 1 s windows that is this
    window and the four before it, about (t - 5, t]). A sum is None when this window or any of those lacks the count
    (no block, a malformed one, or null), and all four are None when a window that would count is missing: a missing
    window is not counted as zero (docs/Touch-Interaction-Contract-Proposal.md 6, no zero filling). Missing means that
    a counted window (this one included, its start given as `start`) does not start where the counted window before it
    ended, or that the oldest counted window does not start where the session's last earlier window ended while that
    gap reaches into the span. A window the caller leaves out (one recorded only, late) is missing in the same way. The
    session's first windows have no earlier window, so nothing is missing before them. A window whose start is not
    known (None, or a 2-tuple: a record made without window_start) cannot be checked against the one before it, and
    that pair counts as joined. Times compare as the same instants (exact equality). zoom_attempt is true for a sum of
    one or more."""
    windows = sorted(((item[0], item[1], item[2] if len(item) > 2 else None) for item in earlier), key=lambda w: w[0])
    span = [w for w in windows if t - span_s < w[0] < t]
    counted = span + [(t, own, start)]
    joined = all(later[2] is None or later[2] == before[0] for before, later in zip(counted, counted[1:]))
    previous = [w for w in windows if w[0] <= t - span_s]
    oldest_start = counted[0][2]
    if previous and oldest_start is not None and oldest_start != previous[-1][0] and oldest_start > t - span_s:
        joined = False                       # a window ending inside the span is missing before the oldest counted one

    def total(key: str) -> int | None:
        counts = [own.get(key), *(inputs.get(key) for _, inputs, _ in span)]
        return None if not joined or any(count is None for count in counts) else sum(counts)

    zooms = total("zoom_attempts_segment")
    return {"fixes_recent": total("fixes_segment"), "zoom_attempt": None if zooms is None else zooms >= 1,
            "misses_recent": total("misses_segment"), "backs_recent": total("backs_segment")}


# No source. Window times come from the frontend clock, which may run ahead of or behind the server's by a
# constant amount. The last judged window and the server time it was judged at give the session's timeline;
# a window is on it when its time is within this of where the server time passed puts it. Wide on purpose:
# tests and replays of recorded sessions feed windows faster than real time, and only a plainly wrong time
# (a clock a day off, a clock set mid-session) has to be told apart.
CLOCK_JUMP_S = 600.0


def log_task_failure(task: asyncio.Task) -> None:
    """A background Jev chain that died outside its own handling (a store error) is logged, never raised."""
    if not task.cancelled() and task.exception() is not None:
        logger.error("jev shadow task failed", exc_info=task.exception())


def where(exc: BaseException) -> str:
    """file:line of the innermost frame an exception came from: enough to find a bug in our own code, without
    the exception's message, which may quote the state."""
    frames = traceback.extract_tb(exc.__traceback__)
    ours = [f for f in frames if f"{os.sep}app{os.sep}" in f.filename or "/app/" in f.filename] or frames
    return f"{os.path.basename(ours[-1].filename)}:{ours[-1].lineno}" if ours else "?"


def answers_fit(questions: dict, answers: dict) -> bool:
    """True when every question asked has an answer of its own type, a choice among the options offered."""
    for name, question in questions.items():
        answer = answers.get(name)
        if answer is None or answer.type != question.get("type"):
            return False
        if answer.type == "choice" and answer.choice not in (question.get("criteria") or {}):
            return False
    return True


def moved(state: SessionState, by: float) -> SessionState:
    """The state with every time it holds moved onto the timeline the frontend clock jumped to.

    A scope carries the time its tag or screen visit began, and a withdrawn support is not opened again in
    the same scope: the scopes move too, or the same visit would read as a new one and reopen what was withdrawn.
    """
    def scope(value):
        if value is not None and len(value) == 3 and isinstance(value[2], (int, float)):
            return (value[0], value[1], value[2] + by)
        return value

    state = copy.deepcopy(state)
    if state.tag_since is not None:
        state.tag_since += by
    if state.screen_since is not None:
        state.screen_since += by
    if state.first_press_t is not None:
        state.first_press_t += by
    for item in state.withdrawn:
        item["scope"] = scope(item.get("scope"))
    state.back_highlight_scope = scope(state.back_highlight_scope)
    if state.held is not None:
        held = state.held
        state.held = dataclasses.replace(
            held, shown_t=held.shown_t + by, scope=scope(held.scope),
            decision=dataclasses.replace(held.decision, scope=scope(held.decision.scope)))
    return state


def pairing_after(window: FeatureWindowRequest) -> datetime:
    """The lower bound of a /features window's pairing span (after, end]: start - (end - start), so the span is this
    touch window and one more of its length before it. The one place the bound is made: paired_vision reads the AI
    engine windows that ended in the span, pressed_before the session's earlier touch windows."""
    start, end = window.window_start, window.window_end
    return start - (end - start)


def stale_decision() -> Decision:
    """What judge() returns for a window recorded only (late, or off the session's timeline): nothing changes."""
    return Decision("none", {}, reason="window late or off the session's timeline; recorded only")


def paired_record(vision: PairedVision | None) -> dict | None:
    """What a window record keeps of the AI engine windows it read: the latest one (its times, version), its face and
    its scene tags (no rule of table v0 reads them; the later rows will), and the end of the window the situation came
    from (the same end when the latest gave it)."""
    if vision is None:
        return None
    return {"window_start": vision.window_start, "window_end": vision.window_end, "received_at": vision.received_at,
            "model_version": vision.model_version, "face_seen": vision.face_seen, "scene_tags": vision.scene_tags,
            "situation_window_end": vision.situation_window_end}


def recorded_answer(answer):
    """The validated answer as Jev gave it (docs 5 #6): a noul probability, or the whole choice / score answer."""
    return answer.noul if isinstance(answer, NoulAnswer) else answer.model_dump(mode="json")


def passed_answer(answer):
    """The short form a later stage reads (unchanged since the first shadow runs, so its questions stay the same)."""
    if isinstance(answer, NoulAnswer):
        return answer.noul
    if isinstance(answer, ScoreAnswer):
        return {"score": answer.score, "confidence": answer.confidence}
    return {"choice": answer.choice, "confidence": answer.confidence}


class DecisionService:
    def __init__(self, repository: DecisionRepository, params: DecisionParams = PILOT_PARAMS,
                 jev: JevClient | None = None, stages: Sequence[JevStage] = DEFAULT_STAGES, clock=time.perf_counter,
                 now=time.monotonic, wall=lambda: datetime.now(timezone.utc), choice_apply: bool = False):
        self._repository = repository
        self._params = params
        self._jev = jev
        self._stages = tuple(stages)   # Jev calls in order; each sees the answers before it (stackable)
        self._clock = clock
        self._now = now                # server time passed between windows (monotonic), for the session's timeline
        self._wall = wall              # server UTC kept in the records, beside the frontend's window times
        self._tasks: set[asyncio.Task] = set()
        self._in_flight: dict[str, asyncio.Task] = {}   # one Jev call chain per session at a time
        if self._stages and self._jev is None:
            # An arm set without a key would quietly run as arm A; say so once and mark every window no_client.
            logger.warning("JEV_STAGES=%s but no Jev client (JEV_API_KEY unset): the rule table runs alone",
                           ",".join(self.stage_names))
        # JEV_CHOICE_APPLY (main.py passes it only with DECISION_SEND_SUPPORT): Jev's 3-1 choice is applied. It needs a
        # client and the state_scores stage, whose call carries the rule table's own question; otherwise nothing changes.
        self._choice_apply = choice_apply and self._jev is not None and ScoreStage.name in self.stage_names
        if choice_apply and not self._choice_apply:
            logger.warning("JEV_CHOICE_APPLY needs a Jev client and the state_scores stage: the 3-1 choice stays the rule's")
        if self._choice_apply:
            self._params = dataclasses.replace(params, jev_choice_on=True)
            # The support-choice stage reads the table's candidates with these parameters too (build_stages makes it
            # with PILOT_PARAMS), so with state_scores,support_choice both stages see the same 3-1 options.
            self._stages = tuple(SupportChoiceStage(self._params) if isinstance(stage, SupportChoiceStage) else stage
                                 for stage in self._stages)
        # The 3-1 choice held for Jev is kept per session in the repository (hold_choice), so it expires with the
        # session: {"decision_id", "options" (default first), "choice" and "confidence" (Jev's valid answer once it
        # came), and from the session's next placed window on "support" and "decided_by"}. Opened by observe(), dropped
        # by _resolve_choice.
        self._chosen: dict[str, dict] = {}   # what the opening did, for the record of the window that did it

    @property
    def shadow(self) -> bool:
        """True when Jev is asked (a client and at least one stage); False = the rule table alone."""
        return self._jev is not None and bool(self._stages)

    @property
    def stage_names(self) -> tuple[str, ...]:
        return tuple(stage.name for stage in self._stages)

    def in_flight(self, session_id: str) -> bool:
        return session_id in self._in_flight

    def awaiting(self, session_id: str) -> str | None:
        """The decision id of the session's 3-1 choice held for Jev (JEV_CHOICE_APPLY) until a measurable window opens
        it: the /features answer of the window that opened it sends no support (sessions/service). None when nothing is
        held or the session expired (the hold expires with the session's records)."""
        held = self._repository.held_choice(session_id)
        return held["decision_id"] if held else None

    def _resolve_choice(self, session_id: str, inp: WindowInput) -> None:
        """The held 3-1 choice at the session's placed windows after the one that opened it, whatever their tag is.

        The answer deadline is the next placed window, measurable or not: it fixes the support, Jev's choice when a
        valid answer for that decision came by then, otherwise the rule table's default (the first option). Showing it
        needs a measurable window, that one or a later one: a window that is not measurable keeps only what is already
        shown (rule_table.decide), and the held choice is not shown yet (status awaiting_jev), so nothing new opens
        there."""
        held = self._repository.held_choice(session_id)
        if held is None:
            return
        if "support" not in held:                # the deadline: an answer after it stays a record only
            choice = held.get("choice")
            held["support"] = choice if choice is not None else held["options"][0]
            held["decided_by"] = "jev" if choice is not None else "rule_placeholder"
        if not inp.measurable:
            return
        self._repository.drop_choice(session_id)
        support, by = held["support"], held["decided_by"]
        state = self._repository.state(session_id)
        chosen = choose(state, held["decision_id"], support, inp, by)
        if chosen is not state:                  # still held (a 3-2 wait on the phone path may have replaced it)
            self._repository.save_state(session_id, chosen)
            # confidence: Jev's for its choice; None for the rule table's default (no valid answer by the deadline)
            self._chosen[session_id] = {"decision_id": held["decision_id"], "support": support, "decided_by": by,
                                        "confidence": held.get("confidence")}

    def react(self, session_id: str, reaction: str, decision_id: str | None = None, support: str | None = None) -> bool:
        """The order screen's answer to an ask (sessions/service, under DECISION_SEND_SUPPORT): rule_table.react on the
        session's state, stored at once. Synchronous with no await, like the window path, so it never interleaves with
        a window's judgment. False, with nothing recorded, when decision_id names the held decision but support is not
        that decision's support (the answer is not for the ask it names)."""
        state = self._repository.state(session_id)
        held = state.held
        if decision_id is not None and held is not None and held.decision_id == decision_id and held.support != support:
            return False
        self._repository.save_state(session_id, react(state, reaction, decision_id, support))
        return True

    def change_pending(self, session_id: str) -> bool:
        """Whether the session holds a new-customer event no press or voice input has used yet (2-2)."""
        return bool(self._repository.state(session_id).user_changed_pending)

    def voice_inputs(self, session_id: str, accepted: frozenset[str], use: bool) -> int:
        """How many of the session's accepted voice requests (`accepted`, the voice API's ids) no window has used yet;
        use=True marks them used by this window (sessions/service, under the switch, once the decision showed it used
        them). The used ids live in the session state (SessionState.voice_used), so they expire with it
        (DecisionRepository's retention)."""
        state = self._repository.state(session_id)
        waiting = sorted(set(accepted) - set(state.voice_used))
        if use and waiting:
            state.voice_used.extend(waiting)
            self._repository.save_state(session_id, state)
        return len(waiting)

    def voice_cart(self, session_id: str, accepted: Mapping[str, tuple[datetime, int | None]]) -> int | None:
        """The cart quantity kept with the earliest of the session's voice requests (`accepted`: the voice API's ids,
        each with when it was accepted and the cart quantity then, earliest first; VoiceRepository.request_acceptances)
        that no window has used yet (SessionState.voice_used): the cart that customer found before their own spoken
        order (WindowInput.voice_cart_items, 2-2). None when no such request waits or it was accepted without the
        value."""
        used = set(self._repository.state(session_id).voice_used)
        return next((cart for rid, (_, cart) in accepted.items() if rid not in used), None)

    def retire_previous_voice(self, session_id: str, accepted: Mapping[str, tuple[datetime, int | None]]
                              ) -> tuple[str, ...]:
        """While a new-customer event is pending, the session's voice requests (`accepted`, as voice_cart reads them)
        accepted before that event reached the backend (SessionState.user_changed_at; both times the server's UTC) are
        the previous customer's: they are marked as no longer counted (SessionState.voice_used), so they neither open
        2-2 nor use the event, in this window or any later one, and their kept cart is never the one 2-2 reads. A press
        made before the event does not use it either. Requests accepted at or after that moment are untouched, and so
        is everything when no event is pending. Returns the ids marked here."""
        state = self._repository.state(session_id)
        since = state.user_changed_at
        if not state.user_changed_pending or since is None:
            return ()
        # A tie (one clock tick) is not "before": order unknown, and the change arrives with the new customer there.
        old = tuple(rid for rid, (at, _) in accepted.items() if at < since and rid not in state.voice_used)
        if old:
            state.voice_used.extend(old)
            self._repository.save_state(session_id, state)
        return old

    def add_vision(self, session_id: str, window: VisionWindowRequest, received_at: datetime | None = None
                   ) -> ChangeNote | None:
        """Keep a window the AI engine posted for the session, for the /features windows that read it.

        A window whose user_changed tag is true also gives the session's new-customer events (2-2) right here, by the
        engine's event ids (change_events), when it arrives, not when a /features window pairs it: a window that falls
        in a stretch that is not measurable, or an engine that runs late, cannot lose it. Every id is remembered; a new
        id is an event only when the session's previous received engine window ended at or after the end of the
        first-press touch window (note_user_changed, which gets this window's end and the previous window's end for
        that). Returns what note_user_changed kept (the new ids and why they were only remembered), None when no id
        was new; the session service logs it.
        """
        obs = window.observations
        received_at = received_at or self._wall()
        previous_end = self._repository.add_vision(VisionWindow(
            session_id, window.window_start, window.window_end, window.situation.model_dump(mode="json"),
            obs.gaze, obs.face_seen, [tag.model_dump(mode="json") for tag in obs.scene_tags], window.model_version,
            received_at,
        ))
        changes = change_events(obs.scene_tags)
        if not changes:
            return None
        return self._repository.note_user_changed(
            session_id, changes, window.window_end.timestamp(),
            None if previous_end is None else previous_end.timestamp(), received_at)

    def paired_vision(self, session_id: str, window: FeatureWindowRequest) -> PairedVision | None:
        """The AI engine windows a /features window reads: those of the session that ended inside this touch window
        or the one before it, start - (end - start) < engine window end <= end. The latest of them gives the gaze, the
        face and the scene tags; the situation comes from the latest of them that names a tag, the latest one when
        none does (PairedVision).

        The order screen sends a touch window to the engine first and its /features request after the engine's answer
        (at most one tick of its transport later), and the engine answers after handing on the windows that touch
        window released when it can within its window interval, so the request of the same touch window usually reads
        the engine windows of its own stretch. One that arrives late is read by the next request while it still ends
        inside that request's pairing span. Handing on and reading are best effort: a window whose send ended in a
        failure may or may not have reached the backend, and a window replaced before it was sent or one that arrives
        after the pairing span is read by no request. The bound holds two 1 s segments (this stretch's and the one
        before), all kept: a tag that holds in the earlier one only is not
        lost behind a later `none`. The only tolerance is the touch window's own length; both times are on the kiosk
        PC's clock. The session's engine windows that ended at or before that bound are dropped. Called after place()
        and only for a window it placed: a window recorded only (late, or off the session's timeline) reads no engine
        window and moves no bound, so the next window placed still reads its own stretch. The bound belongs to the
        session's current epoch: a confirmed clock move starts pairing again on the new timeline (pair_vision). None:
        no such window (situation and gaze stay unknown, as without the engine). All windows in the bound are kept on the answer for
        the scene tags (PairedVision.scene_tag_states: true when any of them says true).
        """
        latest, named, inside = self._repository.pair_vision(session_id, pairing_after(window), window.window_end,
                                                             self._repository.state(session_id).epoch)
        return None if latest is None else PairedVision(latest, named, inside)

    def pressed_before(self, session_id: str, window: FeatureWindowRequest) -> bool:
        """Whether an earlier touch window of the session that held a tap or a back ended inside this window's pairing
        span: pairing_after(window) < its end < this window's end. The press evidence over the same span as the engine
        windows paired_vision gives this window (sessions/service.measurable_here, under the demonstration switch).

        The session's own recorded windows on its current timeline only, as the scene-signal sums in _input read
        them: judged windows of the current epoch, not those recorded only (STALE). Their input lines hold the window's
        own taps (taps_segment) and backs (backs_segment; backs_recent is a span sum that would lend an earlier back
        to a window without one), their record time t is their end. Called after place() and before
        observe() records this window: the epoch is the one this window is placed in (a window that confirms a clock
        move has started the new one), and this window is not among the records."""
        after, t = pairing_after(window).timestamp(), window.window_end.timestamp()
        epoch = self._repository.state(session_id).epoch
        return any(w.epoch == epoch and w.jev != STALE and after < w.t < t
                   and ((w.inputs.get("taps_segment") or 0) > 0 or (w.inputs.get("backs_segment") or 0) > 0)
                   for w in self._repository.windows(session_id))

    def _input(self, session_id: str, window: FeatureWindowRequest, measurable: bool, situation, gaze,
               options_open: bool | None = None, pause_s: float | None = None, **extra) -> WindowInput:
        # The previous screen is the last judged window that ended no later than this one: for a late window,
        # the one before it in time, so its comparison row keeps the time order of the screens. Only windows
        # the table could act on count (measurable, a screen of the flow): when the window that crossed to the
        # next screen was not measurable, the next measurable one still shows the step forward and withdraws 4-2.
        # The screens of the windows passed over since then go along, so a step forward they hide is still seen.
        # Times compare within one epoch only. The windows of earlier epochs came before this one whatever their
        # times say, so they stay ahead in the order they arrived: a screen change that falls on the clock move is
        # still seen (menu, clock moved, review), and the screen is not read from an earlier time of the old
        # timeline (review at 3000, clock set back, review at 1006: compared with that review, not with a menu at 1000).
        # The window the clock move was first seen on (the record just before an epoch's first one) was recorded
        # only, but it did come in order: its screen goes along like that of a window that was not measurable, so
        # a step back or forward that fell on it is not lost (review, clock moved on a menu window, review again).
        t = window.window_end.timestamp()
        epoch = self._repository.state(session_id).epoch
        recorded = self._repository.windows(session_id)
        crossed = {id(w) for w, after in zip(recorded, [w.epoch for w in recorded[1:]] + [epoch]) if after > w.epoch}
        windows = [w for w in recorded if w.jev != STALE or id(w) in crossed]
        judged = [w for w in windows if w.epoch < epoch] + [w for w in windows if w.epoch == epoch and w.t <= t]
        # The span sums read the judged windows of this epoch only: their times are on this one timeline (an epoch's
        # first windows, like a session's, have nothing earlier to join). A window recorded only (STALE) is left out,
        # so its stretch counts as missing. The contract's misses and backs of this window go with its scene-signal
        # counts; each window's start is checked against the end of the one before it (recent_signals).
        touch = window.touch
        own = {**extra, "misses_segment": touch.miss_tap_count, "backs_segment": touch.back_count}
        extra = {**extra, **recent_signals(
            own, [(w.t, w.inputs, w.window_start.timestamp() if w.window_start is not None else None)
                  for w in judged if w.epoch == epoch and w.jev != STALE], t, self._params.touch_span_s,
            window.window_start.timestamp())}
        seen = [i for i, w in enumerate(judged) if w.jev != STALE and w.inputs.get("measurable")
                and w.inputs.get("screen") in SCREEN_FLOW]
        if not seen:
            return window_input(window, measurable, situation, gaze, options_open=options_open, pause_s=pause_s,
                                **extra)
        return window_input(window, measurable, situation, gaze, judged[seen[-1]].inputs.get("screen"),
                            [w.inputs.get("screen") for w in judged[seen[-1] + 1:]], options_open, pause_s, **extra)

    def judge(self, session_id: str, window: FeatureWindowRequest, measurable: bool,
              situation: dict | None = None, gaze: bool | None = None) -> Decision:
        """Run the rule table on this window and store the new session state (no record, no Jev)."""
        placed = self._place(session_id, window.window_end.timestamp())
        inp = self._input(session_id, window, measurable, situation, gaze)
        return self._decide(session_id, inp)[0] if placed else stale_decision()

    def place(self, session_id: str, window: FeatureWindowRequest) -> bool:
        """_place ahead of observe(), for a caller that reads the session's timeline before the window is observed: the
        session service in both modes, so only a placed window pairs engine windows (paired_vision) and pressed_before
        reads the epoch this window is placed in. The result goes to observe(placed=...), which then does not place the
        window again: placed once either way."""
        return self._place(session_id, window.window_end.timestamp())

    def _place(self, session_id: str, t: float) -> bool:
        """Whether the window ending at t is judged (True) or recorded only (False). Called once per window.

        Windows are judged in time order. When /features requests overlap and an earlier window's answer from
        ai-engine arrives after a later window was judged, that earlier window must not roll the session back
        (reopen a withdrawn support, undo a screen's progress): it is recorded only.

        A window whose time is off the session's timeline in either direction (a bad request, a clock a day
        off) is recorded only as well: judged, it would lapse an open ask at once or send the session back.
        Only when the next window follows that one, two in a row on another timeline, has the frontend clock
        really moved: a new epoch starts, the times the session holds move with the clock, and that window is
        judged. One wrong time beyond CLOCK_JUMP_S in the middle of a session costs that window's judgment and no
        other's; the span sums of the windows after it are unknown while its stretch lies in the span
        (recent_signals).
        When the session's very first window is the wrong one it is judged (there is nothing to compare it
        with), the next window is the one recorded only, and the one after it starts a new epoch.

        A window recorded only leaves the session's supports and screens as they are and its screen is not
        read, with one exception: the window a clock move was first seen on did come in order, so once the
        move is confirmed its screen and situation tag are taken as those of a window that was not measurable
        (a screen change that fell on it still counts; nothing is opened or withdrawn by it).

        What this cannot tell apart, by choice of a wide band:
          - a wrong time inside the band is judged as it stands: one window 5 min ahead makes the next ones late
            until the clock passes it, and a clock corrected by less than the band does the same (set back
            2 min: about 2 min of windows recorded only; set ahead 5 min: an ask shown 2 s ago lapses);
          - two windows in a row each more than CLOCK_JUMP_S late read as a clock that moved back;
          - a late window more than CLOCK_JUMP_S late and one wrong time look the same, so neither's screen is read.
        A sequence number in the contract would need no timeline, band or epoch for the order of windows
        (docs/Jev-Integration.md 7.1); how long things have been shown would still be read from window times.
        """
        state = self._repository.state(session_id)
        now = self._now()
        if state.last_t is None or state.last_now is None:
            return True
        drift = (t - state.last_t) - (now - state.last_now)
        if abs(drift) <= CLOCK_JUMP_S:
            state.alt_t = state.alt_now = None
            self._repository.save_state(session_id, state)
            # False: a late window, or the same window sent again (an equal end time is not a second window).
            return t > state.last_t
        # A later window that continues the one before it. The same window sent twice is not a second one.
        follows = (state.alt_t is not None and t > state.alt_t
                   and abs((t - state.alt_t) - (now - state.alt_now)) <= CLOCK_JUMP_S)
        if not follows:
            state.alt_t, state.alt_now = t, now
            self._repository.save_state(session_id, state)
            return False                                 # off the timeline: wait for the next window
        crossed_t = state.alt_t
        state = moved(state, drift)                      # how long things have been shown stays the same
        state.epoch, state.alt_t, state.alt_now = state.epoch + 1, None, None
        # The window the move was first seen on came in order after all. Its cues stay unjudged, but the screen
        # it was on is where the session was: taken as a window that was not measurable, so a screen visit that
        # began or ended on it is not merged with the visit before the move.
        recorded = self._repository.windows(session_id)
        if recorded and recorded[-1].jev == STALE and recorded[-1].t == crossed_t:
            crossed = WindowInput(**{**recorded[-1].inputs, "measurable": False})
            state, _ = apply(state, decide(crossed, state, self._params))
        self._repository.save_state(session_id, state)
        return True

    def _decide(self, session_id: str, inp: WindowInput) -> tuple[Decision, SessionState, str | None]:
        """(decision, state before the decision, ask withdrawn for no response) of a window _place let through."""
        self._chosen.pop(session_id, None)                      # a note of an earlier window does not carry over
        self._resolve_choice(session_id, inp)                    # a 3-1 choice held one window opens first
        state = self._repository.state(session_id)
        state, timed_out = tick(state, inp.t, self._params)      # an unanswered ask lapses first
        before = copy.deepcopy(state)
        state, decision = apply(state, decide(inp, state, self._params))
        state.last_t, state.last_now = inp.t, self._now()
        self._repository.save_state(session_id, state)
        return decision, before, timed_out

    def _judge(self, session_id: str, inp: WindowInput) -> tuple[Decision | None, SessionState, str | None]:
        """_place and _decide for a ready input line (tests): (None, state, None) when it is recorded only."""
        if not self._place(session_id, inp.t):
            return None, self._repository.state(session_id), None
        return self._decide(session_id, inp)

    def observe(self, session_id: str, window: FeatureWindowRequest, measurable: bool,
                situation: dict | None = None, gaze: bool | None = None, ai: str | None = None,
                ai_model_version: str | None = None, received_at: datetime | None = None,
                vision: PairedVision | None = None, options_open: bool | None = None,
                pause_s: float | None = None, placed: bool | None = None, send_support: bool | None = None,
                **extra) -> Decision:
        """judge(), record the window, then ask Jev in the background when the arm is on and the window allows.

        One call chain per session at a time: while an answer is still on its way, the next window is recorded
        as skipped rather than asked; the window after it asks again. A window that is late or off the
        session's timeline (_place) is recorded as STALE: no support or screen changes, no Jev call.
        vision is the AI engine windows the situation and gaze came from (paired_vision), kept on the record.
        options_open and pause_s come from the order screen's pilot block under the demonstration switch only, and
        so do the further input fields in extra (window_input). placed: place()'s result when the caller placed the
        window first (the session service); None places it here. send_support: the caller's DECISION_SEND_SUPPORT,
        kept on the record (None for a caller that gives none).
        """
        placed = self._place(session_id, window.window_end.timestamp()) if placed is None else placed
        inp = self._input(session_id, window, measurable, situation, gaze, options_open, pause_s, **extra)
        epoch = self._repository.state(session_id).epoch
        # The windows before this one, of this epoch only (not those from before the frontend clock moved).
        history = self._repository.history(session_id, epoch)
        decision, before, timed_out = self._decide(session_id, inp) if placed else (None, None, None)
        chosen = self._chosen.pop(session_id, None) if placed else None
        # A window whose Jev call cannot be made (the session's previous call is still in flight: skipped_in_flight
        # below) does not wait for an answer that was never asked: the rule table's default shows in this window.
        awaiting = (self._choice_apply and decision is not None and decision.transition in ("open", "replace")
                    and decision.scene == "3-1" and (decision.policy or {}).get("kind") == "choice"
                    and session_id not in self._in_flight)
        if awaiting:
            # The 3-1 choice waits one window for Jev (JP 0-7): this window's answer sends no support, and the decision
            # is not on the screen until _resolve_choice opens it.
            self._repository.hold_choice(session_id, {"decision_id": decision.decision_id,
                                                      "options": list(decision.cues["options"])})
            state = self._repository.state(session_id)
            state.held = dataclasses.replace(state.held, status="awaiting_jev")
            self._repository.save_state(session_id, state)
        if decision is None:
            decision, why = stale_decision(), STALE
        elif not self.shadow:
            why = "no_client" if self._stages else "off"
        elif not measurable:
            why = "not_measurable"
        elif session_id in self._in_flight:
            why = "skipped_in_flight"
        else:
            why = "asked"
        record = WindowRecord(
            session_id, window.window_end, inp.t, dataclasses.asdict(inp),
            {"transition": decision.transition, "support": decision.support, "scene": decision.scene,
             "action": decision.action, "decision_id": decision.decision_id, "reason": decision.reason,
             "tag": decision.meta.get("tag"), "policy": decision.policy,
             # JEV_CHOICE_APPLY only: the window held for Jev, the next window that opened the chosen support (or the
             # default), and every window that shows a support Jev chose
             **({"awaiting_jev": True} if awaiting else {}), **({"jev_choice": chosen} if chosen else {}),
             **({"decided_by": decision.decided_by} if decision.decided_by != "rule_placeholder" else {})},
            self.stage_names, why, self._jev.model if self._jev else None, timed_out, epoch=epoch, ai=ai,
            ai_model_version=ai_model_version, received_at=received_at or self._wall(),
            vision_window=paired_record(vision), send_support=send_support, window_start=window.window_start,
            jev_choice_apply=self._choice_apply,
        )
        self._repository.add_window(record)
        if why == "asked":
            task = asyncio.create_task(self.ask_shadow(session_id, window, inp, decision, before, history, record))
            self._tasks.add(task)
            self._in_flight[session_id] = task
            task.add_done_callback(self._tasks.discard)
            task.add_done_callback(log_task_failure)
            task.add_done_callback(lambda done, sid=session_id: self._in_flight.pop(sid, None))
        return decision

    async def ask_shadow(self, session_id: str, window: FeatureWindowRequest, inp: WindowInput,
                         decision: Decision, state: SessionState | None = None,
                         history: list[dict] | None = None, window_record: WindowRecord | None = None,
                         ) -> list[JevRecord]:
        """The Jev stages in order, one call each; every stage sees the earlier answers. Only records are kept.

        state is the session state the rule table decided on (before the decision was applied), so a stage
        choosing a support sees the same candidates the table had. A stage that gets no answer leaves nothing
        for the next one; the next one still runs and its record names the missing stage. window_record is the
        record observe() made for this window: results go to it alone (a caller without it gets the last record
        that ended at this window's time).
        """
        assert self._jev is not None
        if state is None:
            state = self._repository.state(session_id)
        if window_record is None:
            window_record = self._repository.window_at(session_id, inp.t)

        def mark(stage_name: str, outcome: str, answers: dict | None = None) -> None:
            if window_record is not None:
                self._repository.attach(window_record, stage_name, outcome, answers)

        previous: dict[str, dict] = {}
        missing: list[str] = []
        records = []
        for stage in self._stages:
            questions: dict = {}
            started, reason, response = self._clock(), None, None
            request = None
            try:
                # The whole stage: building the question can fail as well as the call. Either way this stage
                # simply has no answer, the later stages still run and the window keeps its record. Building
                # covers the request too (a stage's wrong shape, a state that does not serialise): our fault,
                # not Jev's. Only the exception's type is logged: its message may quote the state.
                built = stage.build(StageInput(inp, state, decision, window.touch, dict(previous), list(history or [])))
                if built is not None:
                    stage_state, questions = built
                    request = JevRequest(model=self._jev.model, state=stage_state, questions=questions)
                    # The body must be valid JSON as sent (no NaN or infinity), or the call fails as if Jev did.
                    json.dumps(request.model_dump(mode="json"), allow_nan=False)
            except Exception as exc:
                # A shadow call must never surface.
                logger.error("jev shadow %s could not build its question (%s at %s)", stage.name,
                             type(exc).__name__, where(exc))
                built, reason, request = (), "build_error", None   # a request built before the failure is not sent
                # The names of questions built before the request failed stay on the record; nothing else does.
                questions = questions if isinstance(questions, dict) else {}
            if built is None:
                mark(stage.name, "skipped")
                continue
            if request is not None:
                try:
                    response = await self._jev.ask(request)
                except Exception as exc:
                    logger.error("jev shadow %s crashed (%s at %s)", stage.name, type(exc).__name__, where(exc))
                    response = None
                if response is None:
                    reason = "unavailable"
            latency_ms = round((self._clock() - started) * 1000)
            if response is not None and not answers_fit(questions, response.answers):
                # Answers that do not answer what was asked would spoil the record and the next stage's state.
                logger.warning("jev shadow %s answered something else than asked", stage.name)
                reason = "mismatch"
            if reason is not None:
                billed = response if reason == "mismatch" else None
                record = JevRecord(session_id, window.window_end, tuple(questions), self._jev.model, "no_answer",
                                   latency_ms, billed.model if billed else None, {},
                                   billed.usage.model_dump() if billed else None, decision.decision_id, stage.name,
                                   tuple(missing), reason, None if reason == "build_error" else self._wall())
                missing.append(stage.name)
                mark(stage.name, "no_answer")
            else:
                asked = {name: response.answers[name] for name in questions}   # an answer nobody asked for is dropped
                answers = {name: recorded_answer(answer) for name, answer in asked.items()}
                record = JevRecord(session_id, window.window_end, tuple(questions), self._jev.model, "answered",
                                   latency_ms, response.model, answers, response.usage.model_dump(),
                                   decision.decision_id, stage.name, tuple(missing), answered_at=self._wall())
                previous[stage.name] = {name: passed_answer(answer) for name, answer in asked.items()}
                mark(stage.name, "answered", answers)
                self._take_choice(session_id, decision, asked)
            self._repository.add_record(record, window_record)
            records.append(record)
            logger.info("jev shadow %s %s%s: %.40s in %d ms (%d questions)", stage.name, record.outcome,
                        f" ({reason})" if reason else "", record.response_model or "-", latency_ms, len(questions))
        return records

    def _take_choice(self, session_id: str, decision: Decision, asked: dict) -> None:
        """Keep Jev's valid 3-1 choice (answers that fit what was asked) while the decision it answers is still held
        for it. An answer for another decision, one that comes after the next placed window, or one that comes after
        the session expired stays a record only."""
        held = self._repository.held_choice(session_id)
        answer = asked.get("queue_support")
        if (held is not None and "support" not in held and held["decision_id"] == decision.decision_id
                and isinstance(answer, ChoiceAnswer) and answer.choice in held["options"]):
            held["choice"], held["confidence"] = answer.choice, answer.confidence

    async def drain(self) -> None:
        """Wait for background Jev calls (tests, shutdown)."""
        if self._tasks:
            await asyncio.gather(*list(self._tasks), return_exceptions=True)
