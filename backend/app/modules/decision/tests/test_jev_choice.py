"""Scene 3-1 with JEV_CHOICE_APPLY: Jev chooses among the remaining-steps notice, the encouragement line and the defer;
the session's next placed window fixes the choice (JP 0-7), the rule table's default when no valid answer came by
then, and it opens there, or in the first measurable window after it when that one is not measurable. The hold expires
with the session. With the switch off nothing changes."""

import asyncio
import json
import unittest
from dataclasses import replace
from datetime import timedelta
from unittest.mock import patch

import httpx

from app.common.config.settings import Settings
from app.infrastructure.external.jev_client import JevClient
from app.modules.decision.jev_questions import STATE_QUESTIONS, ScoreStage, SupportChoiceStage
from app.modules.decision.repository import RETENTION, DecisionRepository
from app.modules.decision.rule_table import CHOICE_CRITERIA, decide
from app.modules.decision.schemas import (
    BIG, BUSY, DEFER, DELAY, HOLD_TIMER, NOTICE, PILOT_PARAMS, QUEUE, SWAP, WAIT, SessionState,
)
from app.modules.decision.service import DecisionService, window_input
from app.modules.decision.tests.test_decision import T0, ending_at, situation, window
from app.modules.sessions.tests.test_scene_rows_features import signals
from app.modules.sessions.tests.test_vision_windows import PLACEHOLDER_SUPPORT, FeaturesAppCase, touch_body

CHOICE_P = replace(PILOT_PARAMS, jev_choice_on=True)
REAL_CLIENT = httpx.AsyncClient   # kept before FeaturesAppCase patches the class
RECORD_KEYS = {"transition", "support", "scene", "action", "decision_id", "reason", "tag", "policy"}


def jev_answer(choice=None):
    """Jev's answer to the state_scores call: the five scores and, with choice, the 3-1 choice (queue_support)."""
    answers = {name: {"type": "noul", "noul": 0.5} for name in STATE_QUESTIONS}
    if choice is not None:
        answers["queue_support"] = {"type": "choice", "choice": choice, "confidence": 0.9,
                                    "probabilities": {choice: 0.9}}
    return {"model": "jev-1.13.0", "answers": answers, "usage": {"input_tokens": 900, "output_tokens": 98}}


class ChoiceRowTests(unittest.TestCase):
    def test_the_switch_offers_the_notice_the_encouragement_and_the_gated_defer_with_the_delay_criterion(self):
        opened = decide(window(10.0, situation=situation(QUEUE)), SessionState(), CHOICE_P)
        self.assertEqual((opened.support, opened.policy["kind"], opened.policy["default_choice"]), (NOTICE, "choice", NOTICE))
        self.assertEqual(opened.jev_request["questions"]["queue_support"]["criteria"],
                         {NOTICE: CHOICE_CRITERIA[NOTICE], DELAY: CHOICE_CRITERIA[DELAY]})
        gated = decide(window(10.0, situation=situation(QUEUE), fixes_recent=2, gaze=True), SessionState(), CHOICE_P)
        self.assertEqual(list(gated.jev_request["questions"]["queue_support"]["criteria"]), [NOTICE, DELAY, DEFER])
        self.assertEqual(gated.policy["choice_actions"], {NOTICE: "apply", DELAY: "apply", DEFER: "wait"})
        # delay_notice_on keeps its meaning: the encouragement line alone, no question
        alone = decide(window(10.0, situation=situation(QUEUE)), SessionState(), replace(CHOICE_P, delay_notice_on=True))
        self.assertEqual((alone.support, alone.policy["kind"]), (DELAY, None))

    def test_without_the_switch_the_rows_are_todays(self):
        fit = decide(window(10.0, situation=situation(QUEUE)), SessionState(), PILOT_PARAMS)
        self.assertEqual((fit.support, fit.policy["kind"]), (NOTICE, "fit"))
        choice = decide(window(10.0, situation=situation(QUEUE), fixes_recent=2, gaze=True), SessionState(), PILOT_PARAMS)
        self.assertEqual(list(choice.jev_request["questions"]["queue_support"]["criteria"]), [NOTICE, DEFER])


