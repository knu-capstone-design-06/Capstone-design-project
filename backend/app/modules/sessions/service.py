import logging
from collections.abc import Callable, Mapping
from datetime import datetime, timezone

from pydantic import ValidationError
from starlette.concurrency import run_in_threadpool

from app.infrastructure.external.ai_client import AiEngineClient
from app.infrastructure.external.ai_schemas import AnalyzeRequest
from app.modules.decision.rule_table import execution
from app.modules.decision.schemas import BIG, HIGHLIGHT, LARGE_TEXT, LOWER, VOICE, Decision, WindowInput
from app.modules.decision.service import DecisionService, window_input
from app.modules.ordering.repository import OrderingRepository
from app.modules.sessions.exceptions import ReactionMismatch, SessionCompleted, SessionNotFound
from app.modules.sessions.repository import SessionRepository
from app.modules.sessions.schemas import (
    FeatureWindowRequest, FeatureWindowResponse, InteractionPilot, PilotSettings, PilotVisitIdle, PilotVoiceCommands,
    SceneSignalsPilot,
    SessionCreateResponse, StateScores, SupportDecision, SupportReactionRequest, TouchFeatures, VisionWindowAccepted,
    VisionWindowRequest,
)


logger = logging.getLogger(__name__)

# The transitions after which the decision's support is on the screen (the set Decision.form() reads).
SHOWN = ("open", "replace", "keep")


def support_answer(decision: Decision, now: WindowInput | None = None) -> SupportDecision:
    """The /features answer's support for a rule-table decision (DECISION_SEND_SUPPORT on): Decision.form() and, while
    the decision shows a support, its name, its id and its execution fields. Anything else (none, withdraw, a window
    recorded only) answers the placeholder's preset none.

    The execution fields (steps_left, target_id, message_id) describe the window being answered: a kept decision
    repeats those fixed when it opened, so for keep they come from the rule table's own execution() on `now`, this
    window's input line (a 3-1 notice kept after a back counts the menu's steps left). A kept 4-2 highlight answers the
    target it opened with, one id and one target, in every window: a measurable window in which its target changed
    withdraws it (rule_table._keep_unless_target_changed), and one that is not measurable keeps it with that target.
    An opened or replacing decision already holds this window's. decision_id stays the held decision's. decided_by is
    jev for a 3-1 support Jev chose (JEV_CHOICE_APPLY).
    """
    if decision.transition not in SHOWN or decision.support is None:
        return SupportDecision()
    preset, confirm = decision.form()
    fields = execution(decision.support, now) if decision.transition == "keep" and now is not None \
        else decision.execution
    target = decision.execution.get("target_id") if decision.support == HIGHLIGHT else fields.get("target_id")
    return SupportDecision(preset=preset, requires_confirmation=confirm, decided_by=decision.decided_by,
                           name=decision.support,
                           decision_id=decision.decision_id, steps_left=fields.get("steps_left"),
                           target_id=target, message_id=fields.get("message_id"))


def seen_without_touch(window: FeatureWindowRequest, paired) -> bool:
    """A touch window without taps or backs whose paired AI engine window saw a face: measurable by the team
    placeholder's other basis (ai-engine app/inference/placeholder.py: a tap or back, or vision.face_detected),
    which ai-engine cannot apply to /features windows because they carry no vision value."""
    touch = window.touch
    return paired is not None and paired.face_seen and touch.tap_count == 0 and touch.back_count == 0


def measurable_here(window: FeatureWindowRequest, paired, pressed_before: bool) -> bool:
    """The team placeholder's rule of measurable (ai-engine app/inference/placeholder.py), read in the backend over
    the window's pairing span: a tap or a back in the window, or in an earlier touch window of the session that ended
    inside that span (pressed_before: DecisionService.pressed_before), or a face seen by its paired AI engine windows:
    the latest one or the one the situation came from (both in the bound and read by this window; a tag held in the
    earlier segment while the face was lost in the later one, a full turn toward the companion or the people behind,
    still counts). Press evidence and camera evidence are read over the same span, the one whose engine windows the
    decision reads: a cue that first reaches the touch window after the press's own still meets the press. Used under
    DECISION_SEND_SUPPORT, so the chain does not ride on the /v1/analyze answer (the team paper's figure 1 has no
    backend -> AI engine arrow)."""
    touch = window.touch
    seen = paired is not None and (paired.face_seen or paired.named.face_seen)
    return touch.tap_count > 0 or touch.back_count > 0 or pressed_before or seen


