"""The rows of scenes 1-1, 1-2, 2-1 and 2-2, 3-2's phone path and the scene tags they read (rule table, decision
service)."""

import unittest
from dataclasses import replace
from datetime import datetime, timedelta, timezone

from app.modules.decision.repository import RETENTION, DecisionRepository
from app.modules.decision.rule_table import apply, decide, react, scene_tag, tick
from app.modules.decision.schemas import (
    AID_USE, APPROACH, AROUND, BIG, BUSY, CHANGED, DELAY, HIGHLIGHT, HOLD_TIMER, LARGE_TEXT, LARGE_VIEW, LOWER,
    NO_FIRST_PRESS, NO_PREVIOUS_WINDOW, NOT_AFTER_PREVIOUS, NOTICE, PHONE, PILOT_PARAMS, PREVIOUS_BEFORE_PRESS, QUEUE, SEATED, SWAP, UNKNOWN,
    VOICE, WAIT, ChangeNote, PairedVision, SessionState, VisionWindow, WindowInput,
)
from app.modules.decision.service import DecisionService, recent_signals
from app.modules.sessions.schemas import FeatureWindowRequest, VisionWindowRequest

T0 = datetime(2026, 11, 26, 10, 0, tzinfo=timezone.utc)
P = PILOT_PARAMS
STEPS = {"menu": 2, "review": 1}


def at(seconds):
    return T0 + timedelta(seconds=seconds)


def line(t, taps=1, screen="menu", tags=None, aid_class=None, at_screen=True, **fields):
    """One measurable input line on a screen of the flow; tags = {scene tag: status} in the situation's `tags`, the
    aid_use item with aid_class as PairedVision.scene_tag_states gives it."""
    def item(name, status):
        state = {"name": name, "status": status, "t": t if status is True else None}
        return {**state, "aid_class": aid_class, "at_screen": at_screen and status is True} if name == AID_USE else state

    situation = None if tags is None else {
        "name": "none", "evidence": [], "confidence": "unknown",
        "tags": [item(name, status) for name, status in tags.items()]}
    return WindowInput(t=t, measurable=True, situation=situation, screen=screen, steps_left=STEPS[screen],
                       taps_segment=taps, **fields)


def play(state, *inputs):
    """tick, decide and apply window by window, as the service does; (state, decisions)."""
    decisions = []
    for inp in inputs:
        state, _ = tick(state, inp.t, P)
        state, decision = apply(state, decide(inp, state, P))
        decisions.append(decision)
    return state, decisions


def opened(decision):
    return decision.support if decision.transition in ("open", "replace") else None


def engine(end_s, **statuses):
    """One engine window (1 s segment) ending end_s after T0 with the given scene tag statuses."""
    tags = [{"name": name, "status": status, "unknown_reason": None, "evidence": []} for name, status in statuses.items()]
    return VisionWindow("s1", at(end_s - 1), at(end_s), {"name": "none", "evidence": [], "confidence": "unknown"},
                        True, True, tags, "test", at(end_s))


def paired(*windows):
    latest = max(windows, key=lambda w: w.window_end)
    return PairedVision(latest, latest, tuple(reversed(windows)))


def states(*windows):
    return {item["name"]: (item["status"], item["t"]) for item in paired(*windows).scene_tag_states()}


class SceneTagStatesTests(unittest.TestCase):
    """Inside the pairing bound a tag is true when any window says true, false when the latest says false, else unknown."""

    def test_a_tag_true_only_in_the_earlier_window_of_the_pair_still_counts(self):
        self.assertEqual(states(engine(3, user_changed=True), engine(4, user_changed=False))[CHANGED],
                         (True, at(3).timestamp()))

    def test_the_freshest_true_window_gives_the_time(self):
        self.assertEqual(states(engine(3, seated_height=True), engine(4, seated_height=True))[SEATED],
                         (True, at(4).timestamp()))

    def test_false_needs_the_latest_window_to_say_false(self):
        self.assertEqual(states(engine(3, aid_use=UNKNOWN), engine(4, aid_use=False))[AID_USE], (False, None))
        self.assertEqual(states(engine(3, aid_use=False), engine(4, aid_use=UNKNOWN))[AID_USE], (UNKNOWN, None))
        self.assertEqual(states(engine(3, aid_use=False), engine(4))[AID_USE], (UNKNOWN, None),
                         "the latest window does not carry it")

    def test_only_the_names_the_table_reads_and_only_those_carried(self):
        self.assertEqual(set(states(engine(4, face_approach=True, phone_use=True, none_seen=True))), {APPROACH, PHONE})

    def test_the_aid_class_comes_from_the_window_that_gave_aid_use_its_true_status(self):
        def aid(end_s, status, cls=None):
            window = engine(end_s, aid_use=status)
            if cls is not None:
                window.scene_tags[0]["evidence"] = [
                    {"event_id": f"aid_head@{end_s}", "obs": "aid_head_median", "value": 0.8, "t": float(end_s)},
                    {"event_id": f"aid_head@{end_s}", "obs": "aid_class", "value": cls, "t": float(end_s)}]
            return window

        def read(*windows):
            return next(i for i in paired(*windows).scene_tag_states() if i["name"] == AID_USE)

        self.assertEqual(read(aid(3, True, "wheelchair"), aid(4, False, "crutch"))["aid_class"], "wheelchair")
        self.assertEqual(read(aid(3, True, "cane"), aid(4, True, "wheelchair"))["aid_class"], "wheelchair",
                         "the freshest true window")
        older = engine(4, aid_use=True)
        older.scene_tags[0]["evidence"] = [{"event_id": "aid_score@4", "obs": "aid_any_median", "value": 0.6, "t": 4.0}]
        self.assertEqual(read(older)["aid_class"], None, "the older reading names no class")
        self.assertEqual(read(aid(4, False, "wheelchair"))["aid_class"], None, "not true: no class")

    def test_without_the_list_of_windows_the_latest_alone_is_read(self):
        latest = engine(4, seated_height=True)
        self.assertEqual(PairedVision(latest, latest).scene_tag_states(),
                         [{"name": SEATED, "status": True, "t": at(4).timestamp()}])


class SceneTagReaderTests(unittest.TestCase):
    def test_only_a_boolean_status_is_read(self):
        def inp(tags):
            return WindowInput(t=0.0, measurable=True, situation={"name": "none", "tags": tags})

        self.assertIs(scene_tag(inp([{"name": SEATED, "status": True, "t": 1.0}]), SEATED), True)
        self.assertIs(scene_tag(inp([{"name": SEATED, "status": False, "t": None}]), SEATED), False)
        self.assertIsNone(scene_tag(inp([{"name": SEATED, "status": UNKNOWN, "t": None}]), SEATED))
        self.assertIsNone(scene_tag(inp([]), SEATED), "absent")
        self.assertIsNone(scene_tag(WindowInput(t=0.0, measurable=True, situation={"name": "none"}), SEATED),
                          "no tags: the switch is off")
        self.assertIsNone(scene_tag(WindowInput(t=0.0, measurable=True), SEATED), "not judged")


def touch_window(start_s, end_s, taps=1, screen="menu"):
    return FeatureWindowRequest.model_validate({
        "screen_id": screen, "window_start": at(start_s).isoformat(), "window_end": at(end_s).isoformat(),
        "touch": {"tap_count": taps, "miss_tap_count": 0, "repeat_tap_count": 0, "back_count": 0, "dwell_ms": 1000}})


def engine_post(end_s, change=None, **statuses):
    """One engine body ending end_s after T0; change = the frame of the main_user_changed event behind its
    user_changed tag (the tag's evidence, one item per observation as the vision chain gives it)."""
    def evidence(name):
        if name != CHANGED or change is None:
            return []
        return [{"event_id": f"main_user_changed@{change}", "obs": obs, "value": value, "t": float(end_s)}
                for obs, value in (("track", 2), ("previous_track", 1), ("previous_settled", True))]

    return VisionWindowRequest.model_validate({
        "window_start": at(end_s - 1).isoformat(), "window_end": at(end_s).isoformat(),
        "situation": {"name": "none", "evidence": [], "confidence": "unknown"},
        "observations": {"gaze": True, "face_seen": True, "scene_tags": [
            {"name": name, "status": status, "evidence": evidence(name)} for name, status in statuses.items()]},
        "model_version": "test"})


A, B = "main_user_changed@40", "main_user_changed@90"   # two changes of customer (the frame each new track starts)


