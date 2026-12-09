"""Scenes 1-1, 1-2, 2-1, 2-2 and 4-1 through real /features and engine bodies (DECISION_SEND_SUPPORT on and off)."""

import unittest
from datetime import datetime, timezone
from unittest.mock import patch
from uuid import uuid4

from app.common.config.settings import Settings
from app.infrastructure.external.ai_client import AiEngineClient
from app.modules.decision.schemas import PILOT_PARAMS, STALE
from app.modules.decision.service import DecisionService
from app.modules.sessions.tests.test_vision_windows import (
    CONTRACT_TOUCH, PLACEHOLDER_BYTES, PLACEHOLDER_SUPPORT, FeaturesAppCase, at, engine_body, interaction_block,
    touch_body,
)
from app.modules.voice.schemas import VoiceInterpretation

# The pilot block with no pause (no 4-2 by pause) and voice ordering off (interaction_block has it on).
PLAIN = {"since_last_input_excluding_system_busy_ms": None, "voice_enabled": False}


def server_clock_moves():
    """Wait until the server's UTC clock reads later than now, so every server time taken before this call (a voice
    request's accepted_at, the received_at of an engine window) is strictly earlier than every one taken after it. The
    backend compares such times (DecisionService.retire_previous_voice), and this PC's clock may tick only every 1 to
    16 ms, so two steps of a test can otherwise share one server time."""
    moment = datetime.now(timezone.utc)
    while datetime.now(timezone.utc) <= moment:
        pass


def signals(fixes=0, zooms=0, can_offer=True, **changes):
    """touch.scene_signals as the order screen sends it (schema touch-scene-signals-pilot-v1)."""
    return {"schema_version": "touch-scene-signals-pilot-v1", "near_miss_fix_count": fixes,
            "zoom_attempt_count": zooms, "can_offer": can_offer, **changes}


def asked(name, preset="none", steps_left=2, **fields):
    """The switch-on answer of an ask by the rule table, opened as the session's first decision."""
    return {"preset": preset, "requires_confirmation": True, "decided_by": "rule_placeholder", "name": name,
            "decision_id": "d0001", "steps_left": steps_left, **fields}


class SceneCase(FeaturesAppCase):
    """Engine windows that carry scene tags, and /features bodies with the pilot blocks."""

    def engine_tags(self, end_s, session_id=None, name="none", gaze=True, face_seen=True, change=None, **statuses):
        """An engine window with these scene tags; change = the frame of the main_user_changed event in the evidence
        of its user_changed tag (the engine's event id main_user_changed@<frame>)."""
        session_id = session_id or self.session_id
        body = engine_body(session_id, end_s, name, gaze, face_seen)

        def evidence(tag):
            return [] if tag != "user_changed" or change is None else [
                {"event_id": f"main_user_changed@{change}", "obs": obs, "value": value, "t": float(end_s)}
                for obs, value in (("track", 2), ("previous_track", 1))]

        body["observations"]["scene_tags"] = [{"name": tag, "status": status, "unknown_reason": None,
                                               "evidence": evidence(tag)} for tag, status in statuses.items()]
        response = self.client.post(f"/api/v1/sessions/{session_id}/vision-windows", json=body)
        self.assertEqual(response.status_code, 202)

    def window(self, start_s, end_s, session_id=None, signals=None, **touch):
        """(response, record) of one /features window; signals = its touch.scene_signals block."""
        session_id = session_id or self.session_id
        body = touch_body(start_s, end_s, **touch)
        if signals is not None:
            body["touch"]["scene_signals"] = signals
        response = self.client.post(f"/api/v1/sessions/{session_id}/features", json=body)
        self.assertEqual(response.status_code, 200)
        return response, self.repository.windows(session_id)[-1]

    def step(self, start_s, end_s, tags=None, session_id=None, **touch):
        """An engine window with these scene tags ending 1 s before end_s (in this touch window's bound), then the
        /features window start_s..end_s. (response, record)."""
        if tags is not None:
            self.engine_tags(end_s - 1, session_id=session_id, **tags)
        return self.window(start_s, end_s, session_id=session_id, **touch)

    def support(self, *args, **kwargs):
        return self.step(*args, **kwargs)[0].json()["support"]


class SwitchOn:
    def settings(self):
        return Settings(_env_file=None, openai_api_key=None, decision_send_support=True)


class SceneTagsOnTests(SwitchOn, SceneCase):
    def test_the_tags_of_both_engine_windows_in_the_bound_reach_the_input_line(self):
        self.window(0, 2)
        self.engine_tags(1, seated_height=True, user_changed=True)
        self.engine_tags(2, seated_height=False, user_changed=False, face_approach="unknown")
        _, record = self.window(2, 4)
        self.assertEqual(record.inputs["situation"]["tags"], [
            {"name": "seated_height", "status": True, "t": at(1).timestamp()},
            {"name": "face_approach", "status": "unknown", "t": None},
            {"name": "user_changed", "status": True, "t": at(1).timestamp()},
        ])
        self.assertEqual(record.vision_window["scene_tags"][0]["status"], False, "the record keeps the latest's own")


class SceneTagsOffTests(SceneCase):
    def test_with_the_switch_off_the_situation_carries_no_tags(self):
        self.window(0, 2)
        self.engine_tags(1, seated_height=True)
        _, record = self.window(2, 4)
        self.assertNotIn("tags", record.inputs["situation"])

    def test_with_the_switch_off_phone_use_opens_no_wait(self):
        _, record = self.step(0, 2, taps=0, tags={"phone_use": True})
        self.assertEqual((record.decision["transition"], record.decision["support"]), ("none", None))


class PhonePathOnTests(SwitchOn, SceneCase):
    """3-2's phone path over HTTP (review of PR #107 on 3971d64): phone_use true in an engine window opens the 3-2 wait
    in a /features window without touches, with the situation none, whether the engine saw a face (measurable) or not
    (the phone path's exception for a window that is not measurable); the companion tag is the control."""

    def test_phone_use_alone_opens_the_wait_without_a_touch(self):
        wait = {"preset": "none", "requires_confirmation": False, "decided_by": "rule_placeholder",
                "name": "wait_hold_timer", "decision_id": "d0001", "steps_left": 2}
        for tags, measurable in (({"phone_use": True}, True), ({"phone_use": True, "face_seen": False}, False),
                                 ({"name": "consulting_companion"}, True)):
            with self.subTest(**tags):
                session_id = self.new_session()
                response, record = self.step(0, 2, session_id=session_id, taps=0, tags=tags)
                self.assertEqual(record.inputs["measurable"], measurable)
                self.assertEqual(response.json()["support"], wait)
                self.assertEqual(record.decision["scene"], "3-2")
                if "phone_use" in tags:
                    self.assertEqual(record.inputs["situation"]["tags"],
                                     [{"name": "phone_use", "status": True, "t": at(1).timestamp()}])

    def test_without_phone_use_true_the_window_opens_nothing(self):
        for status in (False, "unknown"):
            with self.subTest(status=status):
                session_id = self.new_session()
                response, _ = self.step(0, 2, session_id=session_id, taps=0, tags={"phone_use": status})
                self.assertEqual(response.json()["support"], PLACEHOLDER_SUPPORT)