def interaction_inputs(touch: TouchFeatures) -> dict:
    """options_open and pause_s for the rule table from the order screen's pilot block touch.interaction.

    The demonstration mapping, read with DECISION_SEND_SUPPORT only; the team's touch contract decides the final
    definition. options_open as sent. pause_s as docs/Touch-Interaction-Contract-Proposal.md 4.3 proposes (the
    paragraph after its table): since_last_input_excluding_system_busy_ms / 1000, which already leaves out the
    order's loading/saving and voice processing/speaking time; no fallback to the raw since_last_input_ms. One
    exception to the proposal: when the customer made no input in the current screen visit (the page reports
    since_last_input_ms null; it has no press to count from), the pause is the time spent in that visit (visit_pause_s),
    so a customer who reached the review screen by a press of the menu visit and then does nothing still pauses there.
    None while voice_phase is listening or microphone_active is true (the user is speaking, which the corrected value
    does not leave out). {} when the block is absent or malformed: both inputs stay None.
    """
    if touch.interaction is None:
        return {}
    try:
        block = InteractionPilot.model_validate(touch.interaction.model_dump())
    except ValidationError:
        return {}
    since_ms = block.since_last_input_excluding_system_busy_ms
    speaking = block.voice_phase == "listening" or block.microphone_active is True
    pause_s = None if speaking or since_ms is None else since_ms / 1000
    if pause_s is None and not speaking and since_ms is None and block.options_open is not None:
        pause_s = visit_pause_s(touch)
    return {"options_open": block.options_open, "pause_s": pause_s}


def visit_pause_s(touch: TouchFeatures) -> float | None:
    """The pause of a screen visit without input: touch.dwell_ms / 1000, the foreground time since the current screen
    visit began, at the window end (frontend touchLogFeatures.ts: the pilot policy dwellMode 'foreground_visit' (:10)
    sends visitMs (:117, :122), reset to 0 at each screen_enter (:89)). Only when the page reports since_last_input_ms
    as null (no press in this visit; an older block without the key gives nothing), and with the voice and the order
    both known not busy at the window end: the block gives their busy time over this window only, not over the visit,
    so it cannot be taken out as the corrected value takes it out, and a busy kiosk is no customer pause. The caller
    asks only with the options dialog's state known, so this pause never opens the 4-2 that points at nothing (the
    dialog's state unknown). None otherwise (a block whose parts here are malformed included)."""
    try:
        idle = PilotVisitIdle.model_validate(touch.interaction.model_dump())
    except ValidationError:
        return None
    if "since_last_input_ms" not in idle.model_fields_set or idle.since_last_input_ms is not None:
        return None
    if idle.voice_busy is not False or idle.order_busy is not False:
        return None
    return touch.dwell_ms / 1000


# The pilot block's settings as the rule-table supports they are (ui_settings key -> support; voice_enabled -> VOICE).
SETTING_SUPPORTS = {"large_text": LARGE_TEXT, "large_button": BIG, "low_screen": LOWER}


def settings_on(touch: TouchFeatures) -> tuple | None:
    """The supports the customer already has on at the window end, from touch.interaction (PilotSettings), read with
    DECISION_SEND_SUPPORT only: each ui_settings value that is true, and voice ordering when voice_enabled is true.
    The rule table counts them as active (no ask for what the customer has). None when the block is absent or its
    settings are malformed: not known, and the rows behave as without the block."""
    if touch.interaction is None:
        return None
    try:
        block = PilotSettings.model_validate(touch.interaction.model_dump())
    except ValidationError:
        return None
    ui = block.ui_settings
    on = [support for key, support in SETTING_SUPPORTS.items() if ui is not None and getattr(ui, key) is True]
    return (*on, VOICE) if block.voice_enabled is True else tuple(on)


# The utterances the order screen handled itself are counted with the voice API's request ids under this prefix, so
# an id of the screen's can never equal a request id.
VOICE_COMMAND_PREFIX = "page:"