class NewCustomerEventTests(unittest.TestCase):
    """2-2's events: the engine's event ids behind a true user_changed, kept when the engine window ARRIVES. Every id
    is remembered; only an id first received after the session's first press is an event; the next press uses it."""

    def setUp(self):
        self.now = [T0]
        self.repository = DecisionRepository(clock=lambda: self.now[0])
        self.service = DecisionService(self.repository, PILOT_PARAMS, None, stages=())

    def state(self):
        return self.repository.state("s1")

    def press(self, start_s, end_s, cart=None):
        """A /features window with a press; cart = the session cart's items as the session service reads them."""
        return self.service.observe("s1", touch_window(start_s, end_s), measurable=True, cart_items=cart)

    def test_an_event_before_the_first_press_does_not_count(self):
        self.service.observe("s1", touch_window(0, 2, taps=0), measurable=True)
        self.service.add_vision("s1", engine_post(1))                                # the window before, delivered
        noted = self.service.add_vision("s1", engine_post(2, change=40, user_changed=True))
        self.assertEqual(noted, ChangeNote((A,), NO_FIRST_PRESS))
        state = self.state()
        self.assertEqual((state.first_press, state.user_changed_seen, state.user_changed_pending), (False, [A], []))

    def test_after_the_first_press_the_event_waits_for_the_next_press_and_is_used_by_it(self):
        self.press(0, 2)
        self.assertTrue(self.state().first_press)
        self.service.add_vision("s1", engine_post(2))                                # the segment before, delivered
        self.service.add_vision("s1", engine_post(3, change=40, user_changed=True))
        self.service.add_vision("s1", engine_post(4, user_changed=False))
        self.assertEqual(self.state().user_changed_pending, [A], "kept on arrival, a later false aside")
        self.service.observe("s1", touch_window(2, 4, taps=0), measurable=False)
        self.assertEqual(self.state().user_changed_pending, [A], "a window without a press keeps it")
        self.press(4, 6)
        self.assertEqual(self.state().user_changed_pending, [], "the first press after it uses it, row or not")

    def test_after_a_customer_who_only_spoke_the_event_counts_and_the_next_press_gets_the_question(self):
        # The start screen can go down by itself for 1-1, so a session may have voice inputs and no press.
        self.service.observe("s1", touch_window(0, 2, taps=0), measurable=True, voice_inputs=1, cart_items=0)
        self.assertEqual((self.state().first_press, self.state().first_press_t), (False, at(2).timestamp()))
        self.service.observe("s1", touch_window(2, 4, taps=0), measurable=True, voice_inputs=1, cart_items=1)
        self.assertEqual(self.state().first_press_t, at(2).timestamp(), "the first voice input only")
        self.service.add_vision("s1", engine_post(4))
        self.assertEqual(self.service.add_vision("s1", engine_post(5, change=40, user_changed=True)), ChangeNote((A,), None))
        decision = self.press(4, 6, cart=1)
        self.assertEqual((decision.transition, decision.support, self.state().user_changed_pending), ("open", SWAP, []))
        self.assertTrue(self.state().first_press)

    def test_a_customer_who_only_speaks_gets_no_dialog_that_needs_a_touch(self):
        # The engine may name a change for the same person; the 2-2 dialog switches voice ordering off and needs a press.
        self.service.observe("s1", touch_window(0, 2, taps=0), measurable=True, voice_inputs=1, cart_items=0)
        self.service.add_vision("s1", engine_post(3))
        self.service.add_vision("s1", engine_post(4, change=40, user_changed=True))
        self.assertEqual(self.state().user_changed_pending, [A])
        decision = self.service.observe("s1", touch_window(2, 5, taps=0), measurable=True, voice_inputs=1, cart_items=1)
        self.assertNotEqual(decision.support, SWAP)
        self.assertEqual(self.state().user_changed_pending, [], "the utterance uses the event")

    def test_while_nobody_has_used_the_session_a_change_of_person_lets_1_1_be_asked_again(self):
        def lapsed():
            state = self.repository.state("s1")
            return [w["support"] for w in state.withdrawn], state.wheelchair_seen

        self.service.add_vision("s1", engine_post(1))
        self.repository.save_state("s1", replace(self.state(), wheelchair_seen=True, withdrawn=[
            {"support": VOICE, "scope": ("session",), "reason": "no_response", "replaced_by": None}]))
        self.service.add_vision("s1", engine_post(2))
        self.assertEqual(lapsed(), ([VOICE], True), "the same person: not asked again")
        self.service.add_vision("s1", engine_post(3, change=40, user_changed=True))
        self.assertEqual(lapsed(), ([], False), "another person: asked again")

    def test_once_the_session_is_used_a_change_of_person_clears_nothing(self):
        self.press(0, 2)
        self.repository.save_state("s1", replace(self.state(), wheelchair_seen=True, withdrawn=[
            {"support": VOICE, "scope": ("session",), "reason": "no_response", "replaced_by": None}]))
        self.service.add_vision("s1", engine_post(3))
        self.service.add_vision("s1", engine_post(4, change=40, user_changed=True))
        state = self.state()
        self.assertEqual(([w["support"] for w in state.withdrawn], state.wheelchair_seen), ([VOICE], True))

    def test_an_event_before_the_first_voice_input_does_not_count(self):
        self.service.add_vision("s1", engine_post(1))
        self.service.add_vision("s1", engine_post(2, change=40, user_changed=True))
        self.service.observe("s1", touch_window(0, 3, taps=0), measurable=True, voice_inputs=1, cart_items=0)
        self.assertEqual((self.state().user_changed_seen, self.state().user_changed_pending), ([A], []))

    def test_the_server_time_the_event_reached_the_backend_is_kept_when_it_becomes_pending(self):
        self.service.add_vision("s1", engine_post(1, change=90, user_changed=True), received_at=at(100))
        self.assertIsNone(self.state().user_changed_at, "only remembered (no first press): no moment kept")
        self.press(0, 2)
        self.service.add_vision("s1", engine_post(2), received_at=at(101))
        self.service.add_vision("s1", engine_post(3, change=40, user_changed=True), received_at=at(102))
        self.service.add_vision("s1", engine_post(4, change=40, user_changed=True), received_at=at(103))
        self.assertEqual((self.state().user_changed_pending, self.state().user_changed_at), ([A], at(102)),
                         "the window that made it pending, not the later one with the same id")
        self.service.add_vision("s1", engine_post(5, change=120, user_changed=True), received_at=at(105))
        self.assertEqual((self.state().user_changed_pending, self.state().user_changed_at),
                         ([A, "main_user_changed@120"], at(105)), "two events pending: the later one's arrival")

    def test_one_change_true_in_three_windows_around_the_first_press_is_no_event(self):
        # The situation window (3 s) moves by 1 s: one change is true in about three windows, with the same event id.
        self.service.add_vision("s1", engine_post(1, change=40, user_changed=True))   # before any /features window
        self.press(0, 2)                                                            # the newcomer's first press
        for end_s in (2, 3):                                                        # the same change, later windows
            self.service.add_vision("s1", engine_post(end_s, change=40, user_changed=True))
        self.assertEqual((self.state().user_changed_seen, self.state().user_changed_pending), ([A], []))
        self.assertEqual(self.press(2, 4, cart=1).transition, "none", "his own item in the cart: no 2-2 for him")

    def test_an_answered_question_is_not_opened_again_by_the_later_windows_of_its_change(self):
        self.press(0, 2)
        self.service.add_vision("s1", engine_post(2))                                # the segment before, delivered
        self.service.add_vision("s1", engine_post(3, change=40, user_changed=True))
        asked = self.press(2, 4, cart=1)
        self.assertEqual((asked.transition, asked.support, asked.scope), ("open", SWAP, ("swap", A)))
        for end_s in (4, 5):                                                        # the same change, later windows
            self.service.add_vision("s1", engine_post(end_s, change=40, user_changed=True))
        self.assertEqual(self.state().user_changed_pending, [], "the same id is no new event")
        self.assertEqual(self.press(4, 6, cart=1).transition, "keep", "the customer answers on the dialog")
        lapse = 4 + P.no_response_s
        after = [self.press(s, s + 2, cart=1) for s in (lapse, lapse + 2)]
        self.assertEqual([d.transition for d in after], ["none", "none"], "no second dialog after the ask lapsed")

    def test_two_changes_after_the_first_press_are_two_events(self):
        self.press(0, 2)
        self.service.add_vision("s1", engine_post(2))                                # the segment before, delivered
        self.service.add_vision("s1", engine_post(3, change=40, user_changed=True))
        first = self.press(2, 4, cart=1)
        lapse = 4 + P.no_response_s
        self.assertEqual(self.press(lapse, lapse + 2, cart=1).transition, "none", "the first ask lapsed")
        self.service.add_vision("s1", engine_post(lapse + 2))                        # the segment before, delivered
        self.service.add_vision("s1", engine_post(lapse + 3, change=90, user_changed=True))
        second = self.press(lapse + 2, lapse + 4, cart=1)
        self.assertEqual([(d.transition, d.support, d.scope) for d in (first, second)],
                         [("open", SWAP, ("swap", A)), ("open", SWAP, ("swap", B))])

    def test_two_events_before_one_press_are_both_used_by_it(self):
        self.press(0, 2)
        self.service.add_vision("s1", engine_post(2))                                # the segment before, delivered
        self.service.add_vision("s1", engine_post(3, change=40, user_changed=True))
        self.service.add_vision("s1", engine_post(4, change=90, user_changed=True))
        self.assertEqual(self.state().user_changed_pending, [A, B], "in the order they arrived")
        asked = self.press(4, 6, cart=1)
        self.assertEqual((asked.scope, asked.cues[CHANGED], self.state().user_changed_pending),
                         (("swap", B), [A, B], []), "one question; the scope names the id received last")

    def test_a_change_inside_the_first_press_window_posted_after_it_was_judged_is_no_event(self):
        self.service.add_vision("s1", engine_post(1))                                # segment (0, 1], delivered
        self.press(0, 2)                                                            # the first press, window W = (0, 2]
        self.assertEqual(self.state().first_press_t, at(2).timestamp())
        self.service.add_vision("s1", engine_post(2, change=40, user_changed=True))   # segment (1, 2]: starts inside W
        self.assertEqual((self.state().user_changed_seen, self.state().user_changed_pending), ([A], []),
                         "remembered only: the change may have come before the press")
        self.service.add_vision("s1", engine_post(3, change=40, user_changed=True))   # the same id, a later window
        self.assertEqual(self.state().user_changed_pending, [], "a later window of a remembered id changes nothing")
        self.assertEqual(self.press(2, 4, cart=1).transition, "none", "no 2-2 over the newcomer's own cart")

    def test_a_change_in_a_window_starting_at_or_after_the_first_press_window_end_opens_2_2_once(self):
        for start_s in (2, 5):                                                      # exactly at W's end, and later
            with self.subTest(start_s=start_s):
                self.setUp()
                self.press(0, 2)
                self.service.add_vision("s1", engine_post(start_s))                  # the segment before, delivered
                self.service.add_vision("s1", engine_post(start_s + 1, change=40, user_changed=True))
                self.assertEqual(self.state().user_changed_pending, [A])
                end = start_s + 2
                decisions = [self.press(end, end + 2, cart=1), self.press(end + 2, end + 4, cart=1)]
                self.assertEqual([(d.transition, d.support) for d in decisions], [("open", SWAP), ("keep", SWAP)])

    def test_the_first_press_end_moves_with_the_order_screens_clock(self):
        from app.modules.decision.service import moved
        state = SessionState(first_press=True, first_press_t=2.0, tag_since=1.0)
        self.assertEqual((moved(state, 100.0).first_press_t, moved(state, 100.0).tag_since), (102.0, 101.0))

    def test_an_id_brought_by_a_window_after_a_lost_one_is_only_remembered(self):
        # The change at 1.5 s, inside the first-press window (0, 2]; the segment (1, 2] that held it is lost, so (2, 3]
        # is the first window the backend receives with the id: it starts at the first-press window's end, but a whole
        # segment is missing before it.
        self.service.add_vision("s1", engine_post(1))                                # segment (0, 1], delivered
        self.press(0, 2)
        noted = self.service.add_vision("s1", engine_post(3, change=40, user_changed=True))   # (2, 3]; (1, 2] lost
        self.assertEqual(noted, ChangeNote((A,), PREVIOUS_BEFORE_PRESS), "the previous window ended at 1, before 2")
        self.assertEqual((self.state().user_changed_seen, self.state().user_changed_pending), ([A], []))
        self.assertEqual(self.press(2, 4, cart=1).transition, "none", "no 2-2 over the newcomer's own cart")

    def test_an_id_after_a_delivered_window_without_it_is_an_event(self):
        self.service.add_vision("s1", engine_post(1))
        self.press(0, 2)
        self.service.add_vision("s1", engine_post(2, user_changed=False))           # (1, 2] delivered, no change in it
        self.service.add_vision("s1", engine_post(3, change=40, user_changed=True))   # (2, 3] brings the id
        self.assertEqual(self.state().user_changed_pending, [A])
        self.assertEqual(self.press(2, 4, cart=1).support, SWAP)

    def test_an_id_in_the_sessions_first_engine_window_is_only_remembered(self):
        self.press(0, 2)
        noted = self.service.add_vision("s1", engine_post(5, change=40, user_changed=True))   # no engine window before
        self.assertEqual(noted, ChangeNote((A,), NO_PREVIOUS_WINDOW))
        self.assertEqual((self.state().user_changed_seen, self.state().user_changed_pending), ([A], []))
        self.service.add_vision("s1", engine_post(6, change=40, user_changed=True))   # the same id, a following window
        self.assertEqual(self.state().user_changed_pending, [], "a remembered id stays remembered")

    def test_a_window_lost_after_the_first_press_window_does_not_hide_a_real_change(self):
        self.press(0, 2)                                                            # first press, window (0, 2]
        self.service.add_vision("s1", engine_post(2))                                # (1, 2] delivered: ends at 2
        noted = self.service.add_vision("s1", engine_post(4, change=40, user_changed=True))   # (2, 3] lost
        self.assertEqual(noted, ChangeNote((A,), None))
        self.assertEqual(self.state().user_changed_pending, [A])
        self.assertEqual(self.press(4, 6, cart=1).support, SWAP)

    def test_a_previous_window_ending_inside_the_first_press_window_keeps_a_later_id_remembered_only(self):
        self.service.add_vision("s1", engine_post(1))                                # (0, 1] delivered: ends at 1
        self.press(0, 2)                                                            # first press, window (0, 2]
        noted = self.service.add_vision("s1", engine_post(4, change=40, user_changed=True))   # (1, 2], (2, 3] lost
        self.assertEqual(noted, ChangeNote((A,), PREVIOUS_BEFORE_PRESS), "the change may lie inside (1, 2]")
        self.assertEqual(self.press(4, 6, cart=1).transition, "none")

    def test_the_boundary_is_the_previous_windows_end_at_or_after_the_first_press_end(self):
        # The runner's clock offset moves a few ms between releases: the previous window's end lies a few ms around the
        # whole second. 1.994 < 2.0: only remembered; 2.006 >= 2.0: pending; exactly 2.0: pending.
        for previous_end, reason in ((1.994, PREVIOUS_BEFORE_PRESS), (2.006, None), (2.0, None)):
            with self.subTest(previous_end=previous_end):
                self.setUp()
                self.press(0, 2)
                self.service.add_vision("s1", engine_post(previous_end))
                noted = self.service.add_vision("s1", engine_post(previous_end + 1, change=40, user_changed=True))
                self.assertEqual(noted, ChangeNote((A,), reason))
                self.assertEqual(self.state().user_changed_pending, [] if reason else [A])

    def test_a_window_that_does_not_end_after_the_previous_one_keeps_its_id_remembered_only(self):
        self.press(0, 2)
        self.service.add_vision("s1", engine_post(4))
        noted = self.service.add_vision("s1", engine_post(4, change=40, user_changed=True))   # the same end again
        self.assertEqual(noted, ChangeNote((A,), NOT_AFTER_PREVIOUS))

    def test_a_true_tag_without_the_engines_event_id_is_no_event(self):
        self.press(0, 2)
        self.service.add_vision("s1", engine_post(3, user_changed=True))
        self.assertEqual((self.state().user_changed_seen, self.state().user_changed_pending), ([], []))

    def test_an_event_before_any_features_window_is_kept_and_an_engine_post_does_not_refresh_the_idle_time(self):
        self.service.add_vision("s2", engine_post(1, change=40, user_changed=True))   # no /features window of s2 yet
        self.service.observe("s2", touch_window(0, 2), measurable=True)
        self.service.add_vision("s2", engine_post(2, change=40, user_changed=True))
        self.assertEqual(self.repository.state("s2").user_changed_pending, [], "seen before the first press")
        self.service.observe("s1", touch_window(0, 2), measurable=True)
        self.now[0] = T0 + RETENTION
        self.service.add_vision("s1", engine_post(3, change=90, user_changed=True))
        self.now[0] = T0 + RETENTION + timedelta(seconds=1)
        self.assertEqual(self.repository.windows("s1"), [], "the session expired from its last /features window")