class StartAsksOnTests(SwitchOn, SceneCase):
    """1-2 and 1-1 over HTTP: asked by name, preset none; 1-2 after the session's first press, 1-1 also without one
    (WheelchairOnTests)."""

    def test_the_low_screen_ask_answers_its_name(self):
        self.assertEqual(self.support(0, 2, taps=0, tags={"seated_height": True}), PLACEHOLDER_SUPPORT,
                         "no press in the session yet")
        self.assertEqual(self.support(2, 4, tags={"seated_height": True}), asked("lower_screen"))

    def test_the_voice_ask_answers_its_name_on_the_menu(self):
        self.assertEqual(self.support(0, 2, screen="review", tags={"aid_use": True}), PLACEHOLDER_SUPPORT)
        self.assertEqual(self.support(2, 4, tags={"aid_use": True}), asked("voice_order"))

    def test_the_asks_wait_while_the_options_dialog_is_open(self):
        for name, tag in (("lower_screen", "seated_height"), ("voice_order", "aid_use")):
            with self.subTest(name):
                session_id = self.new_session()
                held_back = self.support(0, 2, session_id=session_id, tags={tag: True},
                                         interaction=interaction_block(options_open=True, **PLAIN))
                self.assertEqual(held_back, PLACEHOLDER_SUPPORT, "the press opened the options dialog")
                self.assertEqual(self.support(2, 4, session_id=session_id, taps=0, tags={tag: True},
                                              interaction=interaction_block(options_open=False, **PLAIN)),
                                 asked(name), "the window after it closes")

    def test_the_asks_wait_while_the_screen_cannot_show_an_ask(self):
        for name, tag in (("lower_screen", "seated_height"), ("voice_order", "aid_use")):
            with self.subTest(name):
                session_id = self.new_session()
                response, record = self.step(0, 2, session_id=session_id, tags={tag: True},
                                             signals=signals(can_offer=False))
                self.assertEqual((response.json()["support"], record.inputs["can_offer"]), (PLACEHOLDER_SUPPORT, False),
                                 "a sheet, a message or voice ordering keeps the screen from showing it")
                self.assertEqual(self.support(2, 4, session_id=session_id, taps=0, tags={tag: True},
                                              signals=signals(can_offer=True)), asked(name), "the window after it can")

    def test_a_lapsed_low_screen_ask_is_not_asked_again_after_menu_review_menu(self):
        tags = {"seated_height": True}
        self.assertEqual(self.support(0, 2, tags=tags)["name"], "lower_screen")
        end = 2 + PILOT_PARAMS.no_response_s
        answers = [self.support(end - 2, end, tags=tags), self.support(end, end + 2, screen="review", tags=tags),
                   self.support(end + 2, end + 4, tags=tags)]
        self.assertEqual(answers, [PLACEHOLDER_SUPPORT] * 3)
        self.assertEqual(self.repository.windows(self.session_id)[1].timed_out, "d0001")


class PressSpanOnTests(SwitchOn, SceneCase):
    """Under the switch a press is read over the window's pairing span, the span of the engine windows it reads: a
    window without a press or a face is measurable when an earlier touch window with a press ended inside that span
    (a cue that first reaches the window after the press still meets it). The rows still read this window's own
    presses."""

    def test_a_cue_that_first_reaches_the_window_after_the_press_opens_the_voice_ask(self):
        # A press at 10.2 s in the touch window (10, 11]; aid_use true first in an engine segment ending 11.5 s, which
        # the touch window (11, 12] reads; that window holds no press, and no engine window saw a face.
        _, pressed = self.window(10, 11)
        self.assertEqual((pressed.inputs["measurable"], pressed.decision["transition"]), (True, "none"), "no tag yet")
        self.engine_tags(11.5, face_seen=False, aid_use=True)
        response, record = self.window(11, 12, taps=0)
        self.assertEqual((record.inputs["measurable"], record.inputs["taps_segment"]), (True, 0))
        self.assertEqual(response.json()["support"], asked("voice_order"))

    def test_a_press_window_that_ended_at_the_spans_lower_bound_does_not_count(self):
        # The touch window (11, 12] was skipped: (12, 13] reads back to 11 s, where the press window ended.
        self.window(10, 11)
        self.engine_tags(12.5, face_seen=False, aid_use=True)
        response, record = self.window(12, 13, taps=0)
        self.assertEqual((record.inputs["measurable"], record.decision["transition"]), (False, "none"))
        self.assertEqual(response.json()["support"], PLACEHOLDER_SUPPORT)

    def test_the_request_that_confirms_a_clock_move_does_not_borrow_a_press_of_the_timeline_before(self):
        # The frontend clock is set back by 2,000 s, so the two timelines overlap in time. The
        # window (1008, 1009] confirms the move; before it is placed, the old timeline's press window ending 1008.5 s
        # lies in its span (1007, 1009). Its pause would open 4-2 if that window were measurable.
        clock = {"now": 0.0}
        self.client.app.state.decision_service._now = lambda: clock["now"]   # the server time passed, moved here

        def send(start_s, end_s, passed=1.0, **touch):
            clock["now"] += passed
            return self.window(start_s, end_s, **touch)

        send(1007.5, 1008.5)                                          # a press on the timeline before
        send(3007.5, 3008.5, taps=0, passed=2000.0)
        send(1006, 1007, taps=0)                                      # off that timeline: recorded only
        paused = interaction_block(since_last_input_excluding_system_busy_ms=int(PILOT_PARAMS.lost_pause_s * 1000))
        response, record = send(1008, 1009, taps=0, interaction=paused)   # follows it: the new epoch starts here
        self.assertEqual((record.epoch, record.jev == STALE, record.inputs["pause_s"]),
                         (1, False, PILOT_PARAMS.lost_pause_s))
        self.assertEqual((record.inputs["measurable"], record.decision["transition"]), (False, "none"))
        self.assertEqual(response.json()["support"], PLACEHOLDER_SUPPORT)


class PressSpanOffTests(SceneCase):
    def test_with_the_switch_off_an_earlier_press_is_not_read(self):
        with patch.object(DecisionService, "pressed_before") as lookup:
            self.window(10, 11)
            self.engine_tags(11.5, face_seen=False, aid_use=True)
            response, record = self.window(11, 12, taps=0)
        lookup.assert_not_called()
        self.assertTrue(response.content.endswith(PLACEHOLDER_BYTES), response.content)
        self.assertEqual((record.ai, record.inputs["measurable"], record.decision["transition"]),
                         ("unmeasurable", False, "none"))


class WheelchairOnTests(SwitchOn, SceneCase):
    """A wheelchair behind aid_use also opens 1-2; any other class opens 1-1 (the engine's head-centre reading)."""

    def aid_window(self, end_s, cls, seated, face_seen=True):
        body = engine_body(self.session_id, end_s, "none", face_seen=face_seen)
        body["observations"]["scene_tags"] = [
            {"name": "seated_height", "status": seated, "unknown_reason": None, "evidence": []},
            {"name": "aid_use", "status": True, "unknown_reason": None, "evidence": [
                {"event_id": f"aid_head@{end_s}", "obs": "aid_head_median", "value": 0.8, "t": float(end_s)},
                {"event_id": f"aid_head@{end_s}", "obs": "rows", "value": 5, "t": float(end_s)},
                {"event_id": f"aid_head@{end_s}", "obs": "aid_class", "value": cls, "t": float(end_s)}]}]
        self.assertEqual(self.client.post(f"/api/v1/sessions/{self.session_id}/vision-windows", json=body).status_code,
                         202)

    def test_a_wheelchair_asks_the_low_screen_and_a_crutch_asks_voice_ordering(self):
        for cls, seated, name in (("wheelchair", False, "lower_screen"), ("wheelchair", "unknown", "lower_screen"),
                                  ("crutch", False, "voice_order")):
            with self.subTest(cls=cls, seated=seated):
                self.session_id = self.new_session()
                self.aid_window(1, cls, seated)
                response, record = self.window(0, 2)
                self.assertEqual(response.json()["support"], asked(name))
                aid = next(t for t in record.inputs["situation"]["tags"] if t["name"] == "aid_use")
                self.assertEqual(aid, {"name": "aid_use", "status": True, "t": at(1).timestamp(), "aid_class": cls,
                                       "wheelchair_seen": cls == "wheelchair", "at_screen": True})

    def test_a_cane_in_a_session_with_no_press_and_a_face_seen_gets_the_voice_ask(self):
        # A customer with a crutch or a cane may not be able to touch the screen. Nothing has
        # been pressed in the session; the order screen can show the ask (can_offer true).
        self.aid_window(1, "cane", False)
        response, record = self.window(0, 2, taps=0, signals=signals(can_offer=True))
        self.assertEqual((record.inputs["measurable"], record.inputs["taps_segment"], record.inputs["can_offer"]),
                         (True, 0, True), "measurable by the face seen")
        self.assertEqual(response.json()["support"], asked("voice_order"))
        self.assertFalse(self.repository.state(self.session_id).first_press, "the ask is not a press")

    def test_without_a_press_the_aid_of_the_person_who_left_does_not_ask_the_next_customer(self):
        # One touch window reads two engine windows: in the earlier one a cane (its user leaving, or passing by without
        # a face), in the latest the next customer's face and no aid. With a press the bound counts as before.
        for face_before in (True, False):
            for taps, expected in ((0, PLACEHOLDER_SUPPORT), (1, asked("voice_order"))):
                with self.subTest(face_before=face_before, taps=taps):
                    self.session_id = self.new_session()
                    self.aid_window(1, "cane", False, face_seen=face_before)
                    self.engine_tags(2, face_seen=True, aid_use=False)
                    response, record = self.window(0, 2, taps=taps, signals=signals(can_offer=True))
                    self.assertTrue(record.inputs["measurable"])
                    self.assertEqual(response.json()["support"], expected)

    def test_a_wheelchair_with_no_face_and_no_press_still_shuts_voice_ordering_for_the_session(self):
        # Review of #107 on 444138b: a wheelchair read in (0, 1] with no face and no press, then a cane and the first
        # press in (2, 3] of the same session: no voice ask; a new session's cane and first press: the voice ask.
        self.aid_window(1, "wheelchair", False, face_seen=False)
        response, record = self.window(0, 1, taps=0)
        self.assertEqual((record.inputs["measurable"], response.json()["support"]), (False, PLACEHOLDER_SUPPORT))
        self.aid_window(3, "cane", False)
        response, _ = self.window(2, 3)
        self.assertEqual(response.json()["support"], PLACEHOLDER_SUPPORT)
        self.session_id = self.new_session()
        self.aid_window(3, "cane", False)
        response, _ = self.window(2, 3)
        self.assertEqual(response.json()["support"], asked("voice_order"))

    def test_a_late_wheelchair_and_cane_read_by_one_first_press_shut_voice_ordering_for_the_session(self):
        # Review of #107 on 653d140: a touch-less (0, 1] first, then a wheelchair ending at 1 s and a cane ending at 2 s
        # with no face, both read by the first press in (1, 2]: no voice ask, then or later in the session; the order
        # reversed: the low screen (the freshest class); a new session's cane alone: the voice ask.
        def first_press(*classes):
            self.session_id = self.new_session()
            self.window(0, 1, taps=0)
            for end_s, cls in classes:
                self.aid_window(end_s, cls, False, face_seen=False)
            return self.window(1, 2)

        response, record = first_press((1, "wheelchair"), (2, "cane"))
        self.assertEqual(response.json()["support"], PLACEHOLDER_SUPPORT)
        aid = next(t for t in record.inputs["situation"]["tags"] if t["name"] == "aid_use")
        self.assertEqual((aid["aid_class"], aid["wheelchair_seen"]), ("cane", True))
        self.aid_window(3, "cane", False)
        response, _ = self.window(2, 3)
        self.assertEqual(response.json()["support"], PLACEHOLDER_SUPPORT, "the same session's next cane and press")
        response, _ = first_press((1, "cane"), (2, "wheelchair"))
        self.assertEqual(response.json()["support"], asked("lower_screen"))
        response, _ = first_press((2, "cane"))
        self.assertEqual(response.json()["support"], asked("voice_order"))