class ChoiceServiceTests(unittest.IsolatedAsyncioTestCase):
    def service(self, handler, choice_apply=True, stages=(ScoreStage(),), repository=None):
        self.bodies = []

        def capture(request):
            self.bodies.append(json.loads(request.content))
            return handler(request)

        self.http = httpx.AsyncClient(base_url="https://api.typesafe.ai", transport=httpx.MockTransport(capture))
        self.addAsyncCleanup(self.http.aclose)
        self.repository = repository or DecisionRepository()
        return DecisionService(self.repository, PILOT_PARAMS, JevClient(self.http, "jev-1.13.0", 3.0), stages=stages,
                               choice_apply=choice_apply)

    def observe(self, service, seconds, tremor=False, tag=QUEUE):
        """A measurable 2 s window ending `seconds` after T0 with the tag; tremor = near misses fixed at once while
        facing the screen (the 4-1 row that gates the defer)."""
        return service.observe("s1", ending_at(seconds), measurable=True, situation=situation(tag), gaze=True,
                               fixes_segment=2 if tremor and seconds == 2 else 0)

    async def opened_then_next(self, service, tremor=False, drain=True, next_tag="none"):
        """The 3-1 choice window (2 s), then the next placed window (4 s): (first decision, next decision, records)."""
        first = self.observe(service, 2, tremor)
        if drain:
            await service.drain()
        following = self.observe(service, 4, tremor, next_tag)
        await service.drain()
        return first, following, self.repository.windows("s1")

    async def test_a_timely_choice_of_the_notice_or_the_encouragement_opens_it_on_the_next_window(self):
        for choice in (NOTICE, DELAY):
            with self.subTest(choice=choice):
                service = self.service(lambda request, c=choice: httpx.Response(200, json=jev_answer(c)))
                first, following, (held, opened) = await self.opened_then_next(service)
                self.assertEqual((first.transition, first.support, service.awaiting("s1")), ("open", NOTICE, None))
                self.assertEqual(held.decision["awaiting_jev"], True)
                self.assertEqual((following.transition, following.support, following.decided_by), ("keep", choice, "jev"))
                self.assertEqual(following.decision_id, "d0001")
                self.assertEqual(opened.decision["jev_choice"],
                                 {"decision_id": "d0001", "support": choice, "decided_by": "jev", "confidence": 0.9})
                self.assertEqual(self.repository.state("s1").held.support, choice, "the tag is gone: the choice still opens")
                self.assertIn(DELAY, self.bodies[0]["questions"]["queue_support"]["criteria"])
                self.assertEqual((held.jev_choice_apply, opened.jev_choice_apply), (True, True))

    async def test_the_support_choice_stage_offers_the_same_3_1_options_as_the_first_stage(self):
        # Backend review of #112 (suggestion): with state_scores,support_choice the second stage builds its candidates
        # with the service's parameters, so the encouragement line is a candidate there too while the switch acts.
        for choice_apply in (True, False):
            with self.subTest(choice_apply=choice_apply):
                service = self.service(lambda request: httpx.Response(200, json=jev_answer(DELAY)),
                                       choice_apply=choice_apply, stages=(ScoreStage(), SupportChoiceStage()))
                self.observe(service, 2)
                await service.drain()
                first, second = self.bodies
                offered = list(second["questions"]["support_choice"]["criteria"])
                self.assertEqual(offered, [NOTICE, DELAY, "none"] if choice_apply else [NOTICE, "none"])
                if choice_apply:
                    self.assertEqual(list(first["questions"]["queue_support"]["criteria"]), offered[:-1],
                                     "both stages offer the same 3-1 options")

    async def test_a_choice_withdrawn_for_a_grown_cart_does_not_come_back_under_the_other_name(self):
        # The notice and the encouragement line are one sentence on the order screen: once the cart grew, neither
        # comes back in that tag scope.
        for choice, other in ((DELAY, NOTICE), (NOTICE, DELAY)):
            with self.subTest(choice=choice):
                service = self.service(lambda request, c=choice: httpx.Response(200, json=jev_answer(c)))

                def observe(seconds, cart):
                    return service.observe("s1", ending_at(seconds), measurable=True, situation=situation(QUEUE),
                                           gaze=True, fixes_segment=0, cart_items=cart)

                observe(2, 1)
                await service.drain()
                shown = observe(4, 1)
                await service.drain()
                self.assertEqual((shown.transition, shown.support, shown.decided_by), ("keep", choice, "jev"))
                gone = observe(6, 2)
                await service.drain()
                after = observe(8, 2)
                await service.drain()
                self.assertEqual(((gone.transition, gone.support), (after.transition, after.support)),
                                 (("withdraw", choice), ("none", None)), f"{other} stays shut too")
                self.assertEqual({w["support"] for w in self.repository.state("s1").withdrawn}, {NOTICE, DELAY})

    async def test_the_window_that_opens_the_choice_holds_it_for_jev(self):
        service = self.service(lambda request: httpx.Response(200, json=jev_answer(DELAY)))
        first = self.observe(service, 2)
        self.assertEqual((first.transition, first.support, service.awaiting("s1")), ("open", NOTICE, "d0001"))
        await service.drain()

    async def test_a_window_whose_call_cannot_be_made_shows_the_default_notice_without_waiting(self):
        # The session's previous call is still in flight, so the window that opens the choice asks nothing
        # (skipped_in_flight) and does not wait for an answer: the default notice shows in this window.
        release = asyncio.Event()

        async def slow(request):
            await release.wait()
            return httpx.Response(200, json=jev_answer(DELAY))

        service = self.service(slow)
        self.observe(service, 2, tag="none")                  # asks Jev; the answer does not come yet
        first = self.observe(service, 4)
        record = self.repository.windows("s1")[-1]
        self.assertEqual((first.transition, first.support, service.awaiting("s1")), ("open", NOTICE, None))
        self.assertEqual((record.jev, record.decision.get("awaiting_jev")), ("skipped_in_flight", None))
        release.set()
        await service.drain()

    async def test_a_chosen_defer_shows_nothing_and_keeps_4_1_and_3_1_shut_in_the_tag_scope(self):
        service = self.service(lambda request: httpx.Response(200, json=jev_answer(DEFER)))
        first = self.observe(service, 2, tremor=True)
        self.assertEqual(first.cues["options"], [NOTICE, DELAY, DEFER])
        await service.drain()
        following = service.observe("s1", ending_at(4), measurable=True, situation=situation(QUEUE), gaze=True,
                                    fixes_segment=0)
        state = self.repository.state("s1")
        self.assertEqual(following.transition, "none", "no 3-1 again, no 4-1 ask")
        self.assertEqual(self.repository.windows("s1")[-1].inputs["fixes_recent"], 2, "the 4-1 cue is still there")
        self.assertIsNone(state.held)
        self.assertEqual([(w["support"], w["reason"], w["scope"][1]) for w in state.withdrawn], [(DEFER, "defer", QUEUE)])
        third = service.observe("s1", ending_at(5), measurable=True, situation=situation(QUEUE), gaze=True, fixes_segment=1)
        self.assertNotIn(third.support, (NOTICE, DELAY, BIG))
        # another tag scope (the next screen): 3-1 may open again
        again = service.observe("s1", ending_at(7, screen="review"), measurable=True, situation=situation(QUEUE),
                                gaze=True, fixes_segment=0)
        self.assertEqual((again.transition, again.scene, again.decision_id), ("open", "3-1", "d0002"))
        await service.drain()

    async def test_no_valid_answer_by_the_next_window_opens_the_default(self):
        cases = {
            "unavailable": lambda request: httpx.Response(529, json={"error": "busy"}),
            "mismatch: no choice": lambda request: httpx.Response(200, json=jev_answer()),
            "mismatch: a choice not offered": lambda request: httpx.Response(200, json=jev_answer(BIG)),
        }
        for name, handler in cases.items():
            with self.subTest(name):
                service = self.service(handler)
                _, following, (held, _) = await self.opened_then_next(service)
                self.assertEqual((following.support, following.decided_by), (NOTICE, "rule_placeholder"))
                self.assertEqual(self.repository.records("s1")[0].reason, name.split(":")[0])
        with self.subTest("build_error"), patch.object(ScoreStage, "build", side_effect=RuntimeError("boom")):
            service = self.service(lambda request: httpx.Response(200, json=jev_answer(DELAY)))
            _, following, _ = await self.opened_then_next(service)
            self.assertEqual((following.support, following.decided_by), (NOTICE, "rule_placeholder"))
            self.assertEqual(self.repository.records("s1")[0].reason, "build_error")

    async def test_a_late_answer_is_recorded_only(self):
        service = self.service(lambda request: httpx.Response(200, json=jev_answer(DELAY)))
        _, following, _ = await self.opened_then_next(service, drain=False)   # the next window came first
        self.assertEqual((following.support, following.decided_by), (NOTICE, "rule_placeholder"))
        record = self.repository.records("s1")[0]
        self.assertEqual((record.outcome, record.answers["queue_support"]["choice"]), ("answered", DELAY))
        self.assertEqual(self.repository.state("s1").held.support, NOTICE)

    async def test_an_answer_for_another_decision_is_ignored(self):
        replies = [httpx.Response(529, json={"error": "busy"}), httpx.Response(200, json=jev_answer(DELAY))]
        service = self.service(lambda request: replies.pop(0) if replies else httpx.Response(200, json=jev_answer()))
        first = self.observe(service, 2)
        await service.drain()
        inp = window_input(ending_at(2), True, situation(QUEUE), True)
        (record,) = [r for r in await service.ask_shadow("s1", ending_at(2), inp, replace(first, decision_id="d0000"))]
        self.assertEqual((record.outcome, record.decision_id), ("answered", "d0000"))
        following = self.observe(service, 4, tag="none")
        self.assertEqual((following.support, following.decided_by), (NOTICE, "rule_placeholder"))
        await service.drain()

    def unmeasurable(self, service, seconds):
        """A 2 s window ending `seconds` after T0 without a press, not measurable, the tag still in its situation."""
        return service.observe("s1", ending_at(seconds, tap_count=0), measurable=False, situation=situation(QUEUE),
                               gaze=True)

    async def test_a_next_window_that_is_not_measurable_shows_no_new_support(self):
        # Backend review of #112 [P2]: Jev chose the encouragement line and the next window is not measurable. Such a
        # window keeps only what is already shown (the rule table's keep rule), and the held choice is not shown yet.
        service = self.service(lambda request: httpx.Response(200, json=jev_answer(DELAY)))
        self.observe(service, 2)
        await service.drain()
        unmeasurable = self.unmeasurable(service, 4)
        self.assertEqual((unmeasurable.transition, unmeasurable.support, unmeasurable.decided_by),
                         ("none", None, "rule_placeholder"))
        self.assertEqual(service.awaiting("s1"), "d0001", "still held, not shown")
        following = self.observe(service, 6, tag="none")       # the first measurable window opens what Jev chose
        await service.drain()
        self.assertEqual((following.transition, following.support, following.decided_by, following.decision_id),
                         ("keep", DELAY, "jev", "d0001"))
        self.assertIsNone(service.awaiting("s1"))
        _, skipped, opened = self.repository.windows("s1")
        self.assertNotIn("jev_choice", skipped.decision)
        self.assertEqual(opened.decision["jev_choice"], {"decision_id": "d0001", "support": DELAY, "decided_by": "jev",
                                                        "confidence": 0.9})
        self.assertEqual(self.repository.state("s1").held.shown_t, opened.t, "shown from the window that showed it")

    async def test_the_answer_deadline_stays_the_next_window_when_that_window_is_not_measurable(self):
        # Backend review of #112 [P2]: the answer deadline and the showing are apart. The next placed window ends the
        # wait for Jev, measurable or not; an answer after it is a record only, and the default opens.
        service = self.service(lambda request: httpx.Response(200, json=jev_answer(DELAY)))
        self.observe(service, 2)                                # its call has not run yet
        unmeasurable = self.unmeasurable(service, 4)
        await service.drain()                                   # Jev answers after the next window
        following = self.observe(service, 6, tag="none")
        await service.drain()
        self.assertEqual(unmeasurable.transition, "none")
        self.assertEqual((following.transition, following.support, following.decided_by),
                         ("keep", NOTICE, "rule_placeholder"))
        record = self.repository.records("s1")[0]
        self.assertEqual((record.outcome, record.answers["queue_support"]["choice"]), ("answered", DELAY))

    async def test_a_held_choice_expires_with_the_session(self):
        # Backend review of #112 [P3]: no next window comes (the order ended, the screen closed). Past the store's
        # retention the window records are gone, and so is the choice held for Jev.
        now = [T0]
        service = self.service(lambda request: httpx.Response(200, json=jev_answer(DELAY)),
                               repository=DecisionRepository(clock=lambda: now[0]))
        self.observe(service, 2)
        await service.drain()
        self.assertEqual(service.awaiting("s1"), "d0001")
        now[0] = T0 + RETENTION + timedelta(seconds=1)
        self.assertEqual(self.repository.windows("s1"), [])
        self.assertIsNone(service.awaiting("s1"))

    async def test_a_late_answer_after_the_session_stopped_holds_nothing(self):
        # Backend review of #112 [P3]: Jev's answer arrives after the session expired; it keeps nothing for the session.
        now, gate = [T0], asyncio.Event()

        async def slow(request):
            await gate.wait()
            return httpx.Response(200, json=jev_answer(DELAY))

        service = self.service(slow, repository=DecisionRepository(clock=lambda: now[0]))
        self.observe(service, 2)                                # held for Jev; its call waits
        await asyncio.sleep(0)
        now[0] = T0 + RETENTION + timedelta(seconds=1)          # no next window: the session expires
        gate.set()
        await service.drain()
        self.assertIsNone(service.awaiting("s1"))
        self.assertEqual((self.repository.records("s1"), self.repository.windows("s1")), ([], []))

    async def test_a_2_2_question_ranked_ahead_replaces_the_choice_in_the_window_that_shows_it(self):
        # The window that shows the chosen support keeps it against a row ranked after it only. A new-customer event
        # pending, a press and a cart that is not empty open 2-2 there as they do without the switch, and that press
        # uses the event once.
        event = "main_user_changed@40"
        for choice_apply in (True, False):
            with self.subTest(choice_apply=choice_apply):
                service = self.service(lambda request: httpx.Response(200, json=jev_answer(DELAY)), choice_apply=choice_apply)

                def observe(seconds, tag):
                    return service.observe("s1", ending_at(seconds), measurable=True, situation=situation(tag),
                                           gaze=True, fixes_segment=0, cart_items=1)

                observe(2, QUEUE)
                await service.drain()
                state = self.repository.state("s1")
                state.user_changed_seen, state.user_changed_pending = [event], [event]
                self.repository.save_state("s1", state)
                asked = observe(4, "none")
                after = observe(6, "none")
                await service.drain()
                self.assertEqual((asked.transition, asked.support, asked.scene, asked.decision_id), ("replace", SWAP, "2-2", "d0002"))
                self.assertEqual(asked.meta["user_changed_used"], [event])
                self.assertEqual(self.repository.state("s1").user_changed_pending, [], "used by that press")
                self.assertEqual((after.transition, after.decision_id, after.meta.get("user_changed_used")), ("keep", "d0002", None),
                                 "used once: the next press opens no second 2-2")
                if choice_apply:
                    self.assertEqual(self.repository.windows("s1")[1].decision["jev_choice"]["support"], DELAY)

    async def test_a_3_2_wait_ranked_ahead_replaces_the_choice_in_the_window_that_shows_it(self):
        for choice_apply in (True, False):
            with self.subTest(choice_apply=choice_apply):
                service = self.service(lambda request: httpx.Response(200, json=jev_answer(DELAY)), choice_apply=choice_apply)
                _, following, _ = await self.opened_then_next(service, next_tag=BUSY)
                self.assertEqual((following.transition, following.support, following.scene, following.decision_id,
                                  following.session_signal), ("replace", WAIT, "3-2", "d0002", {"name": HOLD_TIMER}))

    async def test_without_a_timely_answer_the_default_notice_shows_and_the_4_1_ask_comes_one_window_later(self):
        # No answer, or an answer that comes after the next window: the default notice is the support of the window that
        # shows the choice, and the 4-1 ask whose cues still hold replaces it in the window after.
        for name, handler, drain in (("no answer", lambda request: httpx.Response(529, json={"error": "busy"}), True),
                                     ("late answer", lambda request: httpx.Response(200, json=jev_answer(DELAY)), False)):
            with self.subTest(name):
                service = self.service(handler)
                first, following, _ = await self.opened_then_next(service, tremor=True, drain=drain)
                third = self.observe(service, 6, tag="none")
                await service.drain()
                self.assertEqual(first.cues["options"], [NOTICE, DELAY, DEFER])
                self.assertEqual((following.transition, following.support, following.decided_by, following.decision_id),
                                 ("keep", NOTICE, "rule_placeholder", "d0001"))
                self.assertEqual([w.inputs["fixes_recent"] for w in self.repository.windows("s1")[1:]], [2, 2],
                                 "the 4-1 cues hold in both windows")
                self.assertEqual((third.transition, third.support, third.decision_id), ("replace", BIG, "d0002"))

    async def test_off_nothing_changes(self):
        for name, kwargs in (("switch off", {"choice_apply": False}),
                             ("no state_scores stage", {"stages": (SupportChoiceStage(),)})):
            with self.subTest(name):
                service = self.service(lambda request: httpx.Response(200, json=jev_answer(DEFER)), **kwargs)
                first, following, records = await self.opened_then_next(service, tremor=True, next_tag=QUEUE)
                self.assertEqual((first.transition, first.support, first.cues["options"]), ("open", NOTICE, [NOTICE, DEFER]))
                self.assertIsNone(service.awaiting("s1"))
                # today: the notice was shown at once and the 4-1 ask replaces it; Jev's defer is a record only
                self.assertEqual((following.transition, following.support, following.decided_by),
                                 ("replace", BIG, "rule_placeholder"))
                self.assertTrue(all(set(r.decision) == RECORD_KEYS for r in records), "the records keep today's keys")
                self.assertTrue(all(r.jev_choice_apply is False for r in records), "and say the choice is not applied")
        service = DecisionService(DecisionRepository(), PILOT_PARAMS, None, choice_apply=True)
        self.assertFalse(service._params.jev_choice_on, "no client: the switch does not act")