class StartAskTests(unittest.TestCase):
    """1-2 lower_screen and 1-1 voice_order: asks, once per session; 1-2 after the session's first press, 1-1 also
    without one, unless seated height holds too (then 1-2 first, after the press)."""

    def test_1_2_opens_on_seated_height_after_a_press_and_not_without(self):
        _, (none,) = play(SessionState(), line(10, taps=0, tags={SEATED: True}))
        self.assertIsNone(opened(none), "no press in the session yet")
        for status in (False, UNKNOWN):
            with self.subTest(status):
                _, (none,) = play(SessionState(), line(10, tags={SEATED: status}))
                self.assertIsNone(opened(none))
        _, (asked,) = play(SessionState(), line(10, tags={SEATED: True}))
        self.assertEqual((asked.transition, asked.support, asked.scene, asked.action, asked.rank, asked.scope),
                         ("open", LOWER, "1-2", "propose", 1, ("session",)))
        self.assertEqual(asked.form(), ("none", True))
        self.assertIsNone(asked.jev_request)

    def test_an_earlier_press_counts_for_a_later_window_without_one(self):
        state, (none, asked) = play(SessionState(), line(10), line(12, taps=0, tags={SEATED: True}))
        self.assertEqual((opened(none), opened(asked)), (None, LOWER))

    def test_1_1_opens_on_aid_use_on_the_menu_only(self):
        _, (none,) = play(SessionState(), line(10, screen="review", tags={AID_USE: True}))
        self.assertIsNone(opened(none), "voice ordering exists on the menu screen only")
        _, (asked,) = play(SessionState(), line(10, tags={AID_USE: True}))
        self.assertEqual((asked.support, asked.scene, asked.action, asked.scope, asked.form()),
                         (VOICE, "1-1", "propose", ("session",), ("none", True)))
        _, (none,) = play(SessionState(), line(10, tags={AID_USE: False}))
        self.assertIsNone(opened(none))

    def test_1_1_opens_without_a_press_on_a_stick_class_while_the_screen_can_show_it(self):
        # A customer with a crutch or a cane may not be able to touch the screen.
        for cls in ("crutch", "cane", "walker"):
            for seated in (False, UNKNOWN):
                with self.subTest(cls=cls, seated=seated):
                    state, (asked,) = play(SessionState(), line(10, taps=0, tags={SEATED: seated, AID_USE: True},
                                                                aid_class=cls, can_offer=True))
                    self.assertEqual((asked.transition, asked.support, asked.scene, asked.scope, asked.form()),
                                     ("open", VOICE, "1-1", ("session",), ("none", True)))
                    self.assertFalse(state.first_press, "the ask is not a press")

    def test_1_1_without_a_press_waits_while_the_screen_cannot_show_it(self):
        tags = {SEATED: False, AID_USE: True}
        _, decisions = play(SessionState(), line(10, taps=0, tags=tags, aid_class="cane", can_offer=False),
                            line(11, taps=0, tags=tags, aid_class="cane", can_offer=False),
                            line(12, taps=0, tags=tags, aid_class="cane", can_offer=True))
        self.assertEqual([opened(d) for d in decisions], [None, None, VOICE])

    def test_1_1_without_a_press_waits_for_the_press_when_the_screen_does_not_send_its_gate(self):
        # Such a screen may have its start screen up, where the ask would lapse unseen; the press says it is down.
        tags = {SEATED: False, AID_USE: True}
        _, decisions = play(SessionState(), line(10, taps=0, tags=tags, aid_class="cane", can_offer=None),
                            line(11, tags=tags, aid_class="cane", can_offer=None))
        self.assertEqual([opened(d) for d in decisions], [None, VOICE])

    def test_a_wheelchair_without_a_press_opens_nothing_and_1_2_waits_for_the_press(self):
        tags = {SEATED: False, AID_USE: True}
        state, (none,) = play(SessionState(), line(10, taps=0, tags=tags, aid_class="wheelchair", can_offer=True))
        self.assertEqual((opened(none), state.wheelchair_seen), (None, True))
        _, (lower,) = play(state, line(12, tags=tags, aid_class="wheelchair"))
        self.assertEqual(opened(lower), LOWER, "the press opens 1-2")

    def test_seated_height_with_a_stick_class_waits_for_the_press_and_asks_1_2_first(self):
        both, lapse = {SEATED: True, AID_USE: True}, 12 + P.no_response_s
        for cls in ("crutch", "cane", "walker"):
            with self.subTest(cls=cls):
                _, decisions = play(SessionState(), line(10, taps=0, tags=both, aid_class=cls, can_offer=True),
                                    line(11, taps=0, tags=both, aid_class=cls, can_offer=True),
                                    line(12, tags=both, aid_class=cls, can_offer=True),
                                    line(lapse, taps=0, tags=both, aid_class=cls, can_offer=True))
                self.assertEqual([opened(d) for d in decisions], [None, None, LOWER, VOICE],
                                 "no press: nothing; the press: 1-2; 1-2 lapsed unanswered: 1-1")

    def test_without_a_press_1_1_keeps_its_other_conditions(self):
        def cane(**fields):
            return line(10, taps=0, tags=fields.pop("tags", {SEATED: False, AID_USE: True}), aid_class="cane",
                        can_offer=True, **fields)

        lapsed = SessionState(withdrawn=[{"support": VOICE, "scope": ("session",), "reason": "no_response",
                                          "replaced_by": None}])
        cases = (("the review screen", SessionState(), cane(screen="review")),
                 ("the options dialog open", SessionState(), cane(options_open=True)),
                 ("another screen mode on", SessionState(), cane(supports_on=(LOWER,))),
                 ("a wheelchair read earlier in the session", SessionState(wheelchair_seen=True), cane()),
                 ("asked before in the session", lapsed, cane()),
                 ("refused in the session", SessionState(refused=[VOICE]), cane()),
                 ("aid_use not true", SessionState(), cane(tags={SEATED: False, AID_USE: UNKNOWN})),
                 ("the aid or the face only in the earlier engine window", SessionState(), cane(at_screen=False)),
                 ("not measurable: no press and no face", SessionState(), replace(cane(), measurable=False)))
        for name, state, inp in cases:
            with self.subTest(name):
                _, (none,) = play(state, inp)
                self.assertIsNone(opened(none))
        _, (asked,) = play(SessionState(), cane())
        self.assertEqual(opened(asked), VOICE, "the control")

    def test_both_wait_while_the_options_dialog_is_open_and_open_in_the_window_after_it_closes(self):
        for support, tags in ((LOWER, {SEATED: True}), (VOICE, {AID_USE: True})):
            with self.subTest(support):
                _, (waiting, asked) = play(SessionState(), line(10, tags=tags, options_open=True),
                                           line(12, taps=0, tags=tags, options_open=False))
                self.assertEqual((opened(waiting), opened(asked)), (None, support))

    def test_both_wait_while_the_screen_cannot_show_an_ask_and_open_when_it_can_or_it_is_not_known(self):
        for support, tags in ((LOWER, {SEATED: True}), (VOICE, {AID_USE: True})):
            for then in (True, None):
                with self.subTest(support=support, then=then):
                    _, decisions = play(SessionState(), line(10, tags=tags, can_offer=False),
                                        line(12, taps=0, tags=tags, can_offer=False),
                                        line(14, taps=0, tags=tags, can_offer=then))
                    self.assertEqual([opened(d) for d in decisions], [None, None, support])

    def test_no_other_row_reads_the_screens_ask_gate(self):
        cases = (({"tags": {APPROACH: True}}, LARGE_TEXT), ({"zoom_attempt": True}, LARGE_TEXT),
                 (FACING_TREMOR, BIG), ({"backs_recent": P.lost_back_min}, HIGHLIGHT))
        for fields, row in cases:
            with self.subTest(row):
                _, (shown,) = play(SessionState(), line(10, can_offer=False, **fields))
                self.assertEqual(opened(shown), row)
        _, (asked,) = play(changed_state(), line(10, cart_items=1, can_offer=False))
        self.assertEqual(opened(asked), SWAP)

    def test_1_2_comes_before_1_1_and_1_1_opens_after_1_2_lapses(self):
        both = {SEATED: True, AID_USE: True}
        lapse = 10 + P.no_response_s
        state, (first, kept, after) = play(SessionState(), line(10, tags=both), line(12, tags=both),
                                           line(lapse, tags=both))
        self.assertEqual((opened(first), kept.transition, kept.support), (LOWER, "keep", LOWER))
        self.assertEqual(opened(after), VOICE, "1-2 lapsed unanswered; 1-1 is asked next")
        self.assertEqual([(w["support"], w["reason"], tuple(w["scope"])) for w in state.withdrawn],
                         [(LOWER, "no_response", ("session",))])

    def test_a_wheelchair_behind_aid_use_opens_1_2_and_never_1_1(self):
        for seated, read in ((False, False), (UNKNOWN, None), (True, True)):
            with self.subTest(seated=seated):
                _, (asked,) = play(SessionState(), line(10, tags={SEATED: seated, AID_USE: True}, aid_class="wheelchair"))
                self.assertEqual((opened(asked), asked.cues), (LOWER, {SEATED: read, "aid_class": "wheelchair"}))
        lapse = 10 + P.no_response_s
        both = {SEATED: True, AID_USE: True}
        _, decisions = play(SessionState(), line(10, tags=both, aid_class="wheelchair"),
                            line(12, tags=both, aid_class="wheelchair"),
                            line(lapse, tags=both, aid_class="wheelchair"),
                            line(lapse + 2, tags=both, aid_class="wheelchair"))
        self.assertEqual([opened(d) for d in decisions], [LOWER, None, None, None],
                         "1-2 lapsed unanswered; no voice ask after it in later windows with a press")
        self.assertNotIn(VOICE, [d.support for d in decisions])

    def test_a_wheelchair_gets_no_1_1_after_1_2_is_answered(self):
        tags = {SEATED: False, AID_USE: True}
        for reaction in ("accept", "refuse"):
            with self.subTest(reaction):
                state, (asked,) = play(SessionState(), line(10, tags=tags, aid_class="wheelchair"))
                self.assertEqual(opened(asked), LOWER)
                state = react(state, reaction, decision_id=asked.decision_id)
                _, decisions = play(state, line(12, tags=tags, aid_class="wheelchair"),
                                    line(14, tags=tags, aid_class="wheelchair"))
                self.assertEqual([opened(d) for d in decisions], [None, None])

    def test_a_session_that_read_a_wheelchair_gets_no_1_1_when_a_later_window_names_a_stick_class(self):
        tags = {SEATED: False, AID_USE: True}
        lapse = 10 + P.no_response_s
        for end in ("accept", "refuse", "lapse"):
            with self.subTest(end):
                state, (asked,) = play(SessionState(), line(10, tags=tags, aid_class="wheelchair"))
                self.assertEqual((opened(asked), state.wheelchair_seen), (LOWER, True))
                if end == "lapse":
                    later = (line(lapse, tags=tags, aid_class="crutch"), line(lapse + 2, tags=tags, aid_class="cane"))
                else:
                    state = react(state, end, decision_id=asked.decision_id)
                    later = (line(12, tags=tags, aid_class="crutch"), line(14, tags=tags, aid_class="walker"))
                _, decisions = play(state, *later)
                self.assertEqual([opened(d) for d in decisions], [None, None])
        _, (fresh,) = play(SessionState(), line(30, tags=tags, aid_class="crutch"))
        self.assertEqual(opened(fresh), VOICE, "a new session starts without the wheelchair record")

    def test_a_wheelchair_read_in_a_window_that_is_not_measurable_also_shuts_1_1_for_the_session(self):
        # Review of #107 on 444138b: a wheelchair with no face and no press (not measurable) is remembered all the same.
        tags = {SEATED: False, AID_USE: True}
        quiet = replace(line(1, taps=0, tags=tags, aid_class="wheelchair"), measurable=False)
        state, (none,) = play(SessionState(), quiet)
        self.assertEqual((none.transition, state.wheelchair_seen), ("none", True))
        _, (later,) = play(state, line(3, tags=tags, aid_class="cane"))
        self.assertIsNone(opened(later), "the same session's cane and first press: no voice ask")
        _, (fresh,) = play(SessionState(), line(3, tags=tags, aid_class="cane"))
        self.assertEqual(opened(fresh), VOICE, "a new session's cane and first press: the voice ask")

    def test_a_wheelchair_in_the_earlier_engine_window_of_the_bound_shuts_1_1_behind_a_later_cane(self):
        # Review of #107 on 653d140: the engine windows ending at 1 s (wheelchair) and 2 s (cane), both in the bound of
        # the first-press window (1, 2]; the class of aid_use stays the freshest one's (cane).
        def aid(end_s, cls):
            window = engine(end_s, aid_use=True)
            window.scene_tags[0]["evidence"] = [
                {"event_id": f"aid_head@{end_s}", "obs": "aid_class", "value": cls, "t": float(end_s)}]
            return window

        def first_press(*windows):
            situation = {"name": "none", "evidence": [], "confidence": "unknown",
                         "tags": paired(*windows).scene_tag_states()}
            return WindowInput(t=2, measurable=True, situation=situation, screen="menu", steps_left=STEPS["menu"],
                               taps_segment=1)

        state, (none,) = play(SessionState(), first_press(aid(1, "wheelchair"), aid(2, "cane")))
        self.assertEqual((opened(none), state.wheelchair_seen), (None, True), "no voice ask, and none in the session")
        _, (lower,) = play(SessionState(), first_press(aid(1, "cane"), aid(2, "wheelchair")))
        self.assertEqual(opened(lower), LOWER, "the order reversed: the freshest class is the wheelchair")
        _, (voice,) = play(SessionState(), first_press(aid(2, "cane")))
        self.assertEqual(opened(voice), VOICE, "a new session's cane alone: the voice ask")

    def test_only_stick_classes_leave_the_session_without_the_wheelchair_record(self):
        tags = {SEATED: False, AID_USE: True}
        state, decisions = play(SessionState(), line(10, tags=tags, aid_class="crutch"),
                                line(12, tags=tags, aid_class="cane"), line(14, tags=tags, aid_class=None))
        self.assertEqual(([opened(d) for d in decisions], state.wheelchair_seen), ([VOICE, None, None], False))

    def test_seated_height_with_a_stick_class_asks_1_2_first_and_1_1_after_it(self):
        lapse = 10 + P.no_response_s
        both = {SEATED: True, AID_USE: True}
        for cls in ("crutch", "cane", "walker"):
            with self.subTest(cls=cls):
                _, decisions = play(SessionState(), line(10, tags=both, aid_class=cls),
                                    line(lapse, tags=both, aid_class=cls))
                self.assertEqual([opened(d) for d in decisions], [LOWER, VOICE])

    def test_another_class_or_none_opens_1_1_and_not_1_2(self):
        lapse = 10 + P.no_response_s
        for cls in ("crutch", "cane", "walker", None):
            with self.subTest(cls=cls):
                tags = {SEATED: False, AID_USE: True}
                _, decisions = play(SessionState(), line(10, tags=tags, aid_class=cls),
                                    line(lapse, tags=tags, aid_class=cls))
                self.assertEqual([opened(d) for d in decisions], [VOICE, None], "no low-screen ask after it either")

    def test_a_lapsed_ask_is_not_asked_again_in_the_session_across_a_screen_change(self):
        for support, tags in ((LOWER, {SEATED: True}), (VOICE, {AID_USE: True})):
            with self.subTest(support):
                lapse = 10 + P.no_response_s
                state, decisions = play(SessionState(), line(10, tags=tags), line(lapse, tags=tags),
                                        line(lapse + 2, screen="review", tags=tags), line(lapse + 4, tags=tags),
                                        line(lapse + 6, tags=tags))
                self.assertEqual([opened(d) for d in decisions], [support, None, None, None, None])
                self.assertEqual(decisions[1].transition, "none", "withdrawn before the window was judged")