def voice_command_ids(touch: TouchFeatures) -> frozenset[str]:
    """The utterances the order screen handled itself (touch.interaction voice_command_ids, PilotVoiceCommands), read
    with DECISION_SEND_SUPPORT only, as ids beside the voice API's request ids (VOICE_COMMAND_PREFIX). Empty when the
    block or the list is absent or malformed."""
    if touch.interaction is None:
        return frozenset()
    try:
        block = PilotVoiceCommands.model_validate(touch.interaction.model_dump())
    except ValidationError:
        return frozenset()
    return frozenset(VOICE_COMMAND_PREFIX + cid for cid in block.voice_command_ids or ())


def scene_signal_inputs(touch: TouchFeatures) -> dict:
    """fixes_segment, zoom_attempts_segment and can_offer for the rule table from the order screen's block
    touch.scene_signals (SceneSignalsPilot), read with DECISION_SEND_SUPPORT only: this window's two counts and the
    screen's ask gate as sent, null as None. All None when the block is absent, malformed or of another version. The
    decision service sums the counts over the recent span (fixes_recent for 4-1, zoom_attempt for 2-1); the rows 1-1
    and 1-2 read can_offer."""
    block = None
    if touch.scene_signals is not None:
        try:
            block = SceneSignalsPilot.model_validate(touch.scene_signals)
        except ValidationError:
            block = None
    return {"fixes_segment": block.near_miss_fix_count if block else None,
            "zoom_attempts_segment": block.zoom_attempt_count if block else None,
            "can_offer": block.can_offer if block else None}