class ChoiceFeaturesTests(FeaturesAppCase):
    """Through /features with DECISION_SEND_SUPPORT, a Jev key and the state_scores stage; Jev answers `choice`."""

    choice_apply, send_support, choice = True, True, DELAY

    def setUp(self):
        async def jev(request):
            return httpx.Response(200, json=jev_answer(self.choice))

        patcher = patch("app.main.create_jev_http", lambda api_key, base_url, timeout_seconds: REAL_CLIENT(
            base_url="https://api.typesafe.ai", transport=httpx.MockTransport(jev)))
        patcher.start()
        self.addCleanup(patcher.stop)
        super().setUp()

    def settings(self):
        return Settings(_env_file=None, openai_api_key=None, decision_send_support=self.send_support,
                        jev_api_key="jev-secret-value", jev_stages="state_scores", jev_choice_apply=self.choice_apply)

    def drained(self, start_s, end_s, engine=None, **touch):
        if engine is not None:
            self.engine(end_s, engine)
        response, record = self.features(start_s, end_s, **touch)
        self.client.portal.call(self.client.app.state.decision_service.drain)
        return response.json()["support"], record

    def test_the_record_keeps_whether_the_choice_is_applied(self):
        # Review of #112 (versions): the switch acts only with DECISION_SEND_SUPPORT; every record says whether it did.
        _, record = self.drained(0, 2)
        self.assertEqual((record.jev_choice_apply, record.send_support),
                         (self.choice_apply and self.send_support, self.send_support))

    def test_the_encouragement_jev_chose_answers_its_name_message_and_decided_by_jev(self):
        self.drained(0, 2)
        held, record = self.drained(2, 4, QUEUE)
        self.assertEqual((held, record.decision["awaiting_jev"]), (PLACEHOLDER_SUPPORT, True), "the window waits for Jev")
        opened, _ = self.drained(4, 6, "none")
        self.assertEqual(opened, {"preset": "step_guide", "requires_confirmation": False, "decided_by": "jev",
                                  "name": DELAY, "decision_id": "d0001", "steps_left": 2, "target_id": "cart_progress",
                                  "message_id": "delay_responsibility_notice"})

    def test_a_next_window_that_is_not_measurable_answers_no_support(self):
        # Backend review of #112 [P2], through /features: the window after the held 3-1 has no press and no engine
        # window in its span (not measurable). It answers no support; the measurable window after it opens Jev's choice.
        self.drained(0, 2)
        held, _ = self.drained(2, 4, QUEUE)
        unmeasurable, record = self.drained(6, 8, taps=0)
        opened, _ = self.drained(8, 10)
        self.assertEqual((held, unmeasurable, record.inputs["measurable"]),
                         (PLACEHOLDER_SUPPORT, PLACEHOLDER_SUPPORT, False))
        self.assertEqual(opened, {"preset": "step_guide", "requires_confirmation": False, "decided_by": "jev",
                                  "name": DELAY, "decision_id": "d0001", "steps_left": 2, "target_id": "cart_progress",
                                  "message_id": "delay_responsibility_notice"})

    def queue_with_tremor(self, choice):
        """The case of the #112 review: a new session; the queue tag while facing the screen with two near misses fixed
        at once (the 4-1 ask opens beside 3-1, and the defer joins its options), then two windows facing the screen with
        no tag. Jev answers `choice` (None: an answer without the choice, no valid answer). [(support of the /features
        answer, window record)] of the three windows after the session's first one."""
        self.choice, self.session_id = choice, self.new_session()

        def window(start_s, end_s, tag=None, fixes=0):
            if tag is not None:
                self.engine(end_s, tag)
            body = touch_body(start_s, end_s)
            body["touch"]["scene_signals"] = signals(fixes=fixes)
            response = self.client.post(f"/api/v1/sessions/{self.session_id}/features", json=body)
            self.assertEqual(response.status_code, 200)
            self.client.portal.call(self.client.app.state.decision_service.drain)
            return response.json()["support"], self.repository.windows(self.session_id)[-1]

        window(0, 2)
        return [window(2, 4, QUEUE, fixes=2), window(4, 6, "none"), window(6, 8, "none")]

    def test_the_chosen_notice_or_encouragement_shows_before_the_4_1_ask_that_opened_beside_it(self):
        # Change request on #112: the 4-1 ask opened in the same window replaced the chosen support before it was
        # shown (jev_choice d0001 on the record, large_button d0002 in the answer). The window that opens the choice
        # answers with it; the ask replaces it from the next window, as it replaces the notice without the switch. With
        # no valid answer the default notice is what that window answers.
        for choice, shown, message, by in ((DELAY, DELAY, "delay_responsibility_notice", "jev"),
                                           (NOTICE, NOTICE, "steps_left_notice", "jev"),
                                           (None, NOTICE, "steps_left_notice", "rule_placeholder")):
            with self.subTest(choice=choice):
                (held, first), (opened, second), (asked, third) = self.queue_with_tremor(choice)
                self.assertEqual((held, first.decision["awaiting_jev"]), (PLACEHOLDER_SUPPORT, True), "the window waits for Jev")
                self.assertEqual(list(first.decision["policy"]["choice_actions"]), [NOTICE, DELAY, DEFER], "three options")
                self.assertEqual(opened, {"preset": "step_guide", "requires_confirmation": False, "decided_by": by,
                                          "name": shown, "decision_id": "d0001", "steps_left": 2,
                                          "target_id": "cart_progress", "message_id": message})
                self.assertEqual((second.decision["transition"], second.decision["jev_choice"]),
                                 ("keep", {"decision_id": "d0001", "support": shown, "decided_by": by,
                                            "confidence": 0.9 if choice is not None else None}))
                self.assertEqual((second.inputs["fixes_recent"], second.inputs["gaze"]), (2, True), "the 4-1 cues hold")
                self.assertEqual((asked["name"], asked["preset"], asked["requires_confirmation"], asked["decision_id"]),
                                 (BIG, "large_button", True, "d0002"))
                self.assertEqual((third.decision["transition"], third.decision["support"], third.decision["scene"]),
                                 ("replace", BIG, "4-1"))