class RecentSignalsTests(unittest.TestCase):
    """The two scene-signal counts and the contract's misses and backs summed over touch_span_s, window by window."""

    @staticmethod
    def counts(fixes, zooms=0, misses=0, backs=0):
        return {"fixes_segment": fixes, "zoom_attempts_segment": zooms, "misses_segment": misses, "backs_segment": backs}

    def test_the_windows_ending_inside_the_span_are_summed_with_this_one(self):
        earlier = [(4.0, self.counts(5, backs=1)), (5.0, self.counts(1, 1, misses=4)), (8.0, self.counts(2, 1, 1, 1)),
                   (10.0, self.counts(7, misses=9, backs=9))]
        self.assertEqual(recent_signals(self.counts(1, misses=2), earlier, 10.0, P.touch_span_s),
                         {"fixes_recent": 3, "zoom_attempt": True, "misses_recent": 3, "backs_recent": 1},
                         "(5, 10): the window ending at 5 s is out, and one recorded at 10 s is not this one")

    def test_a_back_counts_while_its_window_ends_in_the_span(self):
        # A back and the options dialog opened in a later 1 s window both reach 4-2 (the back is counted over the span).
        backs = {6: 1}                                    # the order screen's 1 s windows; a back in the one ending 6 s

        def backs_recent(t):
            earlier = [(float(end), self.counts(0, backs=backs.get(end, 0))) for end in range(1, t)]
            return recent_signals(self.counts(0, backs=backs.get(t, 0)), earlier, float(t), P.touch_span_s)["backs_recent"]

        self.assertEqual([backs_recent(t) for t in range(5, 13)], [0, 1, 1, 1, 1, 1, 0, 0],
                         "counted in the windows ending 6 s to 10 s; out from 11 s (6 s is not after 11 - 5)")

    def test_with_1_s_windows_the_sum_covers_this_window_and_the_four_before_it(self):
        def windows(fixes):
            """The order screen's 1 s windows ending at 1 s to 9 s, with fixes in the windows named by their end."""
            return [(float(end), self.counts(fixes.get(end, 0))) for end in range(1, 10)]

        self.assertEqual(recent_signals(self.counts(1), windows({6: 1}), 10.0, P.touch_span_s)["fixes_recent"], 2,
                         "fixes at 5.5 s (window ending 6 s) and at 10 s, 4.5 s apart: both counted")
        self.assertEqual(recent_signals(self.counts(1), windows({5: 1}), 10.0, P.touch_span_s)["fixes_recent"], 1,
                         "a fix in the window ending 5 s, 5.0 s before this window's end: not counted")

    def test_no_zoom_attempt_is_false_and_a_missing_count_unknown(self):
        self.assertEqual(recent_signals(self.counts(0), [(8.0, self.counts(0))], 10.0, P.touch_span_s),
                         {"fixes_recent": 0, "zoom_attempt": False, "misses_recent": 0, "backs_recent": 0})
        self.assertEqual(recent_signals(self.counts(1), [(8.0, self.counts(None, None))], 10.0, P.touch_span_s),
                         {"fixes_recent": None, "zoom_attempt": None, "misses_recent": 0, "backs_recent": 0})
        self.assertEqual(recent_signals({}, [], 10.0, P.touch_span_s),
                         {"fixes_recent": None, "zoom_attempt": None, "misses_recent": None, "backs_recent": None},
                         "no block in this window (the switch off)")

    def sums(self, t, missing=(), first=1):
        """The sums of the 1 s window (t - 1, t] after the session's 1 s windows ending first .. t - 1, each with a fix,
        a zoom attempt, a miss and a back, all with their starts; the windows ending in `missing` did not come."""
        earlier = [(float(end), self.counts(1, 1, 1, 1), float(end - 1)) for end in range(first, t) if end not in missing]
        return recent_signals(self.counts(1, 1, 1, 1), earlier, float(t), P.touch_span_s, float(t - 1))

    def test_a_missing_window_makes_every_sum_unknown_while_it_lies_in_the_span(self):
        # The AI owner's review of #107 (minor 5): a window that did not come is not counted as zero.
        unknown = {"fixes_recent": None, "zoom_attempt": None, "misses_recent": None, "backs_recent": None}
        self.assertEqual(self.sums(8, missing={6}), unknown, "(5, 6] is missing inside (3, 8)")
        self.assertEqual([self.sums(t, missing={6})["backs_recent"] for t in (5, 7, 8, 9, 10, 11)],
                         [5, None, None, None, None, 5], "whole again once the window ending 6 s is out of (t - 5, t)")
        self.assertEqual(self.sums(10, missing={4}), {"fixes_recent": 5, "zoom_attempt": True, "misses_recent": 5,
                                                      "backs_recent": 5}, "a gap that ends before the span: whole")

    def test_the_sessions_first_windows_have_nothing_missing_before_them(self):
        self.assertEqual(self.sums(3)["backs_recent"], 3, "the windows ending 1 s and 2 s, and this one")
        self.assertEqual(self.sums(14, first=11)["backs_recent"], 4, "a session whose first window ends at 11 s")

    def test_a_window_without_its_start_is_not_checked(self):
        earlier = [(float(end), self.counts(1, backs=1)) for end in (7, 9)]            # records made without window_start
        self.assertEqual(recent_signals(self.counts(1, backs=1), earlier, 10.0, P.touch_span_s, 9.0)["backs_recent"], 3,
                         "(7, 8] did not come, but the window ending 9 s has no start to tell it: summed as before")
        self.assertEqual(recent_signals(self.counts(1, backs=1), [(7.0, self.counts(1, backs=1), 6.0)], 10.0,
                                        P.touch_span_s)["backs_recent"], 2, "this window's start not given")


def changed_state(*ids):
    """A session that has had its first press and holds unused new-customer events (engine event ids; A by default)."""
    ids = list(ids or (A,))
    return SessionState(first_press=True, user_changed_seen=list(ids), user_changed_pending=ids)


class NewCustomerRowTests(unittest.TestCase):
    """2-2 continue_or_new_order: a press with a cart after a new-customer event; the first press uses the event."""

    def test_a_press_that_withdraws_a_held_3_2_wait_keeps_the_event_for_the_next_press(self):
        # The leaving customer's phone opened the 3-2 wait; the new customer's first press only withdraws it.
        state, (wait,) = play(changed_state(), phone_line(10))
        self.assertEqual(opened(wait), WAIT)
        state, (withdrawn,) = play(state, line(12, cart_items=1))
        self.assertEqual((withdrawn.transition, withdrawn.support, state.user_changed_pending), ("withdraw", WAIT, [A]),
                         "the withdrawing press does not use the event")
        _, (asked,) = play(state, line(14, cart_items=1))
        self.assertEqual(opened(asked), SWAP, "the next press opens 2-2")

    def test_a_press_that_withdraws_a_held_4_2_highlight_with_progress_keeps_the_event_for_the_next_press(self):
        # A held 4-2 (or 3-1) withdrawn by a press that moves the order on (cart_progress).
        state, (shown,) = play(changed_state(), line(10, screen="review", taps=0, pause_s=P.lost_pause_s))
        self.assertEqual(opened(shown), HIGHLIGHT)
        state, (withdrawn,) = play(state, line(12, screen="review", cart_items=1, progress_segment=True))
        self.assertEqual((withdrawn.transition, withdrawn.support, state.user_changed_pending), ("withdraw", HIGHLIGHT, [A]))
        _, (asked,) = play(state, line(14, screen="review", cart_items=1))
        self.assertEqual(opened(asked), SWAP)

    def test_a_press_with_a_cart_after_the_event_opens_the_question(self):
        state, (asked,) = play(changed_state(), line(10, cart_items=1))
        self.assertEqual((asked.transition, asked.support, asked.scene, asked.action, asked.rank, asked.scope),
                         ("open", SWAP, "2-2", "propose", 0, ("swap", A)))
        self.assertEqual(asked.form(), ("none", True))
        self.assertEqual(state.user_changed_pending, [], "used up")

    def test_a_voice_input_counts_as_the_new_customers_first_press(self):
        """Voice ordering has no press: a voice request the session's voice API accepted since the previous window is the
        new customer's first action, as a press is."""
        state, (asked,) = play(changed_state(), line(10, taps=0, voice_inputs=1, cart_items=1))
        self.assertEqual((asked.transition, asked.support, asked.scope, state.user_changed_pending),
                         ("open", SWAP, ("swap", A), []), "a cart: 2-2 opens and the event is used")
        state, (none,) = play(changed_state(), line(10, taps=0, voice_inputs=1, cart_items=0))
        self.assertEqual((opened(none), state.user_changed_pending), (None, []), "an empty cart: the event is used, no question")
        state, (none,) = play(SessionState(first_press=True), line(10, taps=0, voice_inputs=1, cart_items=1))
        self.assertEqual((opened(none), state.user_changed_pending, state.user_changed_seen), (None, [], []),
                         "no event: nothing new")
        quiet = replace(line(10, taps=0, voice_inputs=1, cart_items=1), measurable=False)
        state, (none,) = play(changed_state(), quiet)
        self.assertEqual((opened(none), state.user_changed_pending), (None, [A]),
                         "a window that is not measurable cannot open 2-2, so the event waits")
        state, (asked,) = play(SessionState(), line(10, taps=0, voice_inputs=1))
        self.assertFalse(state.first_press, "a voice input is not the session's first press")

    def test_a_press_that_withdraws_a_highlight_for_a_changed_target_uses_the_event(self):
        # Unlike a press that only withdraws, its window read the rows: with a cart 2-2 replaces the highlight, with an
        # empty cart the event is used and nothing opens.
        dialog = line(10, taps=0, options_open=True, cart_items=0, pause_s=P.lost_pause_s)
        for cart, after in ((0, ("withdraw", HIGHLIGHT)), (1, ("replace", SWAP))):
            with self.subTest(cart=cart):
                state, (shown,) = play(SessionState(first_press=True), dialog)
                state.user_changed_seen, state.user_changed_pending = [A], [A]
                state, (closed,) = play(state, line(11, options_open=False, cart_items=cart))
                self.assertEqual(((closed.transition, closed.support), state.user_changed_pending), (after, []))

    def test_a_voice_input_reads_the_cart_its_request_was_accepted_on(self):
        # Review of #107 on 3e2a1bd (major 3): the cart the new customer found, not the one their own spoken order filled.
        state, (none,) = play(changed_state(), line(10, taps=0, voice_inputs=1, cart_items=1, voice_cart_items=0))
        self.assertEqual((opened(none), state.user_changed_pending), (None, []),
                         "left empty: no question, and the event is used")
        _, (asked,) = play(changed_state(), line(10, taps=0, voice_inputs=1, cart_items=2, voice_cart_items=1))
        self.assertEqual((opened(asked), asked.cues["cart_items"]), (SWAP, 1), "left with an item: the question")
        _, (asked,) = play(changed_state(), line(10, taps=0, voice_inputs=1, cart_items=1, voice_cart_items=None))
        self.assertEqual(opened(asked), SWAP, "not known: this window's cart, as before")
        state, (none,) = play(changed_state(), line(10, taps=1, voice_inputs=1, cart_items=1, voice_cart_items=0))
        self.assertEqual((opened(none), state.user_changed_pending), (None, []),
                         "left empty: no question, also with a press in the window")
        _, (asked,) = play(changed_state(), line(10, taps=1, voice_inputs=0, cart_items=1, voice_cart_items=None))
        self.assertEqual(opened(asked), SWAP, "a press without a voice input: its window's cart")

    def test_not_without_the_event_the_press_or_the_cart(self):
        _, (none,) = play(SessionState(first_press=True), line(10, cart_items=1))
        self.assertIsNone(opened(none), "no event")
        state, (none,) = play(changed_state(), line(10, taps=0, cart_items=1))
        self.assertEqual((opened(none), state.user_changed_pending), (None, [A]), "no press: the event waits")
        for cart in (0, None):
            with self.subTest(cart=cart):
                state, (none,) = play(changed_state(), line(10, cart_items=cart))
                self.assertEqual((opened(none), state.user_changed_pending), (None, []),
                                 "an empty or unknown cart uses the event up")

    def test_the_question_comes_before_every_other_row(self):
        _, (asked,) = play(changed_state(), line(10, cart_items=2, backs_recent=1,
                                                 tags={SEATED: True, AID_USE: True}))
        self.assertEqual(opened(asked), SWAP)

    def test_once_per_event_and_the_same_event_again_after_a_lapse_stays_shut(self):
        lapse = 10 + P.no_response_s
        state, decisions = play(changed_state(), line(10, cart_items=1), line(12, cart_items=1),
                                line(lapse, cart_items=1), line(lapse + 2, cart_items=1))
        self.assertEqual([(d.transition, d.support) for d in decisions],
                         [("open", SWAP), ("keep", SWAP), ("none", None), ("none", None)])
        state.user_changed_pending = [A]                          # the same event once more after the lapse
        state, (none,) = play(state, line(lapse + 4, cart_items=1))
        self.assertIsNone(opened(none), "withdrawn in the event's own scope")
        state.user_changed_pending = [B]                          # a later event opens it again
        _, (again,) = play(state, line(lapse + 6, cart_items=1))
        self.assertEqual((opened(again), again.scope), (SWAP, ("swap", B)))

    def test_a_press_while_another_ask_is_held_keeps_the_event_for_the_first_press_after_that_ask(self):
        lapse = 10 + P.no_response_s
        for cart in (1, 0):
            with self.subTest(cart=cart):
                state, (ask,) = play(SessionState(), line(10, tags={SEATED: True}))     # 1-2 asked and held
                self.assertEqual(opened(ask), LOWER)
                state.user_changed_seen, state.user_changed_pending = [A], [A]         # then the next customer
                state, (kept,) = play(state, line(12, cart_items=cart, tags={SEATED: True}))
                self.assertEqual((kept.transition, kept.support, state.user_changed_pending), ("keep", LOWER, [A]),
                                 "the held ask keeps 2-2 shut: the press does not use the event")
                state, (after,) = play(state, line(lapse, cart_items=cart))
                self.assertEqual((opened(after), state.user_changed_pending), (SWAP if cart else None, []),
                                 "after the ask lapsed the next press decides: a cart opens 2-2, an empty one uses it")

    def test_a_shown_quiet_highlight_gives_way(self):
        state, (highlight,) = play(SessionState(first_press=True), line(10, backs_recent=1))
        self.assertEqual(opened(highlight), HIGHLIGHT)
        state.user_changed_pending = [A]
        _, (asked,) = play(state, line(12, cart_items=1))
        self.assertEqual((asked.transition, asked.support), ("replace", SWAP))


class SupportChoiceCandidateTests(unittest.TestCase):
    """The support_choice stage lists in its state only the candidates its question offers (a WHAT line)."""

    def test_the_asks_by_name_are_left_out_of_both_the_state_and_the_criteria(self):
        from app.modules.decision.jev_questions import NO_SUPPORT, StageInput, SupportChoiceStage
        inp = line(10, backs_recent=P.lost_back_min, tags={SEATED: True})        # 1-2 by name and 4-2 can open
        state, questions = SupportChoiceStage(P).build(StageInput(inp, SessionState(), decide(inp, SessionState(), P), None))
        self.assertEqual(state["candidates"], [HIGHLIGHT])
        self.assertEqual(list(questions["support_choice"]["criteria"]), [HIGHLIGHT, NO_SUPPORT])

    def test_with_1_2_the_only_candidate_no_question_is_built(self):
        # Review of #107 on 3e2a1bd (minor 4): the low screen alone would leave `none` as the question's one choice.
        from app.modules.decision.jev_questions import StageInput, SupportChoiceStage
        from app.modules.decision.rule_table import allowed_supports
        inp = line(10, tags={SEATED: True})                                     # 1-2 by name; no back, no pause
        self.assertEqual(allowed_supports(inp, SessionState(), P), [LOWER])
        self.assertIsNone(SupportChoiceStage(P).build(StageInput(inp, SessionState(), decide(inp, SessionState(), P),
                                                                 None)))