class NewCustomerOnTests(SwitchOn, SceneCase):
    """2-2 over HTTP: the engine's user_changed window, the session's own cart, the next press."""

    def add_to_cart(self, version=0):
        response = self.client.post(f"/api/v1/sessions/{self.session_id}/cart/items", json={
            "product_id": "americano", "temperature": "iced", "quantity": 1, "expected_version": version,
        }, headers={"Idempotency-Key": str(uuid4())})
        self.assertEqual(response.status_code, 200)

    def test_a_change_in_a_stretch_that_is_not_measurable_opens_the_question_at_the_next_press_once(self):
        # The first press; the touch window (0, 2] after it was skipped, so the press window ended at the lower bound of
        # the quiet window's pairing span (0, 4], not inside it: that stretch has no press and no face.
        self.window(-2, 0)
        self.add_to_cart()
        self.engine_tags(2, face_seen=False)                              # the engine segment before, delivered
        self.engine_tags(3, face_seen=False, change=40, user_changed=True)   # the next customer, no face in the window
        _, quiet = self.window(2, 4, taps=0)
        self.assertEqual((quiet.inputs["measurable"], quiet.decision["transition"]), (False, "none"))
        self.engine_tags(4, change=40, user_changed=True)                 # the same change in the next engine window
        response, record = self.window(4, 6)
        self.assertEqual(response.json()["support"], asked("continue_or_new_order"))
        self.assertEqual(record.inputs["cart_items"], 1)
        end = 6 + PILOT_PARAMS.no_response_s
        later = []
        for s in range(6, int(end) + 4, 2):
            if s == 6:
                self.engine_tags(6, change=40, user_changed=True)         # and once more, after the question
            later.append(self.window(s, s + 2)[0].json()["support"])
        self.assertEqual([s.get("decision_id") for s in later[:4]], ["d0001"] * 4, "held until it lapses")
        self.assertEqual(later[-2:], [PLACEHOLDER_SUPPORT] * 2, "not asked again")

    def test_a_new_customer_walking_up_in_a_measurable_window_gets_the_question_at_the_first_press(self):
        # Scene 2-2: the engine starts the new customer's face-size reference only after that customer's own press and
        # settling, so face_approach is unknown during the walk-up. The measurable window without a press opens nothing
        # and keeps the change; the first press opens 2-2.
        self.window(0, 2)                                                 # the first customer's press
        self.add_to_cart()
        self.engine_tags(2)                                               # the engine segment before, delivered
        self.engine_tags(3, change=40, user_changed=True)                 # the next customer
        self.engine_tags(4, face_approach="unknown")                      # walking up: no reference for this face yet
        response, record = self.window(2, 4, taps=0)
        self.assertEqual((record.inputs["measurable"], record.decision["transition"], response.json()["support"]),
                         (True, "none", PLACEHOLDER_SUPPORT))
        self.engine_tags(6, face_approach="unknown")
        response, record = self.window(4, 6)
        self.assertEqual(response.json()["support"], asked("continue_or_new_order"))

    def voice(self, text="아메리카노 한 잔 주세요"):
        """One voice request of the session through the voice API, waited for until its reading has ended. The server
        clock moves before and after it (server_clock_moves), so its accepted_at is strictly after every server time of
        the steps before it (a change event's arrival) and strictly before every one of the steps after it."""
        server_clock_moves()
        base = f"/api/v1/sessions/{self.session_id}/voice/requests"
        response = self.client.post(base, json={"text": text, "alternatives": [], "screen_id": "menu"},
                                    headers={"Idempotency-Key": str(uuid4())})
        self.assertEqual(response.status_code, 202)
        status = None
        for _ in range(100):
            status = self.client.get(f"{base}/{response.json()['request_id']}").json()["status"]
            if status not in ("accepted", "processing"):
                break
        self.assertNotIn(status, ("accepted", "processing"))
        server_clock_moves()

    def test_a_new_customers_first_voice_input_opens_the_question_without_a_press(self):
        # Voice ordering on (the pilot block's voice_enabled): the new customer only speaks. The voice request the server
        # accepted since the previous window is that customer's first action, as a press is.
        voice_on = interaction_block(options_open=False, since_last_input_excluding_system_busy_ms=None)
        self.window(0, 2)                                                 # the first customer's press
        self.add_to_cart()
        self.engine_tags(2)                                               # the engine segment before, delivered
        self.engine_tags(3, change=40, user_changed=True)                 # the next customer
        self.engine_tags(4)                                               # the face seen: the window is measurable
        response, record = self.window(2, 4, taps=0, interaction=voice_on)
        self.assertEqual((record.inputs["voice_inputs"], record.decision["transition"], response.json()["support"]),
                         (0, "none", PLACEHOLDER_SUPPORT), "no press and no voice input: the event waits")
        self.voice()
        self.engine_tags(6)
        response, record = self.window(4, 6, taps=0, interaction=voice_on)
        self.assertEqual((record.inputs["voice_inputs"], record.inputs["cart_items"], record.inputs["measurable"]),
                         (1, 1, True))
        self.assertEqual(response.json()["support"], asked("continue_or_new_order"))
        self.engine_tags(8)
        _, record = self.window(6, 8, taps=0, interaction=voice_on)
        self.assertEqual(record.inputs["voice_inputs"], 0, "a request is counted in one window only")

    def voice_customer(self, voice_on):
        """The first customer's press and item, then the next customer's change event, pending; the window (2, 4] with
        a face and no press or voice input leaves it waiting."""
        self.window(0, 2)
        self.add_to_cart()
        self.engine_tags(2)
        self.engine_tags(3, change=40, user_changed=True)
        self.engine_tags(4)
        _, record = self.window(2, 4, taps=0, interaction=voice_on)
        self.assertEqual((record.inputs["voice_inputs"], record.decision["transition"]), (0, "none"))

    def test_a_voice_input_in_a_window_that_is_not_measurable_waits_for_the_next_measurable_one(self):
        voice_on = interaction_block(options_open=False, since_last_input_excluding_system_busy_ms=None)
        self.voice_customer(voice_on)
        self.voice()
        self.engine_tags(6, face_seen=False)                              # no face, no press in the span
        _, quiet = self.window(4, 6, taps=0, interaction=voice_on)
        self.assertEqual((quiet.inputs["measurable"], quiet.inputs["voice_inputs"], quiet.decision["transition"]),
                         (False, 1, "none"))
        self.engine_tags(8)                                               # the face is back
        response, record = self.window(6, 8, taps=0, interaction=voice_on)
        self.assertEqual((record.inputs["measurable"], record.inputs["voice_inputs"]), (True, 1))
        self.assertEqual(response.json()["support"], asked("continue_or_new_order"))
        self.engine_tags(10)
        _, record = self.window(8, 10, taps=0, interaction=voice_on)
        self.assertEqual(record.inputs["voice_inputs"], 0, "used once, by the measurable window")

    def test_an_utterance_the_order_screen_handled_itself_counts_as_a_voice_input_once(self):
        # "주문 확인" said to the order screen goes to the review screen without a voice API request; the screen lists
        # the utterance's id in touch.interaction voice_command_ids, a list that only grows.
        def said(*ids):
            return interaction_block(options_open=False, since_last_input_excluding_system_busy_ms=None,
                                     voice_command_ids=list(ids))

        self.voice_customer(said())
        self.engine_tags(6)
        response, record = self.window(4, 6, taps=0, interaction=said("u1"))
        self.assertEqual(record.inputs["voice_inputs"], 1)
        self.assertEqual(response.json()["support"], asked("continue_or_new_order"))
        self.engine_tags(8)
        self.assertEqual(self.window(6, 8, taps=0, interaction=said("u1"))[1].inputs["voice_inputs"], 0,
                         "the same id in a later window is not counted again")
        self.engine_tags(10)
        self.assertEqual(self.window(8, 10, taps=0, interaction=said("u1", "u2"))[1].inputs["voice_inputs"], 1)
        self.engine_tags(12)
        malformed = {**said(), "voice_command_ids": [3]}
        response = self.client.post(f"/api/v1/sessions/{self.session_id}/features",
                                    json=touch_body(10, 12, taps=0, interaction=malformed))
        self.assertEqual(response.status_code, 422, "a malformed list is refused: touch.interaction is validated (#106)")

    def test_a_window_that_arrived_before_a_voice_request_does_not_use_it(self):
        # Window A arrives and waits in analysis; meanwhile someone speaks; A ends with no change event pending yet and
        # does not use the request. The change event comes after the request: accepted before the change reached the
        # backend, the request is the previous customer's, so window B does not count it either and the event waits;
        # the customer's next action, a press, opens 2-2 in window C.
        voice_repository = self.client.app.state.voice_service._repository
        analyze = AiEngineClient.analyze

        async def analyze_while_the_customer_speaks(client, request):
            server_clock_moves()                            # the server clock moves past this request's arrival
            voice_repository.accept(self.session_id, uuid4(), "the next customer's utterance")
            server_clock_moves()                            # and past the acceptance, before the change event comes
            return await analyze(client, request)

        self.window(0, 2)                                                 # the first customer's press
        self.add_to_cart()
        self.engine_tags(2)
        self.engine_tags(4)
        with patch.object(AiEngineClient, "analyze", analyze_while_the_customer_speaks):
            _, a = self.window(2, 4, taps=0)
        self.assertEqual((a.inputs["measurable"], a.inputs["voice_inputs"], a.decision["transition"]), (True, 0, "none"))
        self.engine_tags(5, change=40, user_changed=True)                 # the change event reaches the backend
        self.engine_tags(6)
        response, b = self.window(4, 6, taps=0)
        self.assertEqual((b.inputs["measurable"], b.inputs["voice_inputs"], b.decision["transition"],
                          response.json()["support"]), (True, 0, "none", PLACEHOLDER_SUPPORT))
        self.assertEqual(self.repository.state(self.session_id).user_changed_pending, ["main_user_changed@40"])
        response, c = self.window(6, 8)                                   # the customer's next action, a press
        self.assertEqual((c.inputs["voice_inputs"], c.inputs["cart_items"]), (0, 1))
        self.assertEqual(response.json()["support"], asked("continue_or_new_order"))

    def held_low_screen_ask(self):
        """A pending change event with an item in the cart while the 1-2 ask d0001 is held, and one voice request."""
        self.window(0, 2)
        self.add_to_cart()
        self.engine_tags(2)
        self.engine_tags(3, change=40, user_changed=True)
        self.engine_tags(4, seated_height=True)
        self.assertEqual(self.window(2, 4, taps=0)[0].json()["support"]["name"], "lower_screen")
        self.voice()

    def test_a_voice_input_while_another_ask_is_held_waits_with_the_event_and_opens_2_2_after_it(self):
        self.held_low_screen_ask()
        self.engine_tags(6)
        response, record = self.window(4, 6, taps=0)
        self.assertEqual((record.inputs["voice_inputs"], record.decision["transition"], response.json()["support"]["name"]),
                         (1, "keep", "lower_screen"), "the held ask keeps 2-2 shut: the input waits with the event")
        self.assertEqual(self.client.post(f"/api/v1/sessions/{self.session_id}/support-reactions", json={
            "decision_id": "d0001", "support": "lower_screen", "reaction": "refuse"}).status_code, 204)
        self.engine_tags(8)
        response, record = self.window(6, 8, taps=0)
        self.assertEqual(record.inputs["voice_inputs"], 1)
        self.assertEqual(response.json()["support"], asked("continue_or_new_order", decision_id="d0002"))
        self.engine_tags(10)
        self.assertEqual(self.window(8, 10, taps=0)[1].inputs["voice_inputs"], 0, "used once, by the 2-2 window")

    def test_a_voice_input_in_a_window_that_only_withdraws_waits_with_the_event(self):
        self.held_low_screen_ask()
        voice_on = interaction_block(options_open=False, since_last_input_excluding_system_busy_ms=None)
        self.engine_tags(6)
        _, record = self.window(4, 6, taps=0, interaction=voice_on)           # voice ordering on: 1-2 goes
        self.assertEqual((record.inputs["voice_inputs"], record.decision["transition"]), (1, "withdraw"))
        self.engine_tags(8)
        response, record = self.window(6, 8, taps=0, interaction=voice_on)
        self.assertEqual(record.inputs["voice_inputs"], 1)
        self.assertEqual(response.json()["support"], asked("continue_or_new_order", decision_id="d0002"))

    def test_a_late_window_recorded_only_does_not_use_a_voice_input(self):
        voice_on = interaction_block(options_open=False, since_last_input_excluding_system_busy_ms=None)
        self.voice_customer(voice_on)
        self.voice()
        _, late = self.window(1, 3, taps=0, interaction=voice_on)          # ends before the window judged last
        self.assertEqual((late.jev, late.decision["transition"]), (STALE, "none"))
        self.engine_tags(6)
        response, record = self.window(4, 6, taps=0, interaction=voice_on)
        self.assertEqual((record.inputs["measurable"], record.inputs["voice_inputs"]), (True, 1))
        self.assertEqual(response.json()["support"], asked("continue_or_new_order"))

    def test_a_voice_input_without_an_event_changes_nothing_and_with_an_empty_cart_uses_the_event_up(self):
        voice_on = interaction_block(options_open=False, since_last_input_excluding_system_busy_ms=None)
        self.window(0, 2)                                                 # the first press, nothing in the cart
        self.engine_tags(2)
        self.voice()
        self.engine_tags(4)
        _, record = self.window(2, 4, taps=0, interaction=voice_on)
        self.assertEqual((record.inputs["voice_inputs"], record.decision["transition"]), (1, "none"), "no event")
        self.engine_tags(5, change=40, user_changed=True)                 # the next customer
        self.voice()
        self.engine_tags(6)
        _, record = self.window(4, 6, taps=0, interaction=voice_on)
        self.assertEqual((record.inputs["voice_inputs"], record.inputs["cart_items"], record.decision["transition"]),
                         (1, 0, "none"), "an empty cart: no question")
        self.add_to_cart()
        response, _ = self.window(6, 8)
        self.assertEqual(response.json()["support"], PLACEHOLDER_SUPPORT, "the voice input used the event up")

    def test_with_an_empty_cart_the_first_press_uses_the_event_up(self):
        self.window(0, 2)
        self.engine_tags(2)                                               # the engine segment before, delivered
        self.engine_tags(3, change=40, user_changed=True)
        self.assertEqual(self.window(2, 4)[0].json()["support"], PLACEHOLDER_SUPPORT)
        self.add_to_cart()
        _, record = self.window(4, 6)
        self.assertEqual((record.inputs["cart_items"], record.decision["transition"]), (1, "none"))

    def test_a_change_before_the_first_press_does_not_count_nor_its_later_windows(self):
        self.engine_tags(1, change=40, user_changed=True)                 # before any /features window: no state yet
        self.window(0, 2, taps=0)
        self.engine_tags(2)                                               # the engine window before, delivered
        self.engine_tags(3, change=90, user_changed=True)                 # a state without a press yet
        self.add_to_cart()
        _, first = self.window(2, 4)                                      # the first press
        for end_s in (4, 5):                                              # both changes again in later windows
            self.engine_tags(end_s, change=40, user_changed=True)
            self.engine_tags(end_s, change=90, user_changed=True)
        _, next_press = self.window(4, 6)
        self.assertEqual([first.decision["transition"], next_press.decision["transition"]], ["none", "none"])

    def test_a_change_inside_the_newcomers_first_press_window_opens_no_question(self):
        self.engine_tags(1)                                               # the engine segment (0, 1], delivered
        self.window(0, 2)                                                 # his first press, touch window (0, 2]
        self.engine_tags(2, change=40, user_changed=True)                 # segment (1, 2], posted after that window
        self.engine_tags(3, change=40, user_changed=True)                 # the same change in the next window
        self.add_to_cart()                                                # his own item
        _, record = self.window(2, 4)
        self.assertEqual((record.inputs["cart_items"], record.decision["transition"]), (1, "none"))

    def test_a_change_brought_after_a_lost_engine_window_opens_no_question(self):
        self.engine_tags(1)                                               # the engine segment (0, 1], delivered
        self.window(0, 2)                                                 # his first press; the segment (1, 2] is lost
        self.engine_tags(3, change=40, user_changed=True)                 # (2, 3] is the first to bring the id
        self.add_to_cart()
        _, record = self.window(2, 4)
        self.assertEqual((record.inputs["cart_items"], record.decision["transition"]), (1, "none"))

    def test_each_engine_window_with_new_ids_logs_whether_they_became_events_or_why_not(self):
        log = "app.modules.sessions.service"
        other = self.new_session()
        with self.assertLogs(log, level="INFO") as caught:
            self.window(0, 2, session_id=other)                           # a first press, then the session's first
            self.engine_tags(3, session_id=other, change=10, user_changed=True)   # engine window
            self.engine_tags(1)
            self.window(0, 2, taps=0)
            self.engine_tags(2, change=20, user_changed=True)             # before the first press
            self.window(2, 4)                                             # the first press: window (2, 4]
            self.engine_tags(3, change=30, user_changed=True)             # previous window ended at 2, before 4
            self.engine_tags(4)
            self.engine_tags(5, change=40, user_changed=True)             # previous window ended at 4: an event
            self.engine_tags(6, change=40, user_changed=True)             # the same id again: no line
        lines = [record.getMessage() for record in caught.records if record.getMessage().startswith("new customer event")]
        self.assertEqual([line.split(" ids=")[1] for line in lines], [
            "main_user_changed@10 remembered only: no previous engine window",
            "main_user_changed@20 remembered only: no first press yet",
            "main_user_changed@30 remembered only: the previous engine window ended before the first-press window's end",
            "main_user_changed@40 pending"])
        self.assertEqual([f"session={other}" in lines[0]] + [f"session={self.session_id}" in line for line in lines[1:]],
                         [True] * 4)

    def test_a_true_user_changed_without_the_engines_event_id_opens_nothing(self):
        self.window(0, 2)
        self.add_to_cart()
        self.engine_tags(3, user_changed=True)
        _, record = self.window(2, 4)
        self.assertEqual((record.inputs["cart_items"], record.decision["transition"]), (1, "none"))