class SessionService:
    def __init__(self, repository: SessionRepository, ordering: OrderingRepository,
                 decision: DecisionService | None = None, send_support: bool = False,
                 voice_acceptances: Callable[[str, datetime], Mapping[str, tuple[datetime, int | None]]] | None = None):
        self._repository = repository
        self._ordering = ordering
        # The voice API's accepted requests of a session, each with when it was accepted and the cart quantity then
        # (VoiceRepository.request_acceptances), read under the switch: a voice request that no placed, measurable
        # /features window has used yet is the new customer's first action for 2-2 as a press is, and so is an
        # utterance the order screen handled itself (touch.interaction voice_command_ids). The ids such a window has
        # used are kept in the session's decision state (DecisionService.voice_inputs), so they expire with the
        # session's other records. Requests accepted before a pending new-customer event reached the backend are the
        # previous customer's and are no longer counted (DecisionService.retire_previous_voice), and 2-2 reads the cart
        # the customer found before their own spoken order (DecisionService.voice_cart).
        self._voice_acceptances = voice_acceptances
        # Shadow judgment layer: runs beside the response and never changes it (docs/Jev-Integration.md), unless
        # send_support (DECISION_SEND_SUPPORT, the demonstration switch) puts the rule table's decision in support.
        self._decision = decision
        self._send_support = send_support

    def exists(self, session_id: str) -> bool:
        return self._repository.exists(session_id)

    def _cart_items(self, session_id: str) -> int:
        """Items in the session's cart (its total quantity), read the way the ordering service reads the cart (under
        the repository's lock). Synchronous: called through run_in_threadpool, like is_completed."""
        with self._ordering.lock:
            return self._ordering.state(session_id).cart.total_quantity

    def create(self) -> SessionCreateResponse:
        return self._repository.create()

    async def receive_vision(self, session_id: str, window: VisionWindowRequest) -> VisionWindowAccepted:
        """Keep a window the AI engine posted (situation tags, gaze, face) for the /features windows of the session.

        The same refusals as /features: an unknown session, a session whose order is complete. Without a judgment
        layer nothing reads the window, so it is acknowledged and not kept.
        """
        received_at = datetime.now(timezone.utc)
        if not await run_in_threadpool(self._repository.exists, session_id):
            raise SessionNotFound()
        if await run_in_threadpool(self._ordering.is_completed, session_id):
            raise SessionCompleted()
        if self._decision is not None:
            noted = self._decision.add_vision(session_id, window, received_at=received_at)
            if self._send_support and noted is not None:
                # One line per engine window that brought new 2-2 event ids, so a demonstration run shows why 2-2 did or
                # did not open (DecisionRepository.note_user_changed).
                if noted.reason is None:
                    logger.info("new customer event session=%s engine_window_end=%s ids=%s pending", session_id,
                                window.window_end.isoformat(), ",".join(noted.ids))
                else:
                    logger.info("new customer event session=%s engine_window_end=%s ids=%s remembered only: %s",
                                session_id, window.window_end.isoformat(), ",".join(noted.ids), noted.reason)
        return VisionWindowAccepted()

    async def react(self, session_id: str, reaction: SupportReactionRequest) -> None:
        """The order screen's answer to an ask (accept, refuse, revert, answered) to the rule table's react(), under
        DECISION_SEND_SUPPORT only: without the switch (or without a judgment layer) nothing is read or done. The same
        refusals as /features: an unknown session, a session whose order is complete. A decision no longer held is no
        error (rule_table.react); a decision_id that names the held decision with another support is
        (ReactionMismatch), and nothing is recorded."""
        if not self._send_support or self._decision is None:
            return
        if not await run_in_threadpool(self._repository.exists, session_id):
            raise SessionNotFound()
        if await run_in_threadpool(self._ordering.is_completed, session_id):
            raise SessionCompleted()
        if not self._decision.react(session_id, reaction.reaction, reaction.decision_id, reaction.support):
            raise ReactionMismatch()

    async def analyze(
        self, session_id: str, window: FeatureWindowRequest, ai: AiEngineClient
    ) -> FeatureWindowResponse:
        received_at = datetime.now(timezone.utc)   # kept with the window record: before the ai-engine round trip
        if not await run_in_threadpool(self._repository.exists, session_id):
            raise SessionNotFound()
        if await run_in_threadpool(self._ordering.is_completed, session_id):
            raise SessionCompleted()
        request = AnalyzeRequest(
            session_id=session_id,
            **window.model_dump(exclude_unset=True, exclude={"touch": {"interaction"}}),
        )
        result = await ai.analyze(request)
        # An order may complete while the AI request is in flight.
        if await run_in_threadpool(self._ordering.is_completed, session_id):
            raise SessionCompleted()
        # The scores are checked before the judgment layer sees the window, so both read it the same way: scores
        # the response rejects (ai_available=false) make the table record a window that was not measurable.
        valid, states = result is not None, None
        if result is not None and result.measurable:
            try:
                states = StateScores.model_validate(result.states)
            except ValidationError:
                valid = False
        decision = now = None
        held_for_jev = False
        if self._decision is not None:
            ai = ("unavailable" if result is None else "invalid_scores" if not valid
                  else "ok" if result.measurable else "unmeasurable")
            try:
                # The pilot blocks' inputs (options_open, pause_s, the scene-signal counts and gate, the settings that
                # are on) only under the demonstration switch: with it off they stay None, as for a body without the
                # blocks. This holds for these inputs only: what the switch does not gate (the measurable rule below,
                # the span sums of DecisionService._input, the paired engine window's situation and gaze) changes the
                # switch-off record too, against the backend before the AI engine windows were paired.
                pilot = {**interaction_inputs(window.touch), **scene_signal_inputs(window.touch),
                         "supports_on": settings_on(window.touch)} if self._send_support else {}
                if self._send_support:
                    # The session's own cart (no new field in the window), read in every window: 2-2 reads it on a
                    # window with a press or a voice input, 4-2 on the plain menu needs it in a window without a
                    # press (a pause) to point at [주문 확인], and a 3-1 notice is withdrawn once it has grown.
                    pilot["cart_items"] = await run_in_threadpool(self._cart_items, session_id)
                # Placed first, with no await before observe(), so the engine windows and the earlier presses are read
                # on the timeline this window is placed on (a window that confirms a clock move has started the new
                # epoch). A window recorded only (late, or off the timeline) pairs nothing and moves no pairing bound.
                placed = self._decision.place(session_id, window)
                # The AI engine's window for this stretch or the one before: its situation and gaze go to the table.
                paired = self._decision.paired_vision(session_id, window) if placed else None
                if self._send_support:
                    # Whatever /v1/analyze returned (down, slow, invalid): a tap or a back in this window or in an
                    # earlier one inside its pairing span, or the face.
                    measurable = measurable_here(window, paired, self._decision.pressed_before(session_id, window))
                else:
                    measurable = valid and (result.measurable or seen_without_touch(window, paired))
                voice_ids, change_waits = None, False
                commands = voice_command_ids(window.touch) if self._send_support else frozenset()
                if self._send_support and (self._voice_acceptances is not None or commands):
                    # The session's voice requests the server accepted, and the utterances the order screen handled
                    # itself without one, that no window has used yet: counted here and used up after the decision
                    # below (no await between the read and the update). A window reads only the requests accepted at
                    # or before its own request arrived (received_at, taken before any await; the voice repository's
                    # accepted_at, both the server's UTC wall clock): a window that waited in analysis cannot use an
                    # utterance made after it arrived, which may belong to a customer whose change event has not
                    # reached the backend yet. The screen's own ids need no time: they come in this window's body.
                    accepted = (self._voice_acceptances(session_id, received_at) if self._voice_acceptances is not None
                                else {})
                    # First the requests accepted before a pending new-customer event reached the backend: the
                    # previous customer's, no longer counted from here on, so neither count below includes them.
                    self._decision.retire_previous_voice(session_id, accepted)
                    voice_ids = frozenset(accepted) | commands      # one read gives the ids and their carts
                    pilot["voice_inputs"] = self._decision.voice_inputs(session_id, voice_ids, use=False)
                    if self._voice_acceptances is not None:
                        # The cart when the earliest of those requests was accepted, read by the same bound.
                        pilot["voice_cart_items"] = self._decision.voice_cart(session_id, accepted)
                    change_waits = self._decision.change_pending(session_id)
                situation = paired.situation if paired is not None else None
                if self._send_support and paired is not None:
                    # The scene tags of every engine window in the bound, for the scene rows (true when any says true).
                    situation = {**situation, "tags": paired.scene_tag_states()}
                decision = self._decision.observe(
                    session_id, window, measurable=measurable, ai=ai, situation=situation,
                    gaze=paired.gaze if paired is not None else None,
                    ai_model_version=result.model_version if result is not None else None,
                    received_at=received_at, vision=paired, placed=placed, send_support=self._send_support, **pilot)
                if voice_ids is not None and placed and measurable and pilot["voice_inputs"]:
                    # Only a placed, measurable window uses a voice input (2-2 reads one there only); a window that is
                    # not measurable or is recorded only (late, off the timeline) leaves it for the next one. Such a
                    # window uses it unless its decision left a pending new-customer event for later (a held ask kept
                    # 2-2 shut, or the window only withdrew something): then the input waits with the event. With no
                    # event pending it is used here, as a press is, so it cannot open 2-2 for a later customer.
                    if not (change_waits and "user_changed_used" not in decision.meta):
                        self._decision.voice_inputs(session_id, voice_ids, use=True)
                if self._send_support:
                    # JEV_CHOICE_APPLY: the window that opened the 3-1 choice waits for Jev and sends no support.
                    held_for_jev = decision.decision_id is not None \
                        and self._decision.awaiting(session_id) == decision.decision_id
                    # This window's input line for the answer's execution fields (what execution() reads: the
                    # screen, its steps left and the options dialog).
                    now = window_input(window, measurable, **pilot)
                    # One line per window, so a demonstration run can be read afterwards.
                    # The situation's own engine window is named too when it is not the latest one (the gaze's).
                    situation_from = "" if paired is None or paired.situation_window_end == paired.window_end \
                        else f" situation_window_end={paired.situation_window_end.isoformat()}"
                    jev_note = " awaiting_jev=true" if held_for_jev else \
                        " decided_by=jev" if decision.decided_by == "jev" else ""
                    logger.info("decision window session=%s window_end=%s transition=%s support=%s scene=%s "
                                "measurable=%s engine_window_end=%s situation=%s%s%s", session_id,
                                window.window_end.isoformat(), decision.transition, decision.support, decision.scene,
                                measurable, paired.window_end.isoformat() if paired is not None else None,
                                paired.situation.get("name") if paired is not None else None, situation_from, jev_note)
            except Exception:
                # The judgment layer is in shadow mode: a failure there must not touch the response.
                logger.exception("decision layer failed; response unchanged")
        # The rule table's result as it stands: the answer never waits for Jev, whose answers stay records only (but
        # the JEV_CHOICE_APPLY 3-1 choice, which the next window's answer carries). Under
        # the switch it is answered whenever the decision layer ran, ai_available false included (ai_available keeps
        # its meaning: whether the /v1/analyze analysis answered); with the switch off, preset none as before.
        support = support_answer(decision, now) if self._send_support and decision is not None and not held_for_jev \
            else SupportDecision()
        if not valid:
            return FeatureWindowResponse(session_id=session_id, ai_available=False, support=support)
        return FeatureWindowResponse(
            session_id=session_id, ai_available=True,
            states=states, model_version=result.model_version, support=support,
        )