FACING_TREMOR = {"fixes_recent": P.tremor_miss_min, "gaze": True}   # what opens 4-1 while facing the screen


class LowVisionRowTests(unittest.TestCase):
    """2-1: the 크게 보기 ask on a zoom attempt or on a face approach after a press; the help ring once that ask lapsed."""

    def test_a_zoom_attempt_opens_the_large_view_ask_and_no_attempt_does_not(self):
        _, (asked,) = play(SessionState(), line(10, zoom_attempt=True, tags={APPROACH: True}))
        self.assertEqual((asked.support, asked.scene, asked.action, asked.rank, asked.scope[0]),
                         (LARGE_TEXT, "2-1", "propose", 6, "screen"))
        self.assertEqual(asked.form(), ("large_text", True))
        self.assertEqual(asked.cues, {"zoom_attempt": True, APPROACH: True, "held_by": ["zoom_attempt", APPROACH]})
        self.assertEqual(asked.policy["kind"], "fit")
        state = asked.jev_request["state"]
        self.assertEqual((state["touch"]["zoom_attempt"], state["vision"]["face_approach"]), (True, True))
        question = asked.jev_request["questions"]["proposal_fits"]
        self.assertEqual(question["instructions"]["proposed_support"]["what"],
                         "Ask the user whether the text should become bigger")
        _, (asked,) = play(SessionState(), line(10, taps=0, zoom_attempt=True))
        self.assertEqual((opened(asked), asked.cues["held_by"]), (LARGE_TEXT, ["zoom_attempt"]),
                         "the zoom path as before: no other press needed")
        for zoom in (False, None):
            with self.subTest(zoom=zoom):
                _, (none,) = play(SessionState(), line(10, taps=0, zoom_attempt=zoom))
                self.assertIsNone(opened(none))

    def test_a_face_approach_after_a_press_opens_the_large_view_ask_with_the_options_dialog_open_or_closed(self):
        for options_open in (False, True, None):
            with self.subTest(options_open=options_open):
                _, (asked,) = play(SessionState(), line(10, options_open=options_open, tags={APPROACH: True}))
                self.assertEqual((asked.support, asked.scene, asked.action, asked.rank, asked.form()),
                                 (LARGE_TEXT, "2-1", "propose", 6, ("large_text", True)))
                self.assertEqual(asked.cues, {"zoom_attempt": False, APPROACH: True, "held_by": [APPROACH]})
                self.assertEqual(asked.jev_request["questions"]["proposal_fits"]["criteria"]["true"],
                                 "The user tries to zoom in on the screen (spreads two fingers or taps text twice), or "
                                 "the user's face comes close to the screen while operating it, so bigger text would "
                                 "help")
        state, _ = play(SessionState(), line(10, screen="review"))
        _, (asked,) = play(state, line(12, taps=0, tags={APPROACH: True}))
        self.assertEqual(opened(asked), LARGE_TEXT, "a press earlier in the session counts")

    def test_a_face_approach_without_a_press_in_the_session_opens_nothing(self):
        for options_open in (False, True):
            with self.subTest(options_open=options_open):
                _, (none,) = play(SessionState(), line(10, taps=0, options_open=options_open, tags={APPROACH: True}))
                self.assertIsNone(opened(none))
        for status in (False, None):
            with self.subTest(status=status):
                _, (none,) = play(SessionState(), line(10, tags={APPROACH: status}))
                self.assertIsNone(opened(none), "a face that is not close, or not known")

    def test_the_help_ring_opens_only_after_the_ask_lapsed_unanswered_with_the_face_still_close(self):
        face = {APPROACH: True}
        lapse = 10 + P.no_response_s
        state, (asked, waiting, ring) = play(SessionState(), line(10, tags=face), line(12, taps=0, tags=face),
                                             line(lapse, taps=0, tags=face))
        self.assertEqual(opened(asked), LARGE_TEXT)
        self.assertEqual((waiting.transition, waiting.support), ("keep", LARGE_TEXT),
                         "the ring waits behind the held ask")
        self.assertEqual([w["support"] for w in state.withdrawn], [LARGE_TEXT])
        self.assertEqual((ring.transition, ring.support, ring.action, ring.rank, ring.form()),
                         ("open", LARGE_VIEW, "apply", 8, ("none", False)))
        self.assertEqual(ring.execution["target_id"], "support-toggle")
        self.assertEqual(ring.jev_request["questions"]["proposal_fits"]["criteria"]["true"],
                         "The user's face comes close to the screen while operating it, so pointing at the help "
                         "button for a bigger screen helps")
        _, (_, _, none) = play(SessionState(), line(10, tags=face), line(12, taps=0, tags=face),
                               line(lapse, taps=0, options_open=True, tags=face))
        self.assertIsNone(opened(none), "the ring target sits outside the options dialog")

    def test_a_known_large_view_opens_neither_the_ask_nor_the_ring(self):
        for kind in ("active", "refused"):
            for support in (LARGE_TEXT, BIG):
                with self.subTest(kind=kind, support=support):
                    _, (none,) = play(SessionState(**{kind: [support]}), line(10, tags={APPROACH: True}))
                    self.assertIsNone(opened(none))

    def test_the_shown_ring_gives_way_to_an_ask(self):
        face = {APPROACH: True}
        lapse = 10 + P.no_response_s
        state, (_, _, ring) = play(SessionState(), line(10, tags=face), line(12, taps=0, tags=face),
                                   line(lapse, taps=0, tags=face))
        self.assertEqual(opened(ring), LARGE_VIEW)
        _, (asked,) = play(state, line(lapse + 2, screen="review", tags=face))
        self.assertEqual((asked.transition, asked.support), ("replace", LARGE_TEXT),
                         "the ask again in a new screen visit")

    def test_the_face_ask_and_4_1_block_each_other_in_one_screen_visit(self):
        face = {APPROACH: True}
        lapse = 10 + P.no_response_s
        _, (tremor, held, after) = play(SessionState(), line(10, tags=face, **FACING_TREMOR),
                                        line(12, taps=0, tags=face), line(lapse, taps=0, tags=face))
        self.assertEqual(opened(tremor), BIG, "4-1's rank 4 before the 2-1 ask's 6")
        self.assertEqual((held.transition, held.support), ("keep", BIG))
        self.assertEqual(opened(after), LARGE_VIEW, "no 2-1 ask once 4-1 lapsed in this visit; the ring instead")
        _, (asked, kept) = play(SessionState(), line(10, tags=face), line(12, tags=face, **FACING_TREMOR))
        self.assertEqual((opened(asked), kept.transition, kept.support), (LARGE_TEXT, "keep", LARGE_TEXT))

    def test_a_new_customer_walking_up_gets_the_2_2_question_at_the_press_and_a_close_face_after_it_asks_2_1(self):
        """Scene 2-2 as it reaches the table: the engine sets each main user's face-size reference apart and starts the new
        customer's only after that customer's own press and settling, so face_approach is unknown during the walk-up. The
        windows without a press open nothing and keep the event; the first press with a cart opens 2-2 and uses it; a face
        close to the screen once that ask is over opens the 2-1 ask as usual."""
        walking_up = {APPROACH: "unknown"}
        state, (walk_up, closer) = play(changed_state(), line(10, taps=0, tags=walking_up),
                                        line(12, taps=0, tags=walking_up))
        self.assertEqual([opened(walk_up), opened(closer), state.user_changed_pending], [None, None, [A]])
        state, (asked,) = play(state, line(14, tags=walking_up, cart_items=1))
        self.assertEqual((asked.transition, asked.support, state.user_changed_pending), ("open", SWAP, []),
                         "the new customer's press opens 2-2 and uses the event")
        _, (again,) = play(state, line(14 + P.no_response_s, taps=0, tags={APPROACH: True}))
        self.assertEqual((opened(again), again.cues["held_by"]), (LARGE_TEXT, [APPROACH]),
                         "once the 2-2 hold is over, the face close to the screen asks 2-1")

    def test_a_setting_on_counts_as_active_for_the_rows(self):
        cases = (   # (input fields, the support that is on, the row it closes)
            ({"tags": {SEATED: True}}, LOWER, LOWER), ({"tags": {AID_USE: True}}, VOICE, VOICE),
            ({"zoom_attempt": True}, LARGE_TEXT, LARGE_TEXT), ({"zoom_attempt": True}, BIG, LARGE_TEXT),
            (FACING_TREMOR, BIG, BIG), (FACING_TREMOR, LARGE_TEXT, BIG),
            ({"tags": {APPROACH: True}}, LARGE_TEXT, LARGE_TEXT), ({"tags": {APPROACH: True}}, BIG, LARGE_TEXT),
        )
        for fields, on, row in cases:
            with self.subTest(on=on, row=row):
                _, (none,) = play(SessionState(), line(10, supports_on=(on,), **fields))
                self.assertIsNone(opened(none))
                for unknown in (None, ()):
                    _, (asked,) = play(SessionState(), line(10, supports_on=unknown, **fields))
                    self.assertEqual(opened(asked), row)

    def test_the_two_large_view_asks_block_each_other_in_one_screen_visit(self):
        lapse = 10 + P.no_response_s
        for first, second, name in ((FACING_TREMOR, {"zoom_attempt": True}, "4-1 then 2-1"),
                                    ({"zoom_attempt": True}, FACING_TREMOR, "2-1 then 4-1")):
            with self.subTest(name):
                state, (asked, held, lapsed, after) = play(
                    SessionState(), line(10, **first), line(12, **second), line(lapse, **second),
                    line(lapse + 2, **second))
                self.assertIn(opened(asked), (BIG, LARGE_TEXT))
                self.assertEqual((held.transition, held.support), ("keep", asked.support))
                self.assertEqual([opened(lapsed), opened(after)], [None, None],
                                 "the other code name of 크게 보기 stays closed in this screen visit")
                _, (review, menu) = play(state, line(lapse + 4, screen="review", **second),
                                         line(lapse + 6, **second))
                self.assertIn(opened(review), (BIG, LARGE_TEXT), "a new screen visit")


class ScreenModeTests(unittest.TestCase):
    """말로 주문, 낮은 화면 and 크게 보기 change the screen's mode and are not to be on together (the owner, 2026-12-01): while one
    of them is on (WindowInput.supports_on), the asks of the other two stay shut; settings not known: as before."""

    OPENERS = {LOWER: {"tags": {SEATED: True}}, VOICE: {"tags": {AID_USE: True}}, LARGE_TEXT: {"zoom_attempt": True},
               BIG: FACING_TREMOR}

    def test_each_mode_on_keeps_the_other_modes_asks_shut(self):
        cases = ((VOICE, LOWER), (VOICE, LARGE_TEXT), (VOICE, BIG), (LOWER, VOICE), (LOWER, LARGE_TEXT), (LOWER, BIG),
                 (LARGE_TEXT, VOICE), (LARGE_TEXT, LOWER), (BIG, VOICE), (BIG, LOWER))   # (the mode on, the ask it shuts)
        for on, row in cases:
            with self.subTest(on=on, row=row):
                _, (none,) = play(SessionState(), line(10, supports_on=(on,), **self.OPENERS[row]))
                self.assertIsNone(opened(none))
                for unknown_or_off in (None, ()):
                    _, (asked,) = play(SessionState(), line(10, supports_on=unknown_or_off, **self.OPENERS[row]))
                    self.assertEqual(opened(asked), row, "settings not known, or the other mode off: as before")

    def test_the_help_ring_follows_the_large_view_asks(self):
        face, lapse = {APPROACH: True}, 10 + P.no_response_s
        state, _ = play(SessionState(), line(10, tags=face), line(12, taps=0, tags=face))
        for on in (VOICE, LOWER):
            with self.subTest(on=on):
                _, (none,) = play(state, line(lapse, taps=0, tags=face, supports_on=(on,)))
                self.assertIsNone(opened(none))
        _, (ring,) = play(state, line(lapse, taps=0, tags=face, supports_on=()))
        self.assertEqual(opened(ring), LARGE_VIEW)

    def test_seated_with_a_stick_a_yes_to_lower_screen_keeps_the_voice_ask_shut_and_a_no_or_lapse_lets_it_open(self):
        both, lapse = {SEATED: True, AID_USE: True}, 10 + P.no_response_s
        state, (lower,) = play(SessionState(), line(10, tags=both))
        self.assertEqual(opened(lower), LOWER, "1-2 first")
        # A yes turns the low screen on (the page's ui_settings); the backend does not hear the answer, so its ask lapses.
        after_yes, (shut,) = play(state, line(lapse, tags=both, supports_on=(LOWER,)))
        self.assertIsNone(opened(shut), "the low screen is on: no voice ask")
        _, (later,) = play(after_yes, line(lapse + 2, tags=both, supports_on=()))
        self.assertEqual(opened(later), VOICE, "the low screen turned off again: 1-1 under its own rules")
        _, (after_no,) = play(state, line(lapse, tags=both, supports_on=()))
        self.assertEqual(opened(after_no), VOICE, "a no or a lapse leaves the low screen off: 1-1 opens")

    def test_a_yes_to_voice_ordering_keeps_the_low_screen_and_large_view_asks_shut_while_it_is_on(self):
        both, lapse = {SEATED: True, AID_USE: True}, 10 + P.no_response_s
        state, (voice,) = play(SessionState(), line(10, tags={AID_USE: True}))
        self.assertEqual(opened(voice), VOICE)
        state, (shut,) = play(state, line(lapse, tags=both, zoom_attempt=True, supports_on=(VOICE,)))
        self.assertIsNone(opened(shut), "voice ordering on: no low-screen ask, no 크게 보기 ask")
        _, (lower,) = play(state, line(lapse + 2, tags=both, supports_on=()))
        self.assertEqual(opened(lower), LOWER, "voice ordering off again: 1-2 under its own rules")

    def test_voice_ordering_on_keeps_2_2_working(self):
        _, (asked,) = play(changed_state(), line(10, cart_items=1, supports_on=(VOICE,)))
        self.assertEqual(opened(asked), SWAP, "a new customer's press with a cart opens 2-2 in voice mode")
        _, (none,) = play(SessionState(first_press=True), line(10, cart_items=1, supports_on=(VOICE,)))
        self.assertIsNone(opened(none), "voice ordering on without an event: nothing new")