class SpokenOrder:
    """The voice reading of a completed add of one iced americano, standing in for OpenAI: with VOICE_EXECUTE_TOOLS on
    the voice API runs it into the session's cart through the ordering service."""

    async def interpret(self, request, menu, history, cart=()):
        return VoiceInterpretation.model_validate({"status": "completed", "reply_text": None, "tool_calls": [
            {"tool": "add_cart_item", "arguments": {"product_id": "americano", "temperature": "iced", "quantity": 1}}]})


class SpokenOrderOnTests(SceneCase):
    """Review of #107 on 3e2a1bd (major 3): the previous customer left an empty cart and a new customer orders by voice
    only. The voice API runs the order into the cart; 2-2 reads the cart the request was accepted on, so the customer's
    own spoken order is not read as a cart left behind, and the event is used up."""

    def settings(self):
        return Settings(_env_file=None, openai_api_key=None, decision_send_support=True, voice_execute_tools=True)

    def setUp(self):
        patcher = patch("app.main.build_voice_interpreter", return_value=SpokenOrder())
        patcher.start()
        self.addCleanup(patcher.stop)
        super().setUp()

    voice = NewCustomerOnTests.voice

    def empty_cart_left_then_a_new_customer_speaks(self, voice_on):
        self.window(0, 2)                                                 # the previous customer's press; no item
        self.engine_tags(2)                                               # the engine segment before, delivered
        self.engine_tags(3, change=40, user_changed=True)                 # the next customer: the event is pending
        self.engine_tags(4)
        _, record = self.window(2, 4, taps=0, interaction=voice_on)
        self.assertEqual((record.inputs["voice_inputs"], record.inputs["cart_items"], record.decision["transition"]),
                         (0, 0, "none"))
        self.voice("아이스 아메리카노 한 잔 담아줘")                        # accepted on the empty cart, then run into it
        cart = self.client.get(f"/api/v1/sessions/{self.session_id}/cart").json()
        self.assertEqual(cart["total_quantity"], 1, "the spoken order is in the cart")

    def assert_no_question_and_the_event_used(self, start_s, end_s, voice_on):
        """The measurable window (start_s, end_s] that uses the voice input, then a press in the next window."""
        response, record = self.window(start_s, end_s, taps=0, interaction=voice_on)
        self.assertEqual((record.inputs["measurable"], record.inputs["voice_inputs"], record.inputs["cart_items"],
                          record.inputs["voice_cart_items"]), (True, 1, 1, 0))
        self.assertEqual((record.decision["transition"], response.json()["support"]), ("none", PLACEHOLDER_SUPPORT))
        self.assertEqual(self.repository.state(self.session_id).user_changed_pending, [], "the voice input used it")
        response, _ = self.window(end_s, end_s + 2)
        self.assertEqual(response.json()["support"], PLACEHOLDER_SUPPORT, "no 2-2 at the next press either")

    def test_the_result_in_the_cart_before_the_window_arrives_opens_no_question(self):
        voice_on = interaction_block(options_open=False, since_last_input_excluding_system_busy_ms=None)
        self.empty_cart_left_then_a_new_customer_speaks(voice_on)
        self.engine_tags(6)
        self.assert_no_question_and_the_event_used(4, 6, voice_on)

    def test_the_input_carried_through_a_window_that_is_not_measurable_opens_no_question(self):
        voice_on = interaction_block(options_open=False, since_last_input_excluding_system_busy_ms=None)
        self.empty_cart_left_then_a_new_customer_speaks(voice_on)
        self.engine_tags(6, face_seen=False)                              # no face, no press in the span
        _, quiet = self.window(4, 6, taps=0, interaction=voice_on)
        self.assertEqual((quiet.inputs["measurable"], quiet.inputs["voice_inputs"]), (False, 1))
        self.engine_tags(8)                                               # the face is back
        self.assert_no_question_and_the_event_used(6, 8, voice_on)

    def assert_a_press_with_the_voice_input_asks_nothing(self, response, record):
        self.assertEqual((record.inputs["measurable"], record.inputs["taps_segment"], record.inputs["voice_inputs"],
                          record.inputs["voice_cart_items"], record.inputs["cart_items"]), (True, 1, 1, 0, 1))
        self.assertEqual((record.decision["transition"], response.json()["support"]), ("none", PLACEHOLDER_SUPPORT),
                         "the cart this customer found was empty, also with a press in the window")
        self.assertEqual(self.repository.state(self.session_id).user_changed_pending, [], "the event is used")

    def test_the_input_carried_to_a_press_window_opens_no_question(self):
        # The spoken order passes a window without a face and is first used in the window of the customer's press.
        voice_on = interaction_block(options_open=False, since_last_input_excluding_system_busy_ms=None)
        self.empty_cart_left_then_a_new_customer_speaks(voice_on)
        self.engine_tags(6, face_seen=False)                              # no face, no press in the span
        _, quiet = self.window(4, 6, taps=0, interaction=voice_on)
        self.assertEqual((quiet.inputs["measurable"], quiet.inputs["voice_inputs"]), (False, 1))
        self.assert_a_press_with_the_voice_input_asks_nothing(*self.window(6, 8, interaction=voice_on))

    def test_speech_and_a_press_in_one_window_open_no_question(self):
        # The customer speaks and presses inside one window.
        voice_on = interaction_block(options_open=False, since_last_input_excluding_system_busy_ms=None)
        self.empty_cart_left_then_a_new_customer_speaks(voice_on)
        self.engine_tags(6)
        self.assert_a_press_with_the_voice_input_asks_nothing(*self.window(4, 6, interaction=voice_on))

    add_to_cart = NewCustomerOnTests.add_to_cart

    def previous_customer_speaks_last_then_the_change(self):
        """The previous customer's press (touch window (-2, 0]; the window after it was skipped), then their last
        utterance, run into the cart; the windows after it are not measurable (no face, no press in the span); then the
        change reaches the backend and a measurable window without input comes: the old utterance is no input there and
        the event waits. (response, record) of that window."""
        self.window(-2, 0)
        self.voice("아이스 아메리카노 한 잔 담아줘")
        self.engine_tags(2, face_seen=False)                              # the engine segment before, delivered
        _, quiet = self.window(2, 4, taps=0)
        self.assertEqual((quiet.inputs["measurable"], quiet.inputs["voice_inputs"]), (False, 1), "not used there")
        self.engine_tags(3, face_seen=False, change=40, user_changed=True)   # the change reaches the backend
        self.engine_tags(6)                                               # the new customer's face
        response, record = self.window(4, 6, taps=0)
        self.assertEqual((record.inputs["measurable"], record.inputs["voice_inputs"], record.decision["transition"]),
                         (True, 0, "none"), "accepted before the change reached the backend: the previous customer's")
        self.assertEqual(response.json()["support"], PLACEHOLDER_SUPPORT)
        self.assertEqual(self.repository.state(self.session_id).user_changed_pending, ["main_user_changed@40"],
                         "the event waits for the new customer")
        return response, record

    def test_a_previous_customers_last_utterance_on_an_empty_cart_does_not_use_up_the_event(self):
        # Accepted on an empty cart, it would use the event with the cart it was accepted on (0), and the new customer
        # would get the order left behind without the question.
        self.previous_customer_speaks_last_then_the_change()
        response, record = self.window(6, 8)                              # the new customer's first press
        self.assertEqual(record.inputs["cart_items"], 1)
        self.assertEqual(response.json()["support"], asked("continue_or_new_order"))

    def test_a_previous_customers_last_utterance_on_a_cart_opens_no_early_question(self):
        # Accepted on a cart of one, it would open 2-2 before the new customer did anything.
        self.add_to_cart()
        self.previous_customer_speaks_last_then_the_change()
        self.voice("아이스 아메리카노 한 잔 담아줘")                        # the new customer's first action: speaking
        self.engine_tags(8)
        response, record = self.window(6, 8, taps=0)
        inputs = record.inputs
        self.assertEqual((inputs["voice_inputs"], inputs["voice_cart_items"], inputs["cart_items"]), (1, 2, 3),
                         "the cart this customer found: the two items left behind")
        self.assertEqual(response.json()["support"], asked("continue_or_new_order"))