class ChoiceOffFeaturesTests(ChoiceFeaturesTests):
    choice_apply = False

    def test_the_chosen_notice_or_encouragement_shows_before_the_4_1_ask_that_opened_beside_it(self):
        (notice, first), (asked, second), _ = self.queue_with_tremor(DELAY)
        self.assertEqual((notice["name"], notice["decision_id"], notice["decided_by"]), (NOTICE, "d0001", "rule_placeholder"),
                         "today: the notice at once")
        self.assertEqual((asked["name"], asked["decision_id"], second.decision["transition"]), (BIG, "d0002", "replace"),
                         "today: the 4-1 ask replaces it in the next window")
        self.assertEqual((set(first.decision), set(second.decision)), (RECORD_KEYS, RECORD_KEYS))

    def test_the_encouragement_jev_chose_answers_its_name_message_and_decided_by_jev(self):
        self.drained(0, 2)
        notice, record = self.drained(2, 4, QUEUE)
        self.assertEqual((notice["name"], notice["message_id"], notice["decided_by"]),
                         (NOTICE, "steps_left_notice", "rule_placeholder"), "today: the notice at once")
        self.assertEqual(set(record.decision), RECORD_KEYS)

    def test_a_next_window_that_is_not_measurable_answers_no_support(self):
        self.drained(0, 2)
        notice, _ = self.drained(2, 4, QUEUE)
        kept, record = self.drained(6, 8, taps=0)
        self.assertEqual(record.inputs["measurable"], False)
        self.assertEqual((notice["name"], kept["name"], kept["decision_id"]), (NOTICE, NOTICE, "d0001"),
                         "today: the notice shown at once stays in a window that is not measurable")


class ChoiceWithoutSendSupportTests(ChoiceFeaturesTests):
    send_support = False

    def test_the_encouragement_jev_chose_answers_its_name_message_and_decided_by_jev(self):
        self.drained(0, 2)
        support, _ = self.drained(2, 4, QUEUE)
        self.assertEqual(support, PLACEHOLDER_SUPPORT)
        self.assertFalse(self.client.app.state.decision_service._params.jev_choice_on)

    def test_a_next_window_that_is_not_measurable_answers_no_support(self):
        self.drained(0, 2)
        supports = [self.drained(2, 4, QUEUE)[0], self.drained(6, 8, taps=0)[0], self.drained(8, 10)[0]]
        self.assertEqual(supports, [PLACEHOLDER_SUPPORT] * 3)

    def test_the_chosen_notice_or_encouragement_shows_before_the_4_1_ask_that_opened_beside_it(self):
        supports = [support for support, _ in self.queue_with_tremor(DELAY)]
        self.assertEqual(supports, [PLACEHOLDER_SUPPORT] * 3)


if __name__ == "__main__":
    unittest.main()