class JevQuestionRowTests(unittest.TestCase):
    """Every row that can ask Jev builds its question and the stage state from a decision of today's table (JEV_STAGES
    state_scores, and the 3-1 choice of JEV_CHOICE_APPLY): the five state questions, the row's own question, the 2-1
    keys in the state for the 2-1 rows, and a state and questions that serialize."""

    def asked(self, inp, state=SessionState(), params=P):
        import json
        from app.modules.decision.jev_questions import STATE_QUESTIONS, ScoreStage, StageInput
        decision = decide(inp, state, params)
        self.assertIsNotNone(decision.jev_request, f"{decision.support} asks Jev")
        stage_state, questions = ScoreStage().build(StageInput(inp, state, decision, None))
        self.assertTrue(set(STATE_QUESTIONS) <= set(questions))
        json.dumps([stage_state, questions])
        return decision, stage_state, questions

    def test_each_row_that_can_ask_builds_its_question_from_todays_table(self):
        from app.modules.decision.rule_table import CHOICE_CRITERIA, FIT_CRITERIA
        queue = lambda inp: replace(inp, situation={**inp.situation, "name": QUEUE})
        face, lapse = {APPROACH: True}, 10 + P.no_response_s
        ring_state, _ = play(SessionState(), line(10, tags=face), line(12, taps=0, tags=face))
        ring_state, _ = tick(ring_state, lapse, P)
        cases = (   # (row, input, state, params, question name, criteria)
            ("3-1 notice", queue(line(10, tags={})), SessionState(), P, "proposal_fits", FIT_CRITERIA["remaining_steps_notice"]),
            ("3-1 choice", queue(line(10, tags={})), SessionState(), replace(P, jev_choice_on=True), "queue_support", None),
            ("4-1 facing", line(10, tags={}, **FACING_TREMOR), SessionState(), P, "proposal_fits", FIT_CRITERIA[BIG]),
            ("4-2", line(10, tags={}, backs_recent=P.lost_back_min), SessionState(), P, "proposal_fits", FIT_CRITERIA[HIGHLIGHT]),
            ("2-1 zoom", line(10, tags={}, zoom_attempt=True), SessionState(), P, "proposal_fits", FIT_CRITERIA[LARGE_TEXT]),
            ("2-1 face", line(10, tags=face), SessionState(), P, "proposal_fits", FIT_CRITERIA[LARGE_TEXT]),
            ("2-1 ring", line(lapse, taps=0, tags=face), ring_state, P, "proposal_fits", FIT_CRITERIA[LARGE_VIEW]),
        )
        for name, inp, state, params, question, criteria in cases:
            with self.subTest(name):
                decision, stage_state, questions = self.asked(inp, state, params)
                self.assertIn(question, questions)
                if criteria is not None:
                    self.assertEqual(questions[question]["criteria"], criteria)
                else:
                    self.assertEqual(set(questions[question]["criteria"]), set(decision.cues["options"]))
                    self.assertTrue(set(decision.cues["options"]) <= set(CHOICE_CRITERIA))
                if decision.scene == "2-1":
                    self.assertEqual((stage_state["touch"]["zoom_attempt"], stage_state["vision"]["face_approach"]),
                                     (inp.zoom_attempt, scene_tag(inp, APPROACH)), "the cues the 2-1 question names reach Jev")
                else:
                    self.assertNotIn("face_approach", stage_state["vision"])

    def test_rows_that_do_not_ask_build_only_the_state_questions(self):
        from app.modules.decision.jev_questions import STATE_QUESTIONS, ScoreStage, StageInput
        for name, inp in (("1-2", line(10, tags={SEATED: True})), ("1-1", line(10, tags={AID_USE: True})),
                          ("4-1 gaze unknown", line(10, tags={}, fixes_recent=P.tremor_miss_min_no_gaze))):
            with self.subTest(name):
                decision = decide(inp, SessionState(), P)
                self.assertIsNone(decision.jev_request)
                _, questions = ScoreStage().build(StageInput(inp, SessionState(), decision, None))
                self.assertEqual(set(questions), set(STATE_QUESTIONS))


class SupportReactionTests(unittest.TestCase):
    """The order screen's answer to an ask (react: accept, refuse, revert, answered) ends the hold at once and is kept
    for the session; a late or repeated answer is harmless."""

    LOST = {"options_open": True, "pause_s": P.lost_pause_s}     # opens 4-2 (cart-add) once nothing holds it back

    def test_after_accept_or_refuse_the_held_ask_no_longer_blocks_the_next_windows_rows(self):
        for opening in ({"tags": {SEATED: True}}, {"tags": {APPROACH: True}}):
            for reaction in ("accept", "refuse", None):
                with self.subTest(opening=opening, reaction=reaction):
                    state, (asked,) = play(SessionState(), line(10, **opening))
                    if reaction is not None:
                        state = react(state, reaction, decision_id=asked.decision_id, support=asked.support)
                        self.assertIsNone(state.held)
                    _, (next_window,) = play(state, line(11, taps=0, **self.LOST))
                    if reaction is None:
                        self.assertEqual((next_window.transition, next_window.support), ("keep", asked.support),
                                         "unanswered: held until no_response_s")
                    else:
                        self.assertEqual(opened(next_window), HIGHLIGHT)

    def test_after_a_refused_large_view_ask_neither_ask_nor_the_help_ring_opens_again_in_the_session(self):
        lapse = 10 + P.no_response_s
        near = {APPROACH: True}
        for opening in ({"tags": near}, FACING_TREMOR):
            with self.subTest(opening=opening):
                state, (asked,) = play(SessionState(), line(10, **opening))
                self.assertIn(asked.support, (LARGE_TEXT, BIG))
                state = react(state, "refuse", decision_id=asked.decision_id, support=asked.support)
                _, decisions = play(state, line(11, taps=0, tags=near), line(lapse + 1, taps=0, tags=near),
                                    line(lapse + 2, tags=near, zoom_attempt=True, **FACING_TREMOR),
                                    line(lapse + 3, screen="review", tags=near, zoom_attempt=True),
                                    line(lapse + 4, tags=near, **FACING_TREMOR))
                self.assertEqual([opened(d) for d in decisions], [None] * 5)
        _, decisions = play(SessionState(), line(10, tags=near), line(lapse + 1, taps=0, tags=near))
        self.assertEqual([opened(d) for d in decisions], [LARGE_TEXT, LARGE_VIEW], "the control: a lapse, then the ring")

    def test_after_an_accept_the_other_two_mode_asks_are_shut_before_the_screens_settings_show_it(self):
        cues = {LOWER: {"tags": {SEATED: True}}, VOICE: {"tags": {AID_USE: True}},
                LARGE_TEXT: {"tags": {APPROACH: True}}}
        for accepted in cues:
            with self.subTest(accepted=accepted):
                state, (asked,) = play(SessionState(), line(10, **cues[accepted]))
                self.assertEqual(opened(asked), accepted)
                state = react(state, "accept", decision_id=asked.decision_id, support=accepted)
                self.assertEqual((state.held, state.active), (None, [accepted]))
                others = [cue for other, cue in cues.items() if other != accepted]
                if accepted != LARGE_TEXT:
                    others.append({"zoom_attempt": True})            # the 크게 보기 ask's touch path as well
                for cue in others:
                    _, (none,) = play(state, line(11, supports_on=(), **cue))
                    self.assertIsNone(opened(none), f"{cue} with nothing on in the screen's settings yet")
                _, (control,) = play(SessionState(), line(11, supports_on=(), **others[0]))
                self.assertIsNotNone(opened(control), "the same window in a session without the accept")

    def test_answered_releases_a_held_2_2_ask_and_the_same_event_is_not_asked_again(self):
        state, (asked,) = play(changed_state(), line(10, cart_items=1))
        self.assertEqual(opened(asked), SWAP)
        state = react(state, "answered", decision_id=asked.decision_id, support=SWAP)
        self.assertEqual((state.held, state.active, state.refused), (None, [], []), "nothing active or refused")
        self.assertEqual([(w["support"], tuple(w["scope"]), w["reason"]) for w in state.withdrawn],
                         [(SWAP, ("swap", A), "answered")])
        _, (released,) = play(state, line(11, taps=0, **self.LOST))
        self.assertEqual(opened(released), HIGHLIGHT, "released at once, not after no_response_s")
        state.user_changed_pending = [A]                          # the same event once more
        state, (none,) = play(state, line(12, cart_items=1))
        self.assertIsNone(opened(none), "withdrawn in the event's own scope")
        state.user_changed_pending = [B]                          # a later event opens it again
        _, (again,) = play(state, line(13, cart_items=1))
        self.assertEqual((opened(again), again.scope), (SWAP, ("swap", B)))

    def test_a_late_or_repeated_answer_is_harmless(self):
        lapse = 10 + P.no_response_s
        state, (asked,) = play(SessionState(), line(10, tags={SEATED: True}))
        accepted = react(state, "accept", decision_id=asked.decision_id, support=LOWER)
        again = react(accepted, "accept", decision_id=asked.decision_id, support=LOWER)
        self.assertEqual((again.held, again.active, again.refused), (None, [LOWER], []), "repeated: recorded once")
        lapsed, _ = play(state, line(lapse, taps=0))
        self.assertIsNone(lapsed.held)
        late = react(lapsed, "refuse", decision_id=asked.decision_id, support=LOWER)
        self.assertEqual((late.held, late.refused, late.withdrawn), (None, [LOWER], lapsed.withdrawn),
                         "late: the support is still recorded as the answer defines")
        self.assertEqual(react(lapsed, "answered", decision_id=asked.decision_id, support=LOWER).snapshot(),
                         lapsed.snapshot(), "a late answered changes nothing")
        other = react(state, "refuse", decision_id="d9999", support=VOICE)
        self.assertEqual((other.held.decision_id, other.refused), (asked.decision_id, [VOICE]),
                         "another id: the held ask stays")
        reverted = react(accepted, "revert", decision_id=None, support=LOWER)
        self.assertEqual((reverted.active, reverted.refused), ([], [LOWER]))
        self.assertEqual(react(SessionState(), "revert", support=LARGE_TEXT).refused, [LARGE_TEXT])
        with self.assertRaises(ValueError):
            react(state, "maybe", decision_id=asked.decision_id)

    def test_a_refuse_or_a_revert_is_final_for_the_support_in_the_session(self):
        state, (asked,) = play(SessionState(), line(10, tags={APPROACH: True}))
        accepted = react(state, "accept", decision_id=asked.decision_id, support=LARGE_TEXT)
        reverted = react(accepted, "revert", support=LARGE_TEXT)
        late = react(reverted, "accept", decision_id=asked.decision_id, support=LARGE_TEXT)
        self.assertEqual((late.active, late.refused), ([], [LARGE_TEXT]), "revert, then the accept delivered late")
        refused = react(state, "refuse", decision_id=asked.decision_id, support=LARGE_TEXT)
        late = react(refused, "accept", decision_id=asked.decision_id, support=LARGE_TEXT)
        self.assertEqual((late.active, late.refused), ([], [LARGE_TEXT]), "refuse, then an accept")
        twice = react(accepted, "accept", decision_id=asked.decision_id, support=LARGE_TEXT)
        self.assertEqual(twice.active, [LARGE_TEXT])
        reverted = react(twice, "revert", support=LARGE_TEXT)
        self.assertEqual((reverted.active, reverted.refused), ([], [LARGE_TEXT]), "accept twice, then revert")
        _, (none,) = play(late, line(11, screen="review", tags={APPROACH: True}, supports_on=()))
        self.assertIsNone(opened(none), "refused for the session: not asked again on a new screen")
        _, (voice,) = play(late, line(12, tags={AID_USE: True}, supports_on=()))
        self.assertEqual(opened(voice), VOICE, "and no 크게 보기 left on to shut the other modes")