class NewCustomerOffTests(SceneCase):
    def test_with_the_switch_off_no_new_customer_line_is_logged(self):
        with self.assertNoLogs("app.modules.sessions.service", level="INFO"):
            self.window(0, 2)
            self.engine_tags(2)
            self.engine_tags(3, change=40, user_changed=True)


class SceneSignalsOnTests(SwitchOn, SceneCase):
    """touch.scene_signals: this window's counts, summed over the session's windows in touch_span_s."""

    def test_near_miss_fixes_summed_over_the_span_open_4_1_while_facing_the_screen(self):
        self.engine_tags(1)                                            # gaze true: facing the screen
        _, first = self.window(0, 2, signals=signals(fixes=1))
        self.engine_tags(3)
        response, second = self.window(2, 4, signals=signals(fixes=1))
        self.assertEqual((first.inputs["fixes_recent"], second.inputs["fixes_recent"]), (1, 2))
        self.assertEqual(PILOT_PARAMS.tremor_miss_min, 2)
        self.assertEqual(response.json()["support"], asked("large_button", preset="large_button"))

    def test_a_window_counts_while_its_end_lies_in_the_span(self):
        sums = [self.window(s, s + 2, signals=signals(fixes=1 if s == 0 else 0))[1].inputs["fixes_recent"]
                for s in (0, 2, 4, 6)]
        self.assertEqual(PILOT_PARAMS.touch_span_s, 5.0)
        self.assertEqual(sums, [1, 1, 1, 0], "the window ending at 2 s is out of the span at 8 s")

    def test_a_window_of_the_span_without_the_count_makes_the_sum_unknown(self):
        cases = {"no block": None, "null count": signals(fixes=None)}
        for name, block in cases.items():
            with self.subTest(name):
                session_id = self.new_session()
                self.window(0, 2, session_id=session_id, signals=block)
                _, record = self.window(2, 4, session_id=session_id, signals=signals(fixes=2))
                self.assertEqual((record.inputs["fixes_segment"], record.inputs["fixes_recent"]), (2, None))
                self.assertEqual(record.decision["transition"], "none")

    def test_a_zoom_attempt_in_the_span_sets_zoom_attempt(self):
        _, first = self.window(0, 2, signals=signals(zooms=1))
        _, second = self.window(2, 4, signals=signals())
        _, third = self.window(4, 6, signals=signals())
        _, fourth = self.window(6, 8, signals=signals())
        self.assertEqual([r.inputs["zoom_attempt"] for r in (first, second, third, fourth)], [True, True, True, False])

    def test_a_block_of_another_version_or_a_malformed_one_is_not_read(self):
        blocks = {
            "another version": signals(fixes=2, schema_version="touch-scene-signals-pilot-v2"),
            "not an object": "oops", "a count as text": signals(fixes="2"), "a negative count": signals(fixes=-1),
            "a boolean count": signals(fixes=True), "a float count": signals(fixes=2.0),
            "a key left out": {"schema_version": "touch-scene-signals-pilot-v1", "near_miss_fix_count": 2,
                               "can_offer": True},
            "the ask gate left out": {"schema_version": "touch-scene-signals-pilot-v1", "near_miss_fix_count": 2,
                                      "zoom_attempt_count": 0},
            "the ask gate as a number": signals(fixes=2, can_offer=1), "the ask gate as text": signals(can_offer="true"),
        }
        for name, block in blocks.items():
            with self.subTest(name):
                _, record = self.window(0, 2, session_id=self.new_session(), signals=block)
                self.assertEqual((record.inputs["fixes_segment"], record.inputs["zoom_attempts_segment"],
                                  record.inputs["fixes_recent"], record.inputs["zoom_attempt"],
                                  record.inputs["can_offer"]), (None, None, None, None, None))

    def test_the_block_never_reaches_ai_engine(self):
        self.window(0, 2, signals=signals(fixes=1, zooms=1))
        self.assertEqual(set(self.ai_requests[-1]["touch"]), CONTRACT_TOUCH)


