"""Scene 3-1 with JEV_CHOICE_APPLY: Jev chooses among the remaining-steps notice, the encouragement line and the defer;
the choice opens at the session's next placed window (JP 0-7), the rule table's default when no valid
answer came by then. With the switch off nothing changes."""

import json
import unittest
from dataclasses import replace
from unittest.mock import patch

import httpx

from app.common.config.settings import Settings
from app.infrastructure.external.jev_client import JevClient
from app.modules.decision.jev_questions import STATE_QUESTIONS, ScoreStage, SupportChoiceStage
from app.modules.decision.repository import DecisionRepository
from app.modules.decision.rule_table import CHOICE_CRITERIA, decide
from app.modules.decision.schemas import BIG, DEFER, DELAY, NOTICE, PILOT_PARAMS, QUEUE, SessionState
from app.modules.decision.service import DecisionService, window_input
from app.modules.decision.tests.test_decision import ending_at, situation, window
from app.modules.sessions.tests.test_vision_windows import PLACEHOLDER_SUPPORT, FeaturesAppCase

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
    def service(self, handler, choice_apply=True, stages=(ScoreStage(),)):
        self.bodies = []

        def capture(request):
            self.bodies.append(json.loads(request.content))
            return handler(request)

        self.http = httpx.AsyncClient(base_url="https://api.typesafe.ai", transport=httpx.MockTransport(capture))
        self.addAsyncCleanup(self.http.aclose)
        self.repository = DecisionRepository()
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
                self.assertEqual(opened.decision["jev_choice"], {"decision_id": "d0001", "support": choice, "decided_by": "jev"})
                self.assertEqual(self.repository.state("s1").held.support, choice, "the tag is gone: the choice still opens")
                self.assertIn(DELAY, self.bodies[0]["questions"]["queue_support"]["criteria"])

    async def test_the_window_that_opens_the_choice_holds_it_for_jev(self):
        service = self.service(lambda request: httpx.Response(200, json=jev_answer(DELAY)))
        first = self.observe(service, 2)
        self.assertEqual((first.transition, first.support, service.awaiting("s1")), ("open", NOTICE, "d0001"))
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

    def drained(self, start_s, end_s, engine=None):
        if engine is not None:
            self.engine(end_s, engine)
        response, record = self.features(start_s, end_s)
        self.client.portal.call(self.client.app.state.decision_service.drain)
        return response.json()["support"], record

    def test_the_encouragement_jev_chose_answers_its_name_message_and_decided_by_jev(self):
        self.drained(0, 2)
        held, record = self.drained(2, 4, QUEUE)
        self.assertEqual((held, record.decision["awaiting_jev"]), (PLACEHOLDER_SUPPORT, True), "the window waits for Jev")
        opened, _ = self.drained(4, 6, "none")
        self.assertEqual(opened, {"preset": "step_guide", "requires_confirmation": False, "decided_by": "jev",
                                  "name": DELAY, "decision_id": "d0001", "steps_left": 2, "target_id": "cart_progress",
                                  "message_id": "delay_responsibility_notice"})


class ChoiceOffFeaturesTests(ChoiceFeaturesTests):
    choice_apply = False

    def test_the_encouragement_jev_chose_answers_its_name_message_and_decided_by_jev(self):
        self.drained(0, 2)
        notice, record = self.drained(2, 4, QUEUE)
        self.assertEqual((notice["name"], notice["message_id"], notice["decided_by"]),
                         (NOTICE, "steps_left_notice", "rule_placeholder"), "today: the notice at once")
        self.assertEqual(set(record.decision), RECORD_KEYS)


class ChoiceWithoutSendSupportTests(ChoiceFeaturesTests):
    send_support = False

    def test_the_encouragement_jev_chose_answers_its_name_message_and_decided_by_jev(self):
        self.drained(0, 2)
        support, _ = self.drained(2, 4, QUEUE)
        self.assertEqual(support, PLACEHOLDER_SUPPORT)
        self.assertFalse(self.client.app.state.decision_service._params.jev_choice_on)


if __name__ == "__main__":
    unittest.main()