class VoiceInputBookkeepingTests(unittest.TestCase):
    """The voice requests a placed, measurable window used are kept in the session state, once each, and expire with it."""

    def test_used_voice_requests_count_once_and_expire_with_the_sessions_other_records(self):
        now = {"t": T0}
        repository = DecisionRepository(clock=lambda: now["t"])
        service = DecisionService(repository, P, None, stages=())
        self.assertEqual(service.voice_inputs("s1", frozenset({"r1"}), use=False), 1)
        self.assertEqual(repository.state("s1").voice_used, [], "a window that cannot use it leaves it")
        self.assertEqual(service.voice_inputs("s1", frozenset({"r1"}), use=True), 1)
        self.assertEqual(service.voice_inputs("s1", frozenset({"r1", "r2"}), use=False), 1, "r1 is used once")
        self.assertEqual(repository.state("s1").voice_used, ["r1"])
        now["t"] = T0 + RETENTION + timedelta(seconds=1)
        self.assertEqual(repository.state("s1").voice_used, [], "dropped with the idle session's state")

    def test_the_cart_of_the_earliest_unused_request_is_the_one_read(self):
        service = DecisionService(DecisionRepository(), P, None, stages=())
        carts = {"r1": (at(1), 2), "r2": (at(2), 0), "r3": (at(3), None)}       # earliest accepted first
        self.assertEqual(service.voice_cart("s1", carts), 2)
        service.voice_inputs("s1", frozenset({"r1"}), use=True)
        self.assertEqual(service.voice_cart("s1", carts), 0, "r1 used: the next one's")
        service.voice_inputs("s1", frozenset({"r2"}), use=True)
        self.assertIsNone(service.voice_cart("s1", carts), "accepted without the value")
        service.voice_inputs("s1", frozenset({"r3"}), use=True)
        self.assertIsNone(service.voice_cart("s1", carts), "none waits")

    def test_requests_accepted_before_a_pending_change_reached_the_backend_are_no_longer_counted(self):
        repository = DecisionRepository()
        service = DecisionService(repository, P, None, stages=())
        accepted = {"r1": (at(1), 1), "r2": (at(5), 0), "r3": (at(6), 2)}
        self.assertEqual(service.retire_previous_voice("s1", accepted), (), "no event pending: nothing changes")
        state = repository.state("s1")
        state.user_changed_pending, state.user_changed_at = [A], at(5)           # the change reached the backend at 5
        repository.save_state("s1", state)
        self.assertEqual(service.retire_previous_voice("s1", accepted), ("r1",), "before it only; at it is not before")
        self.assertEqual(service.voice_inputs("s1", frozenset(accepted), use=False), 2)
        self.assertEqual(service.voice_cart("s1", accepted), 0, "the earliest request after it")
        self.assertEqual(service.retire_previous_voice("s1", accepted), (), "once")
        state = repository.state("s1")
        state.user_changed_pending = []                                         # the event used
        repository.save_state("s1", state)
        self.assertEqual(service.voice_inputs("s1", frozenset(accepted), use=False), 2, "r1 does not come back")

    def test_once_the_event_is_used_no_request_is_retired(self):
        repository = DecisionRepository()
        service = DecisionService(repository, P, None, stages=())
        state = repository.state("s1")
        state.user_changed_pending, state.user_changed_at = [], at(5)           # an event came at 5 and was used
        repository.save_state("s1", state)
        accepted = {"r1": (at(1), 1)}
        self.assertEqual(service.retire_previous_voice("s1", accepted), (), "no event pending: nothing is retired")
        self.assertEqual(service.voice_inputs("s1", frozenset(accepted), use=False), 1)

    def test_a_request_accepted_at_the_same_server_time_as_the_change_counts_as_the_new_customers(self):
        # Both moments given, no clock: a tie is not "before"; one microsecond earlier is.
        repository = DecisionRepository()
        service = DecisionService(repository, P, None, stages=())
        state = repository.state("s1")
        state.user_changed_pending, state.user_changed_at = [A], at(5)
        repository.save_state("s1", state)
        accepted = {"earlier": (at(5) - timedelta(microseconds=1), 0), "tie": (at(5), 1)}
        self.assertEqual(service.retire_previous_voice("s1", accepted), ("earlier",))
        counted = service.voice_inputs("s1", frozenset(accepted), use=False)
        self.assertEqual((counted, service.voice_cart("s1", accepted)), (1, 1),
                         "the tie is counted, with the cart it was accepted on")


class HeldModeAskTests(unittest.TestCase):
    """A held ask of one screen mode (or the 2-1 help ring) goes at the first window that shows another mode on, in its
    scope, so the kiosk never shows it over the other mode; a held ask with no other mode on stays."""

    def test_a_held_large_view_ask_goes_when_the_low_screen_is_turned_on_and_stays_shut_while_it_is_on(self):
        near = {APPROACH: True}
        low = (LOWER,)
        state, decisions = play(SessionState(), line(10, tags=near),          # the ask, hidden behind the help sheet
                                line(11, tags=near, supports_on=low),          # the low screen turned on by hand
                                line(12, taps=0, tags=near, supports_on=low), line(13, tags=near, zoom_attempt=True,
                                                                                   supports_on=low),
                                line(14, tags=near, supports_on=()))            # off again, the same screen visit
        self.assertEqual([(d.transition, d.support) for d in decisions],
                         [("open", LARGE_TEXT), ("withdraw", LARGE_TEXT), ("none", None), ("none", None),
                          ("open", LARGE_VIEW)],
                         "off again in the same visit: the ask stays withdrawn there, the help ring opens as after a lapse")
        self.assertEqual(decisions[1].reason, "withdraw condition other_mode_on")
        self.assertEqual([(w["support"], w["scope"]) for w in state.withdrawn][0], (LARGE_TEXT, decisions[0].scope))
        _, (again,) = play(state, line(15, screen="review", tags=near, supports_on=()))
        self.assertEqual(opened(again), LARGE_TEXT, "its own scope: a new screen visit may ask again")

    def test_each_mode_ask_and_the_help_ring_go_under_another_mode_measurable_or_not(self):
        lapse = 10 + P.no_response_s
        cases = (({"tags": {SEATED: True}}, LOWER, (VOICE,)), ({"tags": {AID_USE: True}}, VOICE, (LARGE_TEXT,)),
                 (FACING_TREMOR, BIG, (LOWER,)), ({"tags": {APPROACH: True}}, LARGE_TEXT, (VOICE,)))
        for cues, ask, other in cases:
            for measurable in (True, False):
                with self.subTest(ask=ask, measurable=measurable):
                    state, (asked,) = play(SessionState(), line(10, **cues))
                    self.assertEqual(opened(asked), ask)
                    _, (gone,) = play(state, replace(line(11, taps=0, supports_on=other), measurable=measurable))
                    self.assertEqual((gone.transition, gone.support), ("withdraw", ask))
        state, decisions = play(SessionState(), line(10, tags={APPROACH: True}),
                                line(lapse + 1, taps=0, tags={APPROACH: True}),
                                line(lapse + 2, taps=0, tags={APPROACH: True}, supports_on=(LOWER,)))
        self.assertEqual([(d.transition, d.support) for d in decisions],
                         [("open", LARGE_TEXT), ("open", LARGE_VIEW), ("withdraw", LARGE_VIEW)])

    def test_a_held_ask_with_no_other_mode_on_or_its_own_on_stays(self):
        for cues, ask, on in (({"tags": {SEATED: True}}, LOWER, ()), ({"tags": {SEATED: True}}, LOWER, None),
                              ({"tags": {APPROACH: True}}, LARGE_TEXT, (BIG,)), ({"tags": {AID_USE: True}}, VOICE, ())):
            with self.subTest(ask=ask, on=on):
                state, (asked,) = play(SessionState(), line(10, **cues))
                _, (kept,) = play(state, line(11, taps=0, supports_on=on))
                self.assertEqual((kept.transition, kept.support, kept.decision_id), ("keep", ask, asked.decision_id))
        state, (highlight,) = play(SessionState(), line(10, taps=0, options_open=True, pause_s=P.lost_pause_s))
        _, (kept,) = play(state, line(11, taps=0, options_open=True, supports_on=(LOWER, VOICE)))
        self.assertEqual((kept.transition, kept.support), ("keep", HIGHLIGHT), "a quiet support is no mode ask")

    def test_an_accepted_mode_also_shuts_a_held_ask_of_another(self):
        state, (asked,) = play(SessionState(), line(10, tags={SEATED: True}))
        state = react(state, "accept", decision_id="d9999", support=VOICE)      # a late accept of voice ordering
        _, (gone,) = play(state, line(11, taps=0, supports_on=()))
        self.assertEqual((gone.transition, gone.support), ("withdraw", LOWER))


class LargeViewAfterWaitTests(unittest.TestCase):
    """A 크게 보기 ask that a 3-2 wait replaced (rank 2 before 6 and 4) opens again in the same screen visit once the
    wait has ended and its own cues hold again: the replacement withdraws it only while the wait is held (_end gives
    the items a decision displaced back when it ends)."""

    @staticmethod
    def talking(t, **fields):
        inp = line(t, taps=0, **fields)
        return replace(inp, situation={**(inp.situation or {"evidence": [], "confidence": "unknown"}), "name": BUSY})

    def test_the_replaced_ask_opens_again_after_the_wait_in_the_same_screen_visit(self):
        near = {"tags": {APPROACH: True}}
        for cues, ask in ((near, LARGE_TEXT), (FACING_TREMOR, BIG)):
            with self.subTest(ask=ask):
                state, decisions = play(SessionState(), line(10, **cues), self.talking(11, **cues),
                                        self.talking(12, **cues), line(13, **cues), line(14, **cues))
                self.assertEqual([(d.transition, d.support) for d in decisions],
                                 [("open", ask), ("replace", WAIT), ("keep", WAIT), ("withdraw", WAIT), ("open", ask)])
                first, again = decisions[0], decisions[-1]
                self.assertEqual(again.scope, first.scope, "the same screen visit")
                self.assertNotEqual(again.decision_id, first.decision_id, "a new decision the order screen shows anew")


def queue_line(t, cart, screen="menu", **fields):
    """A window whose situation is people behind with a look back (3-1) and the session's cart quantity."""
    inp = line(t, taps=0, screen=screen, cart_items=cart, **fields)
    return replace(inp, situation={"name": QUEUE, "evidence": [], "confidence": "unknown", "tags": []})


class RemainingStepsCartTests(unittest.TestCase):
    """3-1's notice (and the encouragement line of its row) also goes once the session's cart quantity has grown since
    it opened (the design's 장바구니가 나아가면 지움); the screen-forward withdrawal stays; the scope stays shut after it."""

    def test_the_notice_goes_once_the_cart_has_grown_and_its_scope_stays_shut(self):
        _, decisions = play(SessionState(), queue_line(10, 1), queue_line(11, 1), queue_line(12, 2), queue_line(13, 2),
                            queue_line(14, 3), queue_line(15, 3, screen="review"))
        self.assertEqual([(d.transition, d.support) for d in decisions],
                         [("open", NOTICE), ("keep", NOTICE), ("withdraw", NOTICE), ("none", None), ("none", None),
                          ("open", NOTICE)])
        self.assertEqual((decisions[0].cues["cart_items"], decisions[2].reason), (1, "withdraw condition cart_progress"))
        self.assertEqual(decisions[-1].execution["steps_left"], 1, "a new screen visit: a new tag scope, as today")

    def test_a_cart_that_stays_shrinks_or_is_not_known_keeps_it(self):
        for opened_with, later in ((2, (2, 1, None)), (None, (5,))):
            with self.subTest(opened_with=opened_with):
                _, decisions = play(SessionState(), queue_line(10, opened_with),
                                    *(queue_line(11 + i, cart) for i, cart in enumerate(later)))
                self.assertEqual([d.transition for d in decisions], ["open"] + ["keep"] * len(later))

    def test_the_encouragement_line_goes_the_same_way(self):
        params = replace(P, delay_notice_on=True)
        state, transitions = SessionState(), []
        for inp in (queue_line(10, 0), queue_line(11, 1)):
            state, _ = tick(state, inp.t, params)
            state, decision = apply(state, decide(inp, state, params))
            transitions.append((decision.transition, decision.support))
        self.assertEqual(transitions, [("open", DELAY), ("withdraw", DELAY)])

    def test_both_variants_stay_shut_after_the_withdrawal_with_the_choice_switch(self):
        params = replace(P, jev_choice_on=True)
        state, transitions = SessionState(), []
        for inp in (queue_line(10, 1), queue_line(11, 2), queue_line(12, 2), queue_line(13, 3)):
            state, _ = tick(state, inp.t, params)
            state, decision = apply(state, decide(inp, state, params))
            transitions.append((decision.transition, decision.support))
        self.assertEqual(transitions, [("open", NOTICE), ("withdraw", NOTICE), ("none", None), ("none", None)])
        self.assertEqual([w["support"] for w in state.withdrawn], [NOTICE, DELAY])

    def test_a_screen_forward_still_withdraws_it_and_a_growing_cart_does_not_withdraw_4_2(self):
        _, decisions = play(SessionState(), queue_line(10, 1), queue_line(11, 1, progress_segment=True))
        self.assertEqual([d.transition for d in decisions], ["open", "withdraw"])
        lost = {"options_open": True, "pause_s": P.lost_pause_s}
        _, decisions = play(SessionState(), line(10, taps=0, cart_items=1, **lost), line(11, cart_items=2, **lost))
        self.assertEqual([(d.transition, d.support) for d in decisions], [("open", HIGHLIGHT), ("keep", HIGHLIGHT)])


LOST = ({"pause_s": P.lost_pause_s}, {"backs_recent": P.lost_back_min})   # what opens 4-2: a pause, a back