class LowVisionOnTests(SwitchOn, SceneCase):
    """2-1 over HTTP: the 크게 보기 ask (code name large_text) and the help ring."""

    def test_a_double_tap_on_text_opens_the_large_view_ask(self):
        response, _ = self.window(0, 2, signals=signals(zooms=1))
        self.assertEqual(response.json()["support"], asked("large_text", preset="large_text"))

    def test_a_face_approach_after_a_press_opens_the_large_view_ask_with_the_options_dialog_open_or_closed(self):
        for options_open in (False, True):
            with self.subTest(options_open=options_open):
                session_id = self.new_session()
                response, _ = self.step(0, 2, session_id=session_id, tags={"face_approach": True},
                                             interaction=settings_block(options_open=options_open))
                self.assertEqual(response.json()["support"], asked("large_text", preset="large_text"))
                kept, record = self.step(2, 4, session_id=session_id, tags={"face_approach": True}, taps=0,
                                         interaction=settings_block(options_open=options_open))
                self.assertEqual((record.decision["transition"], kept.json()["support"]),
                                 ("keep", asked("large_text", preset="large_text")))

    def test_a_face_approach_without_a_press_opens_nothing(self):
        response, record = self.step(0, 2, tags={"face_approach": True}, taps=0)
        self.assertEqual((response.json()["support"], record.decision["transition"]), (PLACEHOLDER_SUPPORT, "none"))

    def test_the_help_ring_opens_once_the_unanswered_ask_lapsed_and_a_kept_ring_keeps_its_target(self):
        ring = {"preset": "none", "requires_confirmation": False, "decided_by": "rule_placeholder",
                "name": "highlight_large_view_help", "decision_id": "d0002", "steps_left": 2, "target_id": "support-toggle"}
        lapse = int(PILOT_PARAMS.no_response_s)
        self.assertEqual(self.support(0, 2, tags={"face_approach": True}), asked("large_text", preset="large_text"))
        for end in range(4, lapse + 2, 2):
            _, record = self.step(end - 2, end, tags={"face_approach": True}, taps=0)
            self.assertEqual((record.decision["transition"], record.decision["support"]), ("keep", "large_text"))
        shown = self.support(lapse + 2, lapse + 4, tags={"face_approach": True}, taps=0)
        self.assertEqual(shown, ring, "the ask lapsed after no_response_s; the face is still close")
        kept, record = self.step(lapse + 4, lapse + 6, tags={"face_approach": True}, taps=0)
        self.assertEqual((record.decision["transition"], kept.json()["support"]), ("keep", ring))


def settings_block(voice=False, options_open=False, **ui):
    """touch.interaction with these ui_settings on (the rest off), voice ordering as given, no pause."""
    block = interaction_block(options_open=options_open, **{**PLAIN, "voice_enabled": voice})
    return {**block, "ui_settings": {**block["ui_settings"], **ui}}


class SettingsOnTests(SwitchOn, SceneCase):
    """A setting the customer already has on counts as active: its row stays closed."""

    def test_a_setting_that_is_on_keeps_its_row_closed(self):
        cases = {   # name: (scene tags, scene signals, the setting that is on, the row it closes)
            "low screen": ({"seated_height": True}, None, {"low_screen": True}, "lower_screen"),
            "voice ordering": ({"aid_use": True}, None, {"voice": True}, "voice_order"),
            "large text, zoom": (None, signals(zooms=1), {"large_text": True}, "large_text"),
            "large buttons, zoom": (None, signals(zooms=1), {"large_button": True}, "large_text"),
            "large text, face": ({"face_approach": True}, None, {"large_text": True}, "large_text"),
        }
        for name, (tags, block, setting, row) in cases.items():
            with self.subTest(name):
                session_id = self.new_session()
                response, record = self.step(0, 2, session_id=session_id, tags=tags, signals=block,
                                             interaction=settings_block(**setting))
                self.assertEqual(response.json()["support"], PLACEHOLDER_SUPPORT, row)
                self.assertTrue(record.inputs["supports_on"])
                other = self.new_session()
                _, opened = self.step(0, 2, session_id=other, tags=tags, signals=block, interaction=settings_block())
                self.assertEqual((opened.inputs["supports_on"], opened.decision["support"]), ((), row),
                                 "the same window with the setting off")

    def test_the_low_screen_on_keeps_the_voice_ask_shut_and_off_lets_it_open(self):
        for low, row in ((True, None), (False, "voice_order")):
            with self.subTest(low_screen=low):
                session_id = self.new_session()
                response, record = self.step(0, 2, session_id=session_id, tags={"aid_use": True},
                                             interaction=settings_block(low_screen=low))
                self.assertEqual(record.decision["support"], row)
                if row is None:
                    self.assertEqual(response.json()["support"], PLACEHOLDER_SUPPORT)

    def test_large_buttons_on_close_the_4_1_ask_too(self):
        for setting in ({"large_button": True}, {"large_text": True}):
            with self.subTest(setting):
                session_id = self.new_session()
                self.engine_tags(1, session_id=session_id)
                self.window(0, 2, session_id=session_id, signals=signals(fixes=1), interaction=settings_block(**setting))
                self.engine_tags(3, session_id=session_id)
                _, record = self.window(2, 4, session_id=session_id, signals=signals(fixes=1),
                                        interaction=settings_block(**setting))
                self.assertEqual((record.inputs["fixes_recent"], record.decision["transition"]), (2, "none"))

    def test_the_settings_map_to_the_rule_table_names_and_a_malformed_block_is_refused(self):
        _, record = self.window(0, 2, interaction=settings_block(voice=True, low_screen=True, large_text=True,
                                                                  large_button=True))
        self.assertEqual(record.inputs["supports_on"], ("large_text", "large_button", "lower_screen", "voice_order"))
        bad = {**settings_block(options_open=True), "ui_settings": {"low_screen": "yes"}}
        response = self.client.post(f"/api/v1/sessions/{self.session_id}/features", json=touch_body(2, 4, interaction=bad))
        self.assertEqual(response.status_code, 422, "a malformed ui_settings is refused: touch.interaction is validated (#106)")
        _, record = self.window(4, 6)
        self.assertIsNone(record.inputs["supports_on"], "no block: not known")


class BackSpanOnTests(SwitchOn, SceneCase):
    """backs_recent and misses_recent are summed over touch_span_s like fixes_recent (a slow back and option sheet
    still meet); the press evidence of a window and the trajectory history keep each window's own counts."""

    def test_a_back_and_the_options_dialog_opened_in_a_later_window_open_the_add_highlight(self):
        closed, opened = (interaction_block(options_open=state, **PLAIN) for state in (False, True))
        _, back = self.window(0, 1, backs=1, interaction=closed)
        self.assertEqual((back.inputs["backs_recent"], back.decision["transition"]), (1, "none"),
                         "the plain menu: a back points at nothing")
        response, record = self.window(1, 2, interaction=opened)
        self.assertEqual((record.inputs["backs_segment"], record.inputs["backs_recent"]), (0, 1))
        self.assertEqual((response.json()["support"]["name"], response.json()["support"]["target_id"]),
                         ("highlight_next_action", "cart-add"))
        other = self.new_session()
        self.window(0, 1, session_id=other, backs=1, interaction=closed)
        for start in range(1, 6):
            self.window(start, start + 1, session_id=other, interaction=closed)
        response, record = self.window(6, 7, session_id=other, interaction=opened)
        self.assertEqual((record.inputs["backs_recent"], response.json()["support"]), (0, PLACEHOLDER_SUPPORT),
                         "the back's window ended 6 s before: out of the span")

    def test_a_missing_or_late_window_makes_the_sums_unknown_while_it_lies_in_the_span(self):
        # The AI owner's review of #107 (minor 5): the window (1, 2] does not come in time; when it comes late it is
        # recorded only and its counts are not used, so its stretch stays missing until it leaves the span.
        _, first = self.window(0, 1, backs=1)
        _, gapped = self.window(2, 3)
        _, late = self.window(1, 2)
        later = [self.window(start, start + 1)[1] for start in range(3, 7)]
        self.assertEqual((first.inputs["backs_recent"], first.inputs["misses_recent"]), (1, 0), "the session's first")
        self.assertEqual((gapped.inputs["backs_recent"], gapped.inputs["misses_recent"]), (None, None))
        self.assertEqual(late.jev, STALE)
        self.assertEqual([record.inputs["backs_recent"] for record in later], [None, None, None, 0],
                         "whole again at 7 s: the missing (1, 2] ends before (2, 7)")

    def test_the_press_evidence_and_the_history_read_each_windows_own_back(self):
        _, first = self.window(0, 1, taps=0, backs=1)
        _, second = self.window(1, 2, taps=0)
        _, third = self.window(2, 3, taps=0)
        self.assertEqual([(r.inputs["backs_recent"], r.inputs["measurable"]) for r in (first, second, third)],
                         [(1, True), (1, True), (1, False)],
                         "the window ending 2 s holds no back of its own: no press evidence for the one after it")
        self.assertEqual([h["touch"]["backs"] for h in self.repository.history(self.session_id)], [1, 0, 0])