class NextActionRowTests(unittest.TestCase):
    """4-2 highlight_next_action points at the next button: [담기] (cart-add) in the options dialog, [주문 확인]
    (review-open) on the menu with the dialog closed and a cart, [주문하기] (order-submit) on the review screen; the
    last two on a pause only. Not on the menu with the dialog known closed and the cart empty or unknown."""

    def test_on_the_menu_with_the_options_dialog_known_closed_and_no_known_cart_4_2_stays_shut(self):
        for cart in (None, 0):
            for opening in LOST:
                with self.subTest(cart=cart, opening=opening):
                    _, (none,) = play(SessionState(), line(10, options_open=False, cart_items=cart, **opening))
                    self.assertIsNone(opened(none))
                    _, (asked,) = play(SessionState(), line(10, options_open=False, cart_items=cart,
                                                            tags={APPROACH: True}, **opening))
                    self.assertEqual(opened(asked), LARGE_TEXT)

    def test_on_the_menu_with_the_options_dialog_known_closed_and_a_cart_a_pause_points_at_the_review_button(self):
        for raised in (False, True):
            with self.subTest(looking_around=raised):
                pause = P.lost_pause_s_vision if raised else P.lost_pause_s
                inp = line(10, taps=0, options_open=False, cart_items=1, pause_s=pause)
                if raised:
                    inp = replace(inp, situation={"name": AROUND, "evidence": [], "confidence": "unknown", "tags": []})
                _, (shown,) = play(SessionState(), inp)
                self.assertEqual((opened(shown), shown.rank, shown.execution["target_id"]),
                                 (HIGHLIGHT, 7, "review-open"))
                _, (short,) = play(SessionState(), replace(inp, pause_s=pause - 0.001))
                self.assertIsNone(opened(short), "the pause bounds stay as they are")

    def test_a_back_does_not_point_at_the_review_or_the_order_button(self):
        back = {"backs_recent": P.lost_back_min}
        _, (menu,) = play(SessionState(), line(10, options_open=False, cart_items=2, **back))
        _, (review,) = play(SessionState(), line(10, screen="review", options_open=False, cart_items=2, **back))
        self.assertEqual((opened(menu), opened(review)), (None, None),
                         "just back from the review screen: not pointed at [주문 확인] at once, nor at [주문하기]")
        _, (review,) = play(SessionState(), line(10, screen="review", **back))
        self.assertIsNone(opened(review), "the review screen's exclusion reads no pilot input: with the switch off too")

    def test_with_the_options_dialog_open_on_the_menu_4_2_opens_on_the_add_button(self):
        for opening in LOST:
            with self.subTest(opening):
                _, (shown,) = play(SessionState(), line(10, options_open=True, **opening))
                self.assertEqual((opened(shown), shown.rank, shown.execution["target_id"]), (HIGHLIGHT, 7, "cart-add"))

    def test_with_the_options_dialog_not_known_4_2_opens_as_before(self):
        for opening in LOST:
            with self.subTest(opening):
                _, (shown,) = play(SessionState(), line(10, **opening))
                self.assertEqual((opened(shown), shown.execution["target_id"]), (HIGHLIGHT, None))
                _, (shown,) = play(SessionState(), line(10, tags={APPROACH: True}, **opening))
                self.assertEqual(opened(shown), LARGE_TEXT, "the 2-1 ask's rank 6 before 4-2's 7")

    def test_on_the_review_screen_a_pause_points_at_the_order_button(self):
        for options_open in (False, None):
            for cart in (None, 0, 1):
                with self.subTest(options_open=options_open, cart=cart):
                    _, (shown,) = play(SessionState(), line(10, screen="review", options_open=options_open,
                                                            cart_items=cart, pause_s=P.lost_pause_s))
                    self.assertEqual((opened(shown), shown.execution["target_id"]), (HIGHLIGHT, "order-submit"))

    def test_a_kept_highlight_keeps_its_target_and_a_changed_target_withdraws_it(self):
        # The target of a window (execution()), then a 4-2 held on [담기] (cart-add): the same target keeps it with its
        # answer; another target, or none, withdraws it without shutting its screen scope.
        from app.modules.decision.rule_table import execution
        from app.modules.sessions.service import support_answer
        menu = line(10, taps=0, options_open=False, cart_items=1, pause_s=P.lost_pause_s)
        self.assertEqual(execution(HIGHLIGHT, menu)["target_id"], "review-open")
        self.assertEqual(execution(HIGHLIGHT, replace(menu, options_open=True))["target_id"], "cart-add")
        self.assertIsNone(execution(HIGHLIGHT, replace(menu, cart_items=0))["target_id"], "an empty cart: none")
        self.assertIsNone(execution(HIGHLIGHT, replace(menu, cart_items=None))["target_id"], "a cart not known: none")
        self.assertIsNone(execution(HIGHLIGHT, replace(menu, options_open=None))["target_id"], "as before")
        self.assertEqual(execution(HIGHLIGHT, replace(menu, screen="review"))["target_id"], "order-submit")
        dialog = line(10, taps=0, options_open=True, cart_items=0, pause_s=P.lost_pause_s)
        later = replace(dialog, t=11, pause_s=P.lost_pause_s + 1)
        held, (shown, kept) = play(SessionState(first_press=True), dialog, later)
        self.assertEqual((shown.transition, kept.transition, kept.decision_id), ("open", "keep", shown.decision_id))
        self.assertEqual(support_answer(kept, later).target_id, "cart-add")
        for changed in (replace(menu, t=12, taps_segment=1, pause_s=0.0), replace(menu, t=12, cart_items=0),
                        replace(menu, t=12, cart_items=None), replace(menu, t=12, options_open=None)):
            with self.subTest(target=execution(HIGHLIGHT, changed)["target_id"], cart=changed.cart_items,
                              options_open=changed.options_open):
                after, (gone,) = play(held, changed)
                self.assertEqual((gone.transition, gone.reason, gone.decision_id),
                                 ("withdraw", "withdraw condition target_changed", shown.decision_id))
                self.assertEqual((after.held, [w for w in after.withdrawn if w["support"] == HIGHLIGHT]), (None, []),
                                 "its screen scope stays open")

    def test_after_add_the_highlight_goes_and_a_pause_on_the_menu_opens_a_new_one_on_the_review_button(self):
        # Review of #107 on 3e2a1bd (minor 8): a pause in the options dialog opens 4-2 on [담기]; the [담기] press (the
        # dialog closed, one item) withdraws it; a later pause on the plain menu with that item opens 4-2 on
        # [주문 확인] under a new id.
        from app.modules.sessions.service import support_answer
        steps = (line(10, taps=0, options_open=True, cart_items=0, pause_s=P.lost_pause_s),
                 line(11, options_open=False, cart_items=1, pause_s=0.0),
                 line(19, taps=0, options_open=False, cart_items=1, pause_s=P.lost_pause_s))
        _, decisions = play(SessionState(first_press=True), *steps)
        self.assertEqual([(d.transition, d.decision_id) for d in decisions],
                         [("open", "d0001"), ("withdraw", "d0001"), ("open", "d0002")])
        self.assertEqual([(a.name, a.target_id) for a in map(support_answer, decisions, steps)],
                         [(HIGHLIGHT, "cart-add"), (None, None), (HIGHLIGHT, "review-open")])

    def test_a_back_opens_the_add_highlight_once_in_a_screen_visit(self):
        # Items added one after another within touch_span_s of the back. The highlight the back opened goes with the
        # first [담기]; the back does not open it again in that visit, a pause still does, and the next visit's back
        # does too.
        back = {"backs_recent": P.lost_back_min}
        state, decisions = play(SessionState(first_press=True),
                                line(10, options_open=False, cart_items=1, **back),
                                line(11, options_open=True, cart_items=1, **back),
                                line(12, options_open=False, cart_items=2, **back),
                                line(13, options_open=True, cart_items=2, **back),
                                line(14, options_open=False, cart_items=3, **back))
        self.assertEqual([(d.transition, d.decision_id) for d in decisions],
                         [("none", None), ("open", "d0001"), ("withdraw", "d0001"), ("none", None), ("none", None)])
        self.assertEqual(decisions[1].cues["held_by"], ["back"])
        state, (paused,) = play(state, line(22, taps=0, options_open=True, cart_items=3, pause_s=P.lost_pause_s))
        self.assertEqual((paused.transition, paused.decision_id, paused.cues["held_by"]), ("open", "d0002", ["pause"]))
        _, (review, menu) = play(state, line(23, screen="review", cart_items=3, progress_segment=True),
                                 line(24, options_open=True, cart_items=3, **back))
        self.assertEqual((review.transition, menu.transition, menu.cues["held_by"]), ("withdraw", "open", ["back"]),
                         "a new screen visit: the back opens it again")

    def test_a_highlight_kept_in_a_window_that_is_not_measurable_answers_its_own_target(self):
        # One id, one target, also without a face or a press.
        from app.modules.sessions.service import support_answer
        dialog = line(10, taps=0, options_open=True, cart_items=0, pause_s=P.lost_pause_s)
        held, (shown,) = play(SessionState(first_press=True), dialog)
        for quiet in (replace(dialog, t=11, measurable=False, options_open=False, cart_items=1),
                      replace(dialog, t=11, measurable=False, screen="review", steps_left=1)):
            with self.subTest(screen=quiet.screen, options_open=quiet.options_open):
                _, (kept,) = play(held, quiet)
                answer = support_answer(kept, quiet)
                self.assertEqual((kept.transition, answer.decision_id, answer.target_id, answer.steps_left),
                                 ("keep", shown.decision_id, "cart-add", quiet.steps_left))

    def test_a_highlight_on_the_order_button_goes_on_a_back_and_a_pause_on_the_menu_opens_a_new_one(self):
        # A highlight on [주문하기] goes when the customer goes back, and a pause on the menu opens a new one on
        # [주문 확인].
        review = line(10, screen="review", taps=0, options_open=False, cart_items=1, pause_s=P.lost_pause_s)
        state, (shown,) = play(SessionState(first_press=True), review)
        self.assertEqual((opened(shown), shown.execution["target_id"]), (HIGHLIGHT, "order-submit"))
        state, (gone,) = play(state, line(11, options_open=False, cart_items=1, backs_recent=1, pause_s=0.0))
        self.assertEqual((gone.transition, gone.reason), ("withdraw", "withdraw condition target_changed"))
        _, (again,) = play(state, line(19, taps=0, options_open=False, cart_items=1, backs_recent=0,
                                       pause_s=P.lost_pause_s))
        self.assertEqual((again.transition, again.decision_id, again.execution["target_id"]),
                         ("open", "d0002", "review-open"))

    def test_a_highlight_left_without_a_target_goes_and_the_help_ring_can_open(self):
        # The options dialog closed without adding (empty cart): the 4-2 held on [담기] has no target left and goes, so
        # the rank-8 2-1 help ring, which a held 4-2 keeps out (_transition), opens with the face still close (the
        # 크게 보기 ask lapsed earlier in this screen visit).
        near = {APPROACH: True}
        lapse = 10 + P.no_response_s
        state, (ask,) = play(SessionState(), line(10, tags=near))
        self.assertEqual(opened(ask), LARGE_TEXT)
        state, (highlight,) = play(state, line(lapse, taps=0, tags=near, options_open=True, cart_items=0,
                                               pause_s=P.lost_pause_s))
        self.assertEqual((opened(highlight), highlight.execution["target_id"]), (HIGHLIGHT, "cart-add"),
                         "the ask lapsed; no ring inside the dialog")
        state, (closed,) = play(state, line(lapse + 1, tags=near, options_open=False, cart_items=0))
        self.assertEqual((closed.transition, closed.reason), ("withdraw", "withdraw condition target_changed"))
        _, (ring,) = play(state, line(lapse + 2, taps=0, tags=near, options_open=False, cart_items=0))
        self.assertEqual((opened(ring), ring.execution["target_id"]), (LARGE_VIEW, "support-toggle"))


def phone_line(t, measurable=True, name="none", status=True, tag=PHONE, taps=0, **fields):
    """A window with one scene tag (phone_use unless tag says otherwise) and the situation name; no press by default
    (the engine's phone_use holds only in a window without touches)."""
    inp = line(t, taps=taps, tags={tag: status}, **fields)
    return replace(inp, measurable=measurable, situation={**inp.situation, "name": name})


class PhonePathTests(unittest.TestCase):
    """3-2's phone path as the vision rule table has it (#98, rule_table_v0.phone_path and decide 0''): the scene tag
    phone_use true opens the same rank-2 wait as the companion tag and, alone, opens or keeps that wait in a window
    that is not measurable, where no other row runs (review of PR #107 on 3971d64)."""

    def test_phone_use_alone_opens_the_wait_with_the_hold_timer(self):
        _, (d,) = play(SessionState(), phone_line(10.0))
        self.assertEqual((d.transition, d.support, d.scene, d.cues, d.session_signal),
                         ("open", WAIT, "3-2", {"path": PHONE}, {"name": HOLD_TIMER}))
        self.assertEqual(d.form(), ("none", False))

    def test_the_cues_name_the_paths_that_hold(self):
        for name, status, cues in ((QUEUE, True, {"path": PHONE}), (UNKNOWN, True, {"path": PHONE}),
                                   (BUSY, True, {"tag": BUSY, "path": PHONE}), (BUSY, UNKNOWN, {"tag": BUSY})):
            with self.subTest(name=name, status=status):
                _, (d,) = play(SessionState(), phone_line(10.0, name=name, status=status))
                self.assertEqual((d.transition, d.scene, d.cues), ("open", "3-2", cues))
        for status in (False, UNKNOWN):
            with self.subTest(status=status):
                _, (d,) = play(SessionState(), phone_line(10.0, status=status))
                self.assertEqual(d.transition, "none", "no path without a true phone_use")

    def test_the_phone_wait_ranks_with_the_other_rows(self):
        lost = {"backs_recent": 1}
        _, decisions = play(SessionState(), phone_line(10.0, status=False, **lost), phone_line(11.0, **lost),
                            phone_line(12.0, status=False, taps=1, **lost), phone_line(13.0, status=False, **lost))
        self.assertEqual([(d.transition, d.scene) for d in decisions],
                         [("open", "4-2"), ("replace", "3-2"), ("withdraw", None), ("open", "4-2")])
        ask = {"gaze": True, "fixes_recent": P.tremor_miss_min, "misses_recent": 0}
        state, decisions = play(SessionState(), phone_line(10.0, status=False, **ask), phone_line(11.0, **ask))
        self.assertEqual([(d.transition, d.scene) for d in decisions], [("open", "4-1"), ("replace", "3-2")])
        self.assertEqual(state.held.support, WAIT)

    def test_a_window_that_is_not_measurable_lets_only_the_phone_wait_through(self):
        state, (d1, d2) = play(SessionState(), phone_line(5.0, measurable=False), phone_line(6.0, measurable=False))
        self.assertEqual((d1.transition, d1.support, d1.session_signal), ("open", WAIT, {"name": HOLD_TIMER}))
        self.assertEqual((d2.transition, d2.decision_id, d2.session_signal),
                         ("keep", d1.decision_id, {"name": HOLD_TIMER}))
        state = react(state, "refuse", decision_id=d1.decision_id)
        pause = {"pause_s": P.lost_pause_s + 1.0}
        _, (d3,) = play(state, phone_line(20.0, measurable=False, **pause))
        self.assertEqual((d3.transition, d3.support), ("none", None), "no 4-2 in a phone-only window")
        _, (d4, d5) = play(state, phone_line(20.0, **pause), phone_line(21.0, measurable=False, **pause))
        self.assertEqual((d4.transition, d4.scene), ("open", "4-2"), "measurable: the 4-2 row runs")
        self.assertEqual((d5.transition, d5.decision_id, d5.session_signal), ("keep", d4.decision_id, None),
                         "the wait refused: the 4-2 stays")
        _, (q, w) = play(SessionState(), phone_line(5.0, status=False, backs_recent=1),
                         phone_line(6.0, measurable=False))
        self.assertEqual([(d.transition, d.scene) for d in (q, w)], [("open", "4-2"), ("replace", "3-2")])

    def test_another_true_scene_tag_does_not_pass_a_window_that_is_not_measurable(self):
        _, (h, k) = play(SessionState(), phone_line(5.0), phone_line(6.0, measurable=False, tag=AID_USE))
        self.assertEqual((h.support, k.transition, k.session_signal), (WAIT, "keep", None))
        _, (d,) = play(SessionState(), phone_line(5.0, measurable=False, tag=AID_USE, pause_s=P.lost_pause_s + 1.0))
        self.assertEqual(d.transition, "none")


if __name__ == "__main__":
    unittest.main()