class ReactionCase(SceneCase):
    def react(self, reaction, support="lower_screen", decision_id="d0001", session_id=None):
        session_id = session_id or self.session_id
        return self.client.post(f"/api/v1/sessions/{session_id}/support-reactions",
                                json={"decision_id": decision_id, "support": support, "reaction": reaction})

    add_to_cart = NewCustomerOnTests.add_to_cart


class SupportReactionOnTests(SwitchOn, ReactionCase):
    """POST /sessions/{id}/support-reactions: the order screen's answer reaches the rule table's react()."""

    def test_an_accept_ends_the_held_ask_at_once_and_is_kept_for_the_session(self):
        self.assertEqual(self.support(0, 2, tags={"seated_height": True}), asked("lower_screen"))
        response = self.react("accept")
        self.assertEqual((response.status_code, response.content), (204, b""))
        state = self.repository.state(self.session_id)
        self.assertEqual((state.held, state.active, state.refused), (None, ["lower_screen"], []))
        self.assertEqual(self.support(2, 4, taps=0, tags={"seated_height": True}), PLACEHOLDER_SUPPORT,
                         "no longer held, and not asked again")

    def test_answered_ends_a_held_2_2_ask_without_recording_it(self):
        self.add_to_cart()
        self.window(0, 2)
        self.engine_tags(2)
        self.engine_tags(3, change=40, user_changed=True)
        self.assertEqual(self.support(2, 4)["name"], "continue_or_new_order")
        self.assertEqual(self.react("answered", support="continue_or_new_order").status_code, 204)
        state = self.repository.state(self.session_id)
        self.assertEqual((state.held, state.active, state.refused, state.withdrawn[-1]["reason"]),
                         (None, [], [], "answered"))

    def test_a_late_or_repeated_call_answers_204(self):
        self.support(0, 2, tags={"seated_height": True})
        for decision_id in ("d0001", "d0001", "d9999", None):
            with self.subTest(decision_id=decision_id):
                self.assertEqual(self.react("refuse", decision_id=decision_id).status_code, 204)
        self.assertEqual(self.repository.state(self.session_id).refused, ["lower_screen"])

    def test_an_unknown_session_404_an_ended_one_410_a_malformed_body_422(self):
        self.assertEqual(self.react("accept", session_id="missing").status_code, 404)
        self.add_to_cart()
        ordered = self.client.post(f"/api/v1/sessions/{self.session_id}/orders", json={"expected_version": 1},
                                   headers={"Idempotency-Key": str(uuid4())})
        self.assertEqual(ordered.status_code, 201)
        self.assertEqual(self.react("accept").status_code, 410)
        other = self.new_session()
        base = f"/api/v1/sessions/{other}/support-reactions"
        for body in ({"decision_id": "d0001", "support": "lower_screen", "reaction": "maybe"},
                     {"decision_id": "d0001", "support": "highlight_next_action", "reaction": "accept"},
                     {"decision_id": "d0001", "reaction": "accept"}, {"decision_id": 1, "support": "lower_screen",
                                                                     "reaction": "accept"}):
            with self.subTest(body=body):
                self.assertEqual(self.client.post(base, json=body).status_code, 422)
        self.assertEqual(self.client.post(base, content=b"not json",
                                          headers={"Content-Type": "application/json"}).status_code, 422)


class SupportReactionValidationTests(SwitchOn, ReactionCase):
    """The route checks what it is told: answered only for 2-2, and the held decision's own support for its id."""

    def test_only_answered_is_taken_for_the_new_customer_question(self):
        self.add_to_cart()
        self.window(0, 2)
        self.engine_tags(2)
        self.engine_tags(3, change=40, user_changed=True)
        self.assertEqual(self.support(2, 4)["name"], "continue_or_new_order")
        before = self.repository.state(self.session_id).snapshot()
        for reaction in ("accept", "refuse", "revert"):
            with self.subTest(reaction=reaction):
                self.assertEqual(self.react(reaction, support="continue_or_new_order").status_code, 422)
                self.assertEqual(self.react(reaction, support="continue_or_new_order", decision_id="d9999").status_code,
                                 422)
        self.assertEqual(self.repository.state(self.session_id).snapshot(), before, "nothing recorded")
        self.assertEqual(self.react("answered", support="continue_or_new_order").status_code, 204)
        self.assertIsNone(self.repository.state(self.session_id).held)

    def test_a_support_other_than_the_held_decisions_is_refused_and_nothing_is_recorded(self):
        self.support(0, 2, tags={"seated_height": True})                     # 1-2 held as d0001
        before = self.repository.state(self.session_id).snapshot()
        for reaction, support in (("accept", "voice_order"), ("refuse", "large_text"), ("answered", "large_button")):
            with self.subTest(reaction=reaction, support=support):
                response = self.react(reaction, support=support)
                self.assertEqual((response.status_code, response.json()["detail"]),
                                 (422, "support does not match the held decision"))
        self.assertEqual(self.repository.state(self.session_id).snapshot(), before, "the ask is still held")
        self.assertEqual(self.react("accept").status_code, 204)
        self.assertEqual(self.repository.state(self.session_id).active, ["lower_screen"])

    def test_late_calls_for_the_mode_supports_stay_204_and_a_refusal_stays_final(self):
        self.support(0, 2, tags={"seated_height": True})                     # 1-2 held as d0001
        self.assertEqual(self.react("refuse").status_code, 204)
        for support in ("voice_order", "lower_screen"):
            with self.subTest(support=support):
                self.assertEqual(self.react("accept", support=support, decision_id="d0001").status_code, 204)
        state = self.repository.state(self.session_id)
        self.assertEqual((state.active, state.refused), (["voice_order"], ["lower_screen"]),
                         "the late accept of the refused low screen does not make it active")


class SupportReactionOffTests(ReactionCase):
    def test_with_the_switch_off_the_call_answers_204_and_changes_nothing(self):
        _, record = self.window(0, 2, backs=1)                    # the shadow table holds a 4-2 as d0001
        self.assertEqual((record.decision["transition"], record.decision["decision_id"]), ("open", "d0001"))
        before = self.repository.state(self.session_id).snapshot()
        for session_id, reaction in ((self.session_id, "refuse"), (self.session_id, "answered"), ("missing", "accept")):
            with self.subTest(session_id=session_id, reaction=reaction):
                self.assertEqual(self.react(reaction, session_id=session_id).status_code, 204)
        self.assertEqual(self.repository.state(self.session_id).snapshot(), before)
        self.assertIsNotNone(before["held"])


class SceneSignalsOffTests(SceneCase):
    def test_with_the_switch_off_a_body_with_the_block_is_accepted_and_not_read(self):
        self.engine_tags(1)
        self.window(0, 2, signals=signals(fixes=1))
        self.engine_tags(3)
        response, record = self.window(2, 4, signals=signals(fixes=1))
        self.assertTrue(response.content.endswith(PLACEHOLDER_BYTES), response.content)
        self.assertEqual((record.inputs["fixes_segment"], record.inputs["fixes_recent"], record.inputs["can_offer"],
                          record.decision["transition"]), (None, None, None, "none"))
        self.assertEqual(set(self.ai_requests[-1]["touch"]), CONTRACT_TOUCH)


class StartAsksOffTests(SceneCase):
    def test_with_the_switch_off_the_answers_stay_byte_for_byte_the_placeholder(self):
        for tags in ({"seated_height": True}, {"aid_use": True}, {"face_approach": True}):
            with self.subTest(tags):
                session_id = self.new_session()
                response, record = self.step(0, 2, session_id=session_id, tags=tags)
                self.assertTrue(response.content.endswith(PLACEHOLDER_BYTES), response.content)
                self.assertEqual(record.decision["transition"], "none", "without the switch the tags are not read")

    def test_with_the_switch_off_a_zoom_attempt_leaves_the_placeholder(self):
        response, record = self.window(0, 2, signals=signals(zooms=1))
        self.assertTrue(response.content.endswith(PLACEHOLDER_BYTES), response.content)
        self.assertEqual((record.inputs["zoom_attempt"], record.decision["transition"]), (None, "none"))


if __name__ == "__main__":
    unittest.main()
