import asyncio
import json
import threading
import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import patch
from uuid import uuid4

import httpx
from fastapi.testclient import TestClient

from app.common.config.settings import Settings
from app.infrastructure.external.openai_client import OpenAiClient
from app.main import create_app
from app.modules.voice.interpreter import OpenAiVoiceInterpreter, StubVoiceInterpreter
from app.modules.voice.exceptions import VoiceSessionCompleted
from app.modules.voice.executor import CartChanged, ToolExecutionFailed
from app.modules.voice.repository import HISTORY_TURNS, VoiceRepository
from app.modules.voice.service import (
    ASK_MENU_REPLY, FALLBACK_REPLY, OFF_MENU_REPLY, REPLY_MAX, SOLD_OUT_REPLY, TEMPERATURE_QUESTION,
    ask_for_missing_temperature, require_cart_items, require_named_products,
)
from app.modules.voice.schemas import (
    CartLine, MenuItem, VoiceErrorResponse, VoiceInterpretation, VoiceRequestCreate, VoiceTurn,
)

BODY = {
    "text": "아이스 아메리카노 두 개 담아줘",
    "alternatives": [{"text": "아이스 아메리카노 두 개 담아줘", "confidence": 0.91}],
    "screen_id": "menu_list",
}
MENU = [
    MenuItem(product_id="americano", name="아메리카노", available=True,
             temperatures=["iced", "hot"]),
    MenuItem(product_id="sandwich", name="에그 샌드위치", available=True, temperatures=[]),
    MenuItem(product_id="latte", name="카페 라떼", available=False, temperatures=["hot"]),
]
ADD_AMERICANO = {"tool": "add_cart_item",
                 "arguments": {"product_id": "americano", "temperature": "iced", "quantity": 2}}
CONFIRM = "아이스 아메리카노 2잔 담을까요?"


def call(tool, product_id, temperature, quantity=None):
    arguments = {"product_id": product_id, "temperature": temperature}
    if quantity is not None:
        arguments["quantity"] = quantity
    return {"tool": tool, "arguments": arguments}


def interpretation(*tool_calls, reply_text=None):
    if not reply_text:
        status = "completed"
    else:
        status = "needs_confirmation" if tool_calls else "needs_clarification"
    return VoiceInterpretation.model_validate(
        {"status": status, "tool_calls": list(tool_calls), "reply_text": reply_text}
    )


class FakeInterpreter:
    def __init__(self):
        self.result = interpretation(ADD_AMERICANO)
        self.calls = 0
        self.menus = []
        self.histories = []
        self.carts = []

    async def interpret(self, request, menu, history, cart=()):
        self.calls += 1
        self.menus.append(menu)
        self.histories.append(history)
        self.carts.append(list(cart))
        if isinstance(self.result, Exception):
            raise self.result
        return self.result


class VoiceApiCase(unittest.TestCase):
    """App with a fake interpreter and the small MENU; SETTINGS overrides defaults."""

    SETTINGS: dict = {}

    def setUp(self):
        self.interpreter = FakeInterpreter()
        for target, value in (("app.main.build_voice_interpreter", self.interpreter),
                              ("app.main.menu_from_products", MENU)):
            patcher = patch(target, return_value=value)
            patcher.start()
            self.addCleanup(patcher.stop)
        app = create_app(Settings(_env_file=None, openai_api_key=None, **self.SETTINGS))
        self.client = self.enterContext(TestClient(app))
        self.session_id = self.client.post("/api/v1/sessions").json()["session_id"]

    def post(self, body=None, key=None, session_id=None):
        return self.client.post(
            f"/api/v1/sessions/{session_id or self.session_id}/voice/requests",
            json=BODY if body is None else body,
            headers={"Idempotency-Key": key or str(uuid4())},
        )

    def say(self, text, session_id=None):
        body = {**BODY, "text": text, "alternatives": []}
        return self.post(body=body, session_id=session_id).json()["request_id"]

    def status(self, request_id, session_id=None):
        return self.client.get(
            f"/api/v1/sessions/{session_id or self.session_id}/voice/requests/{request_id}"
        )

    def complete_order(self):
        base = f"/api/v1/sessions/{self.session_id}"
        added = self.client.post(f"{base}/cart/items", json={
            "product_id": "americano", "temperature": "iced",
            "quantity": 1, "expected_version": 0,
        }, headers={"Idempotency-Key": str(uuid4())})
        self.assertEqual(added.status_code, 200)
        ordered = self.client.post(f"{base}/orders", json={"expected_version": 1},
                                   headers={"Idempotency-Key": str(uuid4())})
        self.assertEqual(ordered.status_code, 201)

    def cart(self):
        return self.client.get(f"/api/v1/sessions/{self.session_id}/cart").json()

    def add_by_touch(self, product_id, temperature, quantity=1):
        """Put something in the cart the way the touch screen does (real catalog)."""
        cart = self.cart()
        added = self.client.post(f"/api/v1/sessions/{self.session_id}/cart/items", json={
            "product_id": product_id, "temperature": temperature, "quantity": quantity,
            "expected_version": cart["version"],
        }, headers={"Idempotency-Key": str(uuid4())})
        self.assertEqual(added.status_code, 200, added.text)


class VoiceApiTests(VoiceApiCase):
    def test_accepts_and_returns_tool_calls_without_claiming_changes(self):
        response = self.post()
        self.assertEqual(response.status_code, 202)
        accepted = response.json()
        self.assertEqual(accepted["status"], "accepted")
        self.assertTrue(accepted["request_id"].startswith("vr_"))
        # TestClient runs background tasks before returning the response.
        self.assertEqual(self.status(accepted["request_id"]).json(), {
            "request_id": accepted["request_id"], "status": "completed",
            "reply_text": None, "tool_calls": [ADD_AMERICANO], "actions": [], "error": None,
        })
        self.assertEqual(self.interpreter.menus, [MENU])
        self.assertEqual(self.cart()["items"], [])  # the default does not execute tool_calls

    def test_needs_clarification_is_reported(self):
        question = "라떼는 아이스, 따뜻한 것 중 무엇으로 할까요?"
        self.interpreter.result = interpretation(reply_text=question)
        body = self.status(self.post().json()["request_id"]).json()
        self.assertEqual(body["status"], "needs_clarification")
        self.assertEqual(body["reply_text"], question)
        self.assertEqual(body["tool_calls"], [])

    def test_needs_confirmation_returns_proposal_and_short_question(self):
        self.interpreter.result = interpretation(ADD_AMERICANO, reply_text=CONFIRM)
        body = self.status(self.post().json()["request_id"]).json()
        self.assertEqual(body["status"], "needs_confirmation")
        self.assertEqual(body["reply_text"], CONFIRM)
        self.assertEqual(body["tool_calls"], [ADD_AMERICANO])
        self.assertEqual(body["actions"], [])

    def test_confirmation_answer_is_read_with_previous_proposal(self):
        proposal = interpretation(ADD_AMERICANO, reply_text=CONFIRM)
        self.interpreter.result = proposal
        self.say("아이스 아메리카노 두 개")
        self.interpreter.result = interpretation(ADD_AMERICANO)
        body = self.status(self.say("네 그걸로 주세요")).json()  # not a bare "네": the model reads it
        self.assertEqual(body["status"], "completed")
        self.assertEqual(body["tool_calls"], [ADD_AMERICANO])
        first, second = self.interpreter.histories
        self.assertEqual(first, [])
        self.assertEqual(len(second), 1)
        self.assertEqual(second[0].request.text, "아이스 아메리카노 두 개")
        self.assertEqual(second[0].result, proposal)

    def test_history_is_per_session_and_limited(self):
        for index in range(HISTORY_TURNS + 2):
            self.say(f"발화 {index}")
        other = self.client.post("/api/v1/sessions").json()["session_id"]
        self.say("다른 손님", session_id=other)
        self.say("마지막")
        self.assertEqual(self.interpreter.histories[-2], [])  # other session starts empty
        history = self.interpreter.histories[-1]
        self.assertEqual(len(history), HISTORY_TURNS)
        self.assertEqual(history[0].request.text, "발화 2")
        self.assertEqual(history[-1].request.text, f"발화 {HISTORY_TURNS + 1}")

    def test_failed_requests_stay_out_of_history(self):
        self.interpreter.result = None
        self.say("실패할 요청")
        self.interpreter.result = RuntimeError("boom")
        self.say("터진 요청")
        self.interpreter.result = interpretation(call("add_cart_item", "mocha", "iced", 1))
        self.say("메뉴에 없는 요청")  # a question, not a failure: it stays as context
        self.interpreter.result = interpretation(ADD_AMERICANO)
        self.say("아메리카노")
        self.say("다음")
        self.assertEqual([t.request.text for t in self.interpreter.histories[-1]], ["메뉴에 없는 요청", "아메리카노"])

    def test_ignored_speech_is_reported_without_reply_or_history(self):
        self.interpreter.result = VoiceInterpretation(status="ignored", tool_calls=[], reply_text=None)
        body = self.status(self.say("너 뭐 먹을래?")).json()
        self.assertEqual(body["status"], "ignored")
        self.assertEqual((body["reply_text"], body["tool_calls"], body["actions"]), (None, [], []))
        self.interpreter.result = interpretation(ADD_AMERICANO)
        self.say("아메리카노")
        self.say("다음")
        self.assertEqual([t.request.text for t in self.interpreter.histories[-1]], ["아메리카노"])

    def test_tool_calls_on_menu_are_kept_in_order(self):
        self.add_by_touch("sandwich", None, 1)
        self.add_by_touch("latte", "hot", 1)
        valid = [
            call("update_cart_item", "sandwich", None, 3),
            call("remove_cart_item", "latte", "hot"),  # unavailable items can still leave the cart
        ]
        self.interpreter.result = interpretation(*valid)
        request_id = self.say("샌드위치 세 개로 바꾸고 라떼는 빼 주세요")
        self.assertEqual(self.status(request_id).json()["tool_calls"], valid)

    def test_tool_calls_off_menu_are_rejected(self):
        for bad, reply in (
            (call("add_cart_item", "mocha", "iced", 1), OFF_MENU_REPLY),     # not on menu
            (call("remove_cart_item", "mocha", "iced"), OFF_MENU_REPLY),     # not on menu, whatever the tool
            (call("add_cart_item", "latte", "hot", 1), SOLD_OUT_REPLY),      # unavailable
            (call("remove_cart_item", "latte", "iced"), OFF_MENU_REPLY),     # the drink does not come iced
        ):
            for reply_text in (None, "담을까요?"):  # completed and proposals alike
                self.interpreter.result = interpretation(ADD_AMERICANO, bad, reply_text=reply_text)
                body = self.status(self.post().json()["request_id"]).json()
                # Voice still works, so ask again rather than send the customer to the screen.
                self.assertEqual(body["status"], "needs_clarification", bad)
                self.assertEqual(body["tool_calls"], [])
                self.assertEqual(body["reply_text"], reply, bad)
                self.assertIsNone(body["error"])
                self.assertLessEqual(len(reply), REPLY_MAX)

    def test_temperature_on_a_product_without_one_stays_a_failure(self):
        # The customer named a product on sale; the fault is the model's format, so the
        # kiosk must not say the product cannot be ordered.
        for reply_text in (None, "담을까요?"):
            self.interpreter.result = interpretation(call("add_cart_item", "sandwich", "hot", 1), reply_text=reply_text)
            body = self.status(self.say("에그 샌드위치 하나 주세요")).json()
            self.assertEqual((body["status"], body["error"]["code"]), ("failed", "ai_unavailable"))
            self.assertEqual(body["tool_calls"], [])

    def test_menu_that_cannot_be_read_fails_the_request_and_frees_the_session(self):
        with patch("app.main.menu_from_products", side_effect=RuntimeError("store down")):
            body = self.status(self.say("아메리카노")).json()
        self.assertEqual((body["status"], body["error"]["code"]), ("failed", "ai_unavailable"))
        # The request left "processing", so the next one is accepted instead of 409.
        self.assertEqual(self.post().status_code, 202)

    def test_drink_without_temperature_becomes_temperature_question(self):
        for reply_text in (None, "담을까요?"):  # completed and proposals alike
            self.interpreter.result = interpretation(
                call("add_cart_item", "americano", None, 2), reply_text=reply_text)
            body = self.status(self.post().json()["request_id"]).json()
            self.assertEqual(body["status"], "needs_clarification")
            self.assertEqual(body["tool_calls"], [])
            self.assertIn("아메리카노", body["reply_text"])
            self.assertIsNone(body["error"])

    def test_single_allowed_temperature_is_filled_in(self):
        self.add_by_touch("latte", "hot", 1)
        self.interpreter.result = interpretation(call("remove_cart_item", "latte", None))
        body = self.status(self.say("라떼 빼 주세요")).json()
        self.assertEqual(body["status"], "completed")
        self.assertEqual(body["tool_calls"], [call("remove_cart_item", "latte", "hot")])

    def test_temperature_question_is_kept_for_the_next_answer(self):
        self.interpreter.result = interpretation(call("add_cart_item", "americano", None, 1))
        self.say("아메리카노 하나")
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 1))
        body = self.status(self.say("아이스로요")).json()
        self.assertEqual(body["status"], "completed")
        previous = self.interpreter.histories[-1]
        self.assertEqual(len(previous), 1)
        self.assertEqual(previous[0].request.text, "아메리카노 하나")
        self.assertEqual(previous[0].result.status, "needs_clarification")

    def test_bare_yes_after_a_question_repeats_the_question(self):
        question = "카페 라떼는 아이스, 따뜻한 것 중 무엇으로 할까요?"
        self.interpreter.result = interpretation(reply_text=question)
        self.say("카페라떼 하나요")
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "hot", 1))
        body = self.status(self.say("네.")).json()
        self.assertEqual(body["status"], "needs_clarification")
        self.assertEqual(body["reply_text"], question)
        self.assertEqual(self.interpreter.calls, 1, "질문을 다시 할 때는 OpenAI를 부르지 않음")

    def test_yes_after_a_proposal_completes_the_stored_proposal_without_openai(self):
        self.interpreter.result = interpretation(ADD_AMERICANO, reply_text=CONFIRM)
        self.say("아메리카노 두 잔")
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 20))
        body = self.status(self.say("네")).json()
        self.assertEqual(body["status"], "completed")
        self.assertEqual(body["tool_calls"], [ADD_AMERICANO], "제안과 다른 모델 출력은 쓰지 않음")
        self.assertEqual(self.interpreter.calls, 1, "수락은 OpenAI를 부르지 않음")
        # The accepted order is in the context for "하나 더" that may follow.
        self.say("다음")
        self.assertEqual(self.interpreter.histories[-1][-1].result.status, "completed")

    def test_modified_answer_after_a_proposal_is_proposed_again_not_completed(self):
        self.interpreter.result = interpretation(ADD_AMERICANO, reply_text=CONFIRM)
        self.say("아메리카노 두 잔")
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "hot", 2))
        body = self.status(self.say("아니 따뜻한 걸로요")).json()
        self.assertEqual(self.interpreter.calls, 2, "고친 대답은 OpenAI가 읽음")
        self.assertEqual(body["status"], "needs_confirmation")
        self.assertEqual(body["tool_calls"], [call("add_cart_item", "americano", "hot", 2)])
        self.assertEqual(body["reply_text"], "따뜻한 아메리카노 2잔 담을까요?")
        body = self.status(self.say("네")).json()
        self.assertEqual(body["status"], "completed")
        self.assertEqual(body["tool_calls"], [call("add_cart_item", "americano", "hot", 2)])

    def test_confirmation_text_comes_from_the_tool_calls_not_the_model(self):
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 20),
                                                 reply_text="아메리카노 2잔 담을까요?")
        body = self.status(self.say("아메리카노 스무 잔")).json()
        self.assertEqual(body["status"], "needs_confirmation")
        self.assertEqual(body["reply_text"], "아이스 아메리카노 20잔 담을까요?")

    def test_proposal_lapses_after_an_ignored_utterance(self):
        self.interpreter.result = interpretation(ADD_AMERICANO, reply_text=CONFIRM)
        self.say("아메리카노 두 잔")
        self.interpreter.result = VoiceInterpretation(status="ignored", tool_calls=[], reply_text=None)
        self.say("잠깐만 전화 좀")
        body = self.status(self.say("네")).json()
        self.assertEqual(body["status"], "needs_clarification")
        self.assertEqual(body["reply_text"], "어떤 메뉴를 주문할까요?")
        self.assertEqual(body["tool_calls"], [])

    def test_questioning_eo_is_not_an_acceptance(self):
        self.interpreter.result = interpretation(ADD_AMERICANO, reply_text=CONFIRM)
        self.say("아메리카노 두 잔")
        self.interpreter.result = interpretation(reply_text="다시 말씀해 주시겠어요?")
        body = self.status(self.say("어?")).json()
        self.assertEqual(self.interpreter.calls, 2)
        self.assertEqual(body["status"], "needs_clarification")

    def test_first_bare_answer_in_a_session_sends_no_tool_calls(self):
        self.interpreter.result = interpretation(ADD_AMERICANO)  # the model made one up
        body = self.status(self.say("네")).json()
        self.assertEqual(body["status"], "needs_clarification")
        self.assertEqual(body["tool_calls"], [])
        self.assertEqual(body["reply_text"], "어떤 메뉴를 주문할까요?")

    def test_temperature_only_answer_without_a_question_sends_no_tool_calls(self):
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "hot", 1))
        body = self.status(self.say("따뜻한 걸로요")).json()
        self.assertEqual(body["status"], "needs_clarification")
        self.assertEqual(body["tool_calls"], [])

    def test_product_named_earlier_in_the_session_is_kept(self):
        self.add_by_touch("americano", "iced", 2)
        self.interpreter.result = interpretation(ADD_AMERICANO)
        self.say("아이스 아메리카노 두 잔")
        self.interpreter.result = interpretation(call("update_cart_item", "americano", "iced", 3))
        body = self.status(self.say("하나 더요")).json()
        self.assertEqual(body["status"], "completed")
        self.assertEqual(body["tool_calls"], [call("update_cart_item", "americano", "iced", 3)])

    def test_current_cart_is_passed_to_the_interpreter(self):
        from app.modules.voice.schemas import CartLine

        self.add_by_touch("sandwich", None, 1)
        self.add_by_touch("americano", "hot", 2)
        self.say("하나 더요")
        self.assertEqual(self.interpreter.carts[-1], [
            CartLine(product_id="sandwich", temperature=None, quantity=1),
            CartLine(product_id="americano", temperature="hot", quantity=2),
        ])

    def test_one_more_of_a_product_added_by_touch_passes_the_name_check(self):
        # No voice turn named it; the customer put it in the cart by touch.
        self.add_by_touch("americano", "iced", 2)
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 1))
        body = self.status(self.say("하나 더요")).json()
        self.assertEqual(body["status"], "completed")
        self.assertEqual(body["tool_calls"], [call("add_cart_item", "americano", "iced", 1)])
        # A product neither named nor in the cart still has to be asked about.
        self.interpreter.result = interpretation(call("add_cart_item", "sandwich", None, 1))
        self.assertEqual(self.status(self.say("그것도요")).json()["reply_text"], "어떤 메뉴를 주문할까요?")

    def test_model_quantity_that_ignores_the_spoken_one_more_is_confirmed_not_run(self):
        # Two iced americanos by touch; the model answers "하나 더요" with the cart total.
        self.add_by_touch("americano", "iced", 2)
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 3))
        body = self.status(self.say("하나 더요")).json()
        self.assertEqual((body["status"], body["reply_text"]), ("needs_confirmation", "아이스 아메리카노 1잔 담을까요?"))
        self.assertEqual(body["tool_calls"], [call("add_cart_item", "americano", "iced", 1)])
        # "네" runs the read-back quantity, not the model's.
        body = self.status(self.say("네")).json()
        self.assertEqual((body["status"], body["tool_calls"]), ("completed", [call("add_cart_item", "americano", "iced", 1)]))

    def test_update_that_disagrees_with_the_spoken_increment_is_confirmed_with_current_plus_it(self):
        self.add_by_touch("americano", "iced", 2)
        self.interpreter.result = interpretation(call("update_cart_item", "americano", "iced", 5))
        body = self.status(self.say("두 잔 더요")).json()
        self.assertEqual((body["status"], body["reply_text"]), ("needs_confirmation", "아이스 아메리카노 4잔으로 바꿀까요?"))
        self.assertEqual(body["tool_calls"], [call("update_cart_item", "americano", "iced", 4)])

    def test_each_spoken_count_checks_the_product_named_before_it(self):
        self.add_by_touch("americano", "iced", 2)
        # The model gives the sandwich 1 where the customer said two.
        self.interpreter.result = interpretation(
            call("add_cart_item", "americano", "iced", 1), call("add_cart_item", "sandwich", None, 1))
        body = self.status(self.say("아메리카노 하나 더, 샌드위치 두 개 더")).json()
        self.assertEqual((body["status"], body["reply_text"]),
                         ("needs_confirmation", "아이스 아메리카노 1잔 담기, 에그 샌드위치 2개 담기, 이대로 할까요?"))
        self.assertEqual(body["tool_calls"],
                         [call("add_cart_item", "americano", "iced", 1), call("add_cart_item", "sandwich", None, 2)])

    def test_spoken_count_past_the_cart_limit_is_refused_with_the_limit(self):
        self.add_by_touch("americano", "iced", 19)
        for text, tool_call in [
            ("100잔 더요", call("add_cart_item", "americano", "iced", 1)),
            ("두 잔 더요", call("update_cart_item", "americano", "iced", 20)),  # 19 + 2
        ]:
            with self.subTest(text=text):
                self.interpreter.result = interpretation(tool_call)
                body = self.status(self.say(text)).json()
                self.assertEqual((body["status"], body["reply_text"]), ("needs_clarification", "한 상품은 20개까지 담을 수 있어요."))
                self.assertEqual(body["tool_calls"], [])
        # Nothing was proposed, so "네" does not run anything.
        self.assertEqual(self.status(self.say("네")).json()["status"], "needs_clarification")

    def test_taking_one_off_three_cups_updates_to_two_even_if_the_model_removes_the_line(self):
        # Over one piece the words remove the line, as the model said.
        self.add_by_touch("sandwich", None, 1)
        self.interpreter.result = interpretation(call("remove_cart_item", "sandwich", None))
        self.assertEqual(self.status(self.say("샌드위치 하나 빼 주세요")).json()["status"], "completed")
        # Over three cups they leave two; the model's removal is read back as that change.
        self.add_by_touch("americano", "iced", 3)
        self.interpreter.result = interpretation(call("remove_cart_item", "americano", "iced"))
        body = self.status(self.say("아메리카노 하나 빼 주세요")).json()
        self.assertEqual((body["status"], body["reply_text"]), ("needs_confirmation", "아이스 아메리카노 2잔으로 바꿀까요?"))
        self.assertEqual(body["tool_calls"], [call("update_cart_item", "americano", "iced", 2)])

    def test_count_said_in_the_utterance_the_kiosk_asked_about_still_holds(self):
        self.interpreter.result = interpretation(reply_text="아메리카노, 따뜻한 것과 아이스 중 무엇으로 할까요?")
        self.say("아메리카노 두 잔이요")
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 2))
        body = self.status(self.say("아이스로요")).json()
        self.assertEqual((body["status"], body["tool_calls"]), ("completed", [call("add_cart_item", "americano", "iced", 2)]))
        # A different number than the two cups asked about is read back first.
        self.interpreter.result = interpretation(reply_text="아메리카노, 따뜻한 것과 아이스 중 무엇으로 할까요?")
        self.say("아메리카노 두 잔이요")
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 5))
        body = self.status(self.say("아이스로요")).json()
        self.assertEqual((body["status"], body["reply_text"]), ("needs_confirmation", "아이스 아메리카노 2잔 담을까요?"))

    def test_answer_with_a_temperature_other_than_the_model_picked_is_confirmed(self):
        self.interpreter.result = interpretation(reply_text="아메리카노, 따뜻한 것과 아이스 중 무엇으로 할까요?")
        self.say("아메리카노 하나요")
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "hot", 1))
        body = self.status(self.say("아이스로요")).json()
        self.assertEqual((body["status"], body["reply_text"]), ("needs_confirmation", "아이스 아메리카노 1잔 담을까요?"))
        self.assertEqual(body["tool_calls"], [call("add_cart_item", "americano", "iced", 1)])

    def test_tool_inputs_matching_the_spoken_increment_run_as_they_are(self):
        self.add_by_touch("americano", "iced", 2)
        for text, tool_call in [
            ("두 잔 더요", call("add_cart_item", "americano", "iced", 2)),
            ("한 잔 더 주세요", call("update_cart_item", "americano", "iced", 5)),  # 2 + 2 + 1
        ]:
            with self.subTest(text=text):
                self.interpreter.result = interpretation(tool_call)
                body = self.status(self.say(text)).json()
                self.assertEqual((body["status"], body["tool_calls"]), ("completed", [tool_call]))
                self.add_by_touch("americano", "iced", 2)  # as if the add had run (tools are off here)

    def test_unnamed_instruction_with_several_cart_lines_asks_which(self):
        self.add_by_touch("americano", "iced", 2)
        self.add_by_touch("sandwich", None, 1)
        self.interpreter.result = interpretation(call("add_cart_item", "sandwich", None, 1))
        body = self.status(self.say("하나 더요")).json()
        self.assertEqual((body["status"], body["reply_text"]),
                         ("needs_clarification", "아이스 아메리카노, 에그 샌드위치 중 어느 것을 말씀하시나요?"))
        self.assertEqual(body["tool_calls"], [])
        # Naming it still works with several lines in the cart.
        self.interpreter.result = interpretation(call("add_cart_item", "sandwich", None, 1))
        self.assertEqual(self.status(self.say("샌드위치 하나 더요")).json()["status"], "completed")

    def test_products_said_earlier_do_not_license_an_ambiguous_instruction_now(self):
        # Both products were ordered by voice (and sit in the cart); "하나 더요" names neither.
        self.add_by_touch("americano", "iced", 2)
        self.add_by_touch("sandwich", None, 1)
        self.interpreter.result = interpretation(ADD_AMERICANO)
        self.say("아이스 아메리카노 두 잔")
        self.interpreter.result = interpretation(call("add_cart_item", "sandwich", None, 1))
        self.say("에그 샌드위치 하나")
        self.interpreter.result = interpretation(call("add_cart_item", "sandwich", None, 1))
        body = self.status(self.say("하나 더요")).json()
        self.assertEqual((body["status"], body["reply_text"]),
                         ("needs_clarification", "아이스 아메리카노, 에그 샌드위치 중 어느 것을 말씀하시나요?"))

    def test_product_named_now_wins_over_one_said_earlier(self):
        self.add_by_touch("americano", "iced", 2)
        self.add_by_touch("sandwich", None, 1)
        self.interpreter.result = interpretation(ADD_AMERICANO)
        self.say("아이스 아메리카노 두 잔")
        # The customer names the sandwich now; the model returns the americano from before.
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 1))
        body = self.status(self.say("샌드위치 하나 더요")).json()
        self.assertEqual((body["status"], body["reply_text"]), ("needs_clarification", "어떤 메뉴를 주문할까요?"))
        self.assertEqual(body["tool_calls"], [])

    def test_unnamed_instruction_with_two_temperatures_in_the_cart_asks_which(self):
        self.add_by_touch("americano", "iced", 1)
        self.add_by_touch("americano", "hot", 1)
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 1))
        body = self.status(self.say("하나 더요")).json()
        self.assertEqual((body["status"], body["reply_text"]),
                         ("needs_clarification", "아이스 아메리카노, 따뜻한 아메리카노 중 어느 것을 말씀하시나요?"))
        # One line in the cart but the model picks the other temperature: not what "그거" means.
        self.session_id = self.client.post("/api/v1/sessions").json()["session_id"]
        self.add_by_touch("americano", "iced", 1)
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "hot", 1))
        body = self.status(self.say("하나 더요")).json()
        self.assertEqual((body["status"], body["reply_text"]),
                         ("needs_clarification", "아이스 아메리카노 중 어느 것을 말씀하시나요?"))

    def test_identical_repeated_tool_inputs_are_kept_once(self):
        one = call("add_cart_item", "americano", "iced", 1)
        self.interpreter.result = interpretation(one, one, call("add_cart_item", "sandwich", None, 1))
        body = self.status(self.say("아이스 아메리카노 하나랑 샌드위치 하나")).json()
        self.assertEqual(body["status"], "completed")
        self.assertEqual(body["tool_calls"], [one, call("add_cart_item", "sandwich", None, 1)])

    def test_change_or_removal_of_something_not_in_the_cart_asks(self):
        self.interpreter.result = interpretation(call("update_cart_item", "americano", "iced", 3))
        body = self.status(self.say("아메리카노 세 잔으로 바꿔 주세요")).json()
        self.assertEqual((body["status"], body["reply_text"]), ("needs_clarification", "아메리카노, 지금 장바구니에 없어요."))
        self.assertEqual(body["tool_calls"], [])

    def test_temperature_of_a_change_comes_from_the_cart(self):
        self.add_by_touch("americano", "hot", 2)
        self.interpreter.result = interpretation(call("remove_cart_item", "americano", None))
        body = self.status(self.say("아메리카노 빼 주세요")).json()
        self.assertEqual(body["status"], "completed")
        self.assertEqual(body["tool_calls"], [call("remove_cart_item", "americano", "hot")])
        # Both temperatures in the cart: the kiosk has to ask which one.
        self.add_by_touch("americano", "iced", 1)
        body = self.status(self.say("아메리카노 빼 주세요")).json()
        self.assertEqual((body["status"], body["reply_text"]), ("needs_clarification", "아메리카노, 따뜻한 것과 아이스 중 무엇으로 할까요?"))

    def test_bare_yes_after_a_completed_order_asks_without_calling_openai(self):
        self.interpreter.result = interpretation(ADD_AMERICANO)
        self.say("아이스 아메리카노 두 잔")
        body = self.status(self.say("네")).json()
        self.assertEqual(body["status"], "needs_clarification")
        self.assertEqual(body["tool_calls"], [])
        self.assertEqual(self.interpreter.calls, 1, "다시 담지 않도록 OpenAI를 부르지 않음")

    def test_answer_to_a_general_menu_question_still_has_to_name_a_product(self):
        self.say("네")  # stored as "어떤 메뉴를 주문할까요?"
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "hot", 1))
        body = self.status(self.say("따뜻한 걸로요")).json()
        self.assertEqual(body["status"], "needs_clarification")
        self.assertEqual(body["tool_calls"], [])

    def test_other_product_than_the_one_named_is_not_sent(self):
        self.interpreter.result = interpretation(ADD_AMERICANO)
        self.say("아이스 아메리카노 두 잔")
        self.interpreter.result = interpretation(call("add_cart_item", "sandwich", None, 1))
        body = self.status(self.say("따뜻한 걸로요")).json()
        self.assertEqual(body["status"], "needs_clarification")
        self.assertEqual(body["tool_calls"], [])

    def test_ai_unavailable_and_crash_become_failed(self):
        for result in (None, RuntimeError("boom")):
            self.interpreter.result = result
            request_id = self.post().json()["request_id"]
            body = self.status(request_id).json()
            self.assertEqual(body["status"], "failed")
            self.assertEqual(body["error"]["code"], "ai_unavailable")
            self.assertNotIn("boom", json.dumps(body, ensure_ascii=False))
            self.assertEqual(body["actions"], [])

    def test_same_key_replays_without_reprocessing(self):
        key = str(uuid4())
        first = self.post(key=key)
        second = self.post(key=key)
        self.assertEqual(second.status_code, 202)
        self.assertEqual(second.json(), first.json())
        self.assertEqual(self.interpreter.calls, 1)

    def test_same_key_with_different_body_is_rejected(self):
        key = str(uuid4())
        self.post(key=key)
        response = self.post(body={**BODY, "text": "라떼 하나"}, key=key)
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json()["code"], "idempotency_key_reused")

    def test_completed_session_replays_old_voice_request_but_rejects_new_one(self):
        key = str(uuid4())
        first = self.post(key=key)
        self.assertEqual(first.status_code, 202)
        self.complete_order()

        replay = self.post(key=key)
        self.assertEqual(replay.status_code, 202)
        self.assertEqual(replay.json(), first.json())
        self.assertEqual(self.interpreter.calls, 1)
        self.assertEqual(self.status(first.json()["request_id"]).status_code, 200)
        changed = self.post(body={**BODY, "text": "라떼 하나"}, key=key)
        self.assertEqual((changed.status_code, changed.json()["code"]),
                         (409, "idempotency_key_reused"))
        new = self.post()
        self.assertEqual(new.status_code, 410)
        self.assertEqual(new.json(), {
            "code": "session_expired", "detail": "새 이용 세션을 시작해 주세요.",
        })
        self.assertEqual(VoiceErrorResponse.model_validate(new.json()).code,
                         "session_expired")
        response_schema = self.client.get("/openapi.json").json()["components"]["schemas"]
        self.assertIn("session_expired",
                      response_schema["VoiceErrorResponse"]["properties"]["code"]["enum"])

    def test_completed_session_returns_410_before_in_progress_for_new_key(self):
        service = self.client.app.state.voice_service
        old_key = uuid4()
        old, _ = service.accept(self.session_id, old_key,
                                VoiceRequestCreate.model_validate(BODY))
        self.complete_order()
        self.assertEqual(self.post().status_code, 410)
        replay = self.post(key=str(old_key))
        self.assertEqual(replay.status_code, 202)
        self.assertEqual(replay.json(), old.model_dump(mode="json"))
        self.assertEqual(self.status(old.request_id).json()["status"], "accepted")

    def test_second_request_while_processing_is_rejected(self):
        # Simulate an unfinished request by accepting without running the background task.
        service = self.client.app.state.voice_service
        service.accept(self.session_id, uuid4(), VoiceRequestCreate.model_validate(BODY))
        response = self.post()
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json()["code"], "request_in_progress")

    def test_unknown_session_and_request(self):
        response = self.post(session_id="missing")
        self.assertEqual(response.status_code, 404)
        self.assertEqual(response.json()["code"], "session_not_found")
        self.assertEqual(self.status("vr_x", session_id="missing").json()["code"],
                         "session_not_found")
        response = self.status("vr_missing")
        self.assertEqual(response.status_code, 404)
        self.assertEqual(response.json()["code"], "voice_request_not_found")

    def test_request_from_other_session_is_hidden(self):
        request_id = self.post().json()["request_id"]
        other = self.client.post("/api/v1/sessions").json()["session_id"]
        self.assertEqual(self.status(request_id, session_id=other).status_code, 404)

    def test_invalid_requests_use_contract_error_shape(self):
        cases = [
            {**BODY, "text": "   "},
            {**BODY, "text": "가" * 501},
            {**BODY, "alternatives": [{"text": "a", "confidence": 1.5}]},
            {**BODY, "alternatives": [{"text": "a", "confidence": None}] * 6},
            {**BODY, "screen_id": None},
            {k: v for k, v in BODY.items() if k != "screen_id"},
        ]
        for body in cases:
            response = self.post(body=body)
            self.assertEqual(response.status_code, 422, body)
            self.assertEqual(response.json()["code"], "invalid_request")
        response = self.post(key="not-a-uuid")
        self.assertEqual(response.status_code, 422)
        self.assertEqual(response.json()["code"], "invalid_request")
        self.assertEqual(self.interpreter.calls, 0)

    def test_null_confidence_is_allowed(self):
        body = {**BODY, "alternatives": [{"text": "라떼", "confidence": None}]}
        self.assertEqual(self.post(body=body).status_code, 202)


class ToolExecutionApiTests(VoiceApiCase):
    """VOICE_EXECUTE_TOOLS=true: completed results change the cart through the ordering API."""

    SETTINGS = {"voice_execute_tools": True}

    def test_completed_result_changes_the_cart_and_reports_cart_updated(self):
        body = self.status(self.post().json()["request_id"]).json()
        self.assertEqual(body["status"], "completed")
        self.assertEqual(body["tool_calls"], [ADD_AMERICANO])
        self.assertEqual(body["actions"], ["cart_updated"])
        cart = self.cart()
        self.assertEqual([(i["product_id"], i["temperature"], i["quantity"]) for i in cart["items"]],
                         [("americano", "iced", 2)])
        self.assertEqual(cart["version"], 1)

    def test_the_request_keeps_the_cart_it_was_accepted_on_not_the_one_it_made(self):
        self.add_by_touch("americano", "iced", 1)
        request_id = self.post().json()["request_id"]
        self.assertEqual(self.cart()["total_quantity"], 3, "the request added two")
        repository = self.client.app.state.voice_service._repository
        self.assertEqual([cart for _, cart in repository.request_acceptances(self.session_id).values()], [1])
        self.assertEqual(list(repository.request_acceptances(self.session_id)), [request_id])

    def test_proposal_waits_and_the_customers_yes_runs_it_once(self):
        self.interpreter.result = interpretation(ADD_AMERICANO, reply_text=CONFIRM)
        proposed = self.status(self.say("아이스 아메리카노 두 개")).json()
        self.assertEqual(proposed["status"], "needs_confirmation")
        self.assertEqual(proposed["actions"], [])
        self.assertEqual(self.cart()["items"], [])
        self.interpreter.result = interpretation(ADD_AMERICANO)
        key = str(uuid4())
        accepted = self.post(body={**BODY, "text": "네", "alternatives": []}, key=key).json()
        self.assertEqual(self.status(accepted["request_id"]).json()["actions"], ["cart_updated"])
        self.assertEqual(self.cart()["total_quantity"], 2)
        # A replayed key returns the stored result and does not run the tools again.
        replay = self.post(body={**BODY, "text": "네", "alternatives": []}, key=key).json()
        self.assertEqual(replay["request_id"], accepted["request_id"])
        self.assertEqual(self.cart()["total_quantity"], 2)

    def test_off_menu_answer_asks_again_and_closes_the_open_proposal(self):
        self.interpreter.result = interpretation(ADD_AMERICANO, reply_text=CONFIRM)
        self.say("아이스 아메리카노 두 개")
        self.interpreter.result = interpretation(call("add_cart_item", "mocha", "iced", 1))
        asked = self.status(self.say("모카로 할게요")).json()
        self.assertEqual((asked["status"], asked["reply_text"], asked["actions"]),
                         ("needs_clarification", OFF_MENU_REPLY, []))
        # The proposal is gone, so a later "네" repeats the question instead of adding 2 cups.
        self.interpreter.result = interpretation(ADD_AMERICANO)
        body = self.status(self.say("네")).json()
        self.assertEqual((body["status"], body["reply_text"]), ("needs_clarification", OFF_MENU_REPLY))
        self.assertEqual(self.cart()["items"], [])
        # The question stays in the context; the rejected tool inputs do not.
        self.interpreter.result = interpretation(ADD_AMERICANO)
        self.say("아이스 아메리카노 두 잔이요")
        mocha = [t for t in self.interpreter.histories[-1] if t.request.text == "모카로 할게요"]
        self.assertEqual([(t.result.status, t.result.tool_calls) for t in mocha], [("needs_clarification", [])])

    def test_sold_out_answer_does_not_let_a_later_yes_add_anything(self):
        self.interpreter.result = interpretation(call("add_cart_item", "latte", "hot", 2))
        asked = self.status(self.say("카페 라떼 두 잔 주세요")).json()
        self.assertEqual((asked["status"], asked["reply_text"]), ("needs_clarification", SOLD_OUT_REPLY))
        for text in ("네", "두 잔이요", "따뜻한 걸로요"):
            with self.subTest(text=text):
                body = self.status(self.say(text)).json()
                self.assertNotEqual(body["status"], "completed")
                self.assertEqual(self.cart()["items"], [])

    def test_off_menu_answer_in_between_drops_an_open_temperature_question(self):
        # "다시 말씀해 주세요" replaces the question, so the earlier order does not come back
        # with a later "아이스로요": the customer says the order again.
        self.interpreter.result = interpretation(call("add_cart_item", "americano", None, 2))
        self.assertEqual(self.status(self.say("아메리카노 두 잔 주세요")).json()["status"], "needs_clarification")
        self.interpreter.result = interpretation(call("add_cart_item", "mocha", "iced", 1))
        self.assertEqual(self.status(self.say("모카로 할게요")).json()["reply_text"], OFF_MENU_REPLY)
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 2))
        body = self.status(self.say("아이스로요")).json()
        self.assertEqual(body["status"], "needs_clarification")
        self.assertEqual(self.cart()["items"], [])

    def test_crash_still_reports_the_outage_reply(self):
        self.interpreter.result = RuntimeError("boom")
        body = self.status(self.say("아이스 아메리카노")).json()
        self.assertEqual((body["status"], body["error"]["code"]), ("failed", "ai_unavailable"))
        self.assertNotEqual(body["reply_text"], OFF_MENU_REPLY)

    def test_accepted_offer_that_cannot_run_leaves_no_question_in_the_context(self):
        self.add_by_touch("americano", "iced", 2)
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 19))
        offered = self.status(self.say("아이스 아메리카노 주세요")).json()
        self.assertEqual(offered["status"], "needs_confirmation")
        failed = self.status(self.say("네")).json()
        self.assertEqual((failed["status"], failed["error"]["code"]), ("failed", "quantity_limit_exceeded"))
        self.assertEqual(self.cart()["total_quantity"], 2)
        # The closed offer is gone: the model no longer sees its question on the next turn.
        self.interpreter.result = interpretation(call("add_cart_item", "sandwich", None, 1))
        self.say("에그 샌드위치 하나 주세요")
        self.assertEqual([t.result.status for t in self.interpreter.histories[-1]], [])

    def test_offer_is_closed_when_the_request_after_it_fails_before_reading_it(self):
        # Review of #92: the customer turns the offer down while the menu cannot be read (or is empty);
        # the request fails, and a later "네" must not add what was turned down.
        for menu in ({"side_effect": RuntimeError("store down")}, {"return_value": []}):
            with self.subTest(menu=sorted(menu)):
                session_id = self.client.post("/api/v1/sessions").json()["session_id"]
                self.interpreter.result = interpretation(ADD_AMERICANO, reply_text=CONFIRM)
                offered = self.status(self.say("아이스 아메리카노 두 개", session_id), session_id).json()
                self.assertEqual(offered["status"], "needs_confirmation")
                with patch("app.main.menu_from_products", **menu):
                    failed = self.status(self.say("아니요 그거 말고요", session_id), session_id).json()
                self.assertEqual((failed["status"], failed["error"]["code"]), ("failed", "ai_unavailable"))
                self.interpreter.result = interpretation(ADD_AMERICANO)
                body = self.status(self.say("네", session_id), session_id).json()
                self.assertNotEqual(body["status"], "completed")
                cart = self.client.get(f"/api/v1/sessions/{session_id}/cart").json()
                self.assertEqual(cart["items"], [])
                # The closed offer's question is gone from the context too.
                self.say("에그 샌드위치 하나 주세요", session_id)
                self.assertNotIn("needs_confirmation", [t.result.status for t in self.interpreter.histories[-1]])

    def crash_once_in_append_turn(self):
        repository = self.client.app.state.voice_service._repository
        reached, append = [], repository.append_turn

        def boom(*args, **kwargs):
            reached.append(True)
            repository.append_turn = append
            raise RuntimeError("boom")

        repository.append_turn = boom
        return reached

    def test_a_crash_after_the_cart_changed_still_reports_what_happened(self):
        # Review of #92: the tools ran, then the bookkeeping failed. Told "failed", the customer would order again.
        reached = self.crash_once_in_append_turn()
        body = self.status(self.say("아이스 아메리카노 두 잔 주세요")).json()
        self.assertEqual(reached, [True], "the crash was reached, after the execution")
        self.assertEqual((body["status"], body["actions"], body["error"]), ("completed", ["cart_updated"], None))
        self.assertEqual(self.cart()["total_quantity"], 2)
        self.assertEqual(self.post().status_code, 202, "the session is not left answering 409")

    def test_a_crash_before_anything_ran_fails_the_request_and_leaves_the_cart(self):
        self.interpreter.result = interpretation(ADD_AMERICANO, reply_text=CONFIRM)   # an offer: nothing runs
        reached = self.crash_once_in_append_turn()
        body = self.status(self.say("아이스 아메리카노 두 개")).json()
        self.assertEqual(reached, [True])
        self.assertEqual((body["status"], body["error"]["code"], body["actions"]), ("failed", "ai_unavailable", []))
        self.assertEqual(self.cart()["items"], [])
        # The offer made in the crashed request is not left open.
        self.interpreter.result = interpretation(ADD_AMERICANO)
        self.assertNotEqual(self.status(self.say("네")).json()["status"], "completed")
        self.assertEqual(self.cart()["items"], [])

    def test_yes_runs_the_confirmed_proposal_even_if_the_model_now_says_otherwise(self):
        self.interpreter.result = interpretation(ADD_AMERICANO, reply_text=CONFIRM)
        self.say("아이스 아메리카노 두 개")
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 20))
        body = self.status(self.say("네")).json()
        self.assertEqual(body["status"], "completed")
        self.assertEqual(body["actions"], ["cart_updated"])
        self.assertEqual(self.cart()["total_quantity"], 2, "확인한 2잔만 담김")

    def test_worded_acceptance_with_other_tool_inputs_asks_again_instead_of_running(self):
        for text in ("네 그걸로 주세요", "네 맞아요", "네 그렇게 해주세요"):
            with self.subTest(text=text):
                self.session_id = self.client.post("/api/v1/sessions").json()["session_id"]
                self.interpreter.result = interpretation(ADD_AMERICANO, reply_text=CONFIRM)
                self.say("아이스 아메리카노 두 개")
                self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 20))
                body = self.status(self.say(text)).json()
                self.assertEqual(body["status"], "needs_confirmation")
                self.assertEqual(body["reply_text"], "아이스 아메리카노 20잔 담을까요?")
                self.assertEqual(body["actions"], [])
                self.assertEqual(self.cart()["items"], [], "확인 없이 담지 않음")
        # The customer now confirms the new proposal explicitly; only then does it run.
        self.assertEqual(self.status(self.say("네")).json()["actions"], ["cart_updated"])
        self.assertEqual(self.cart()["total_quantity"], 20)

    def test_lapsed_proposal_is_not_run_through_the_model_either(self):
        # After the lapse the model answers once with another quantity, once with the old one.
        for lapse, answer in (("ignored", call("add_cart_item", "americano", "iced", 20)),
                              ("failed", ADD_AMERICANO)):
            with self.subTest(lapse=lapse):
                self.session_id = self.client.post("/api/v1/sessions").json()["session_id"]
                self.interpreter.result = interpretation(ADD_AMERICANO, reply_text=CONFIRM)
                self.say("아이스 아메리카노 두 개")
                self.interpreter.result = (VoiceInterpretation(status="ignored", tool_calls=[], reply_text=None)
                                           if lapse == "ignored" else None)
                self.say("잠깐만 전화 좀")
                self.interpreter.result = interpretation(answer)
                body = self.status(self.say("네 그걸로 주세요")).json()
                self.assertEqual(self.interpreter.histories[-1], [], "만료된 제안은 모델에게도 보이지 않음")
                self.assertNotEqual(body["status"], "completed")
                self.assertEqual(body["actions"], [])
                self.assertEqual(self.cart()["items"], [])

    def test_lapsed_proposal_after_an_earlier_order_asks_again_not_added(self):
        # An earlier completed order of the same product lets the model's reading pass the
        # name check; the lapsed proposal must still not turn "그걸로 주세요" into an order.
        for lapse in ("ignored", "failed"):
            for quantity in (2, 19):
                with self.subTest(lapse=lapse, quantity=quantity):
                    self.session_id = self.client.post("/api/v1/sessions").json()["session_id"]
                    self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 1))
                    self.say("아이스 아메리카노 한 잔")
                    self.assertEqual(self.cart()["total_quantity"], 1)
                    self.interpreter.result = interpretation(ADD_AMERICANO, reply_text=CONFIRM)
                    self.say("아이스 아메리카노 두 잔 더 주세요")
                    self.interpreter.result = (VoiceInterpretation(status="ignored", tool_calls=[], reply_text=None)
                                               if lapse == "ignored" else None)
                    self.say("잠깐만 전화 좀 받을게")
                    self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", quantity))
                    body = self.status(self.say("네 그걸로 주세요")).json()
                    # No offer is open and the words name nothing: the kiosk asks, never runs.
                    self.assertEqual((body["status"], body["reply_text"], body["actions"]),
                                     ("needs_clarification", "어떤 메뉴를 주문할까요?", []))
                    self.assertEqual(self.cart()["total_quantity"], 1, "그대로")
                    self.assertEqual(self.status(self.say("네")).json()["actions"], [])
                    self.assertEqual(self.cart()["total_quantity"], 1)

    def test_declined_proposal_is_not_run_from_a_later_worded_acceptance(self):
        self.interpreter.result = interpretation(ADD_AMERICANO, reply_text=CONFIRM)
        self.say("아이스 아메리카노 두 잔")
        self.interpreter.result = interpretation(reply_text="어떤 메뉴를 주문할까요?")
        self.say("아니요")  # declined: the kiosk asks again, the offer is closed
        self.interpreter.result = interpretation(ADD_AMERICANO)  # the model leans on the old offer
        body = self.status(self.say("네 그걸로 주세요")).json()
        self.assertEqual([t.result.status for t in self.interpreter.histories[-1]], ["needs_clarification"],
                         "닫힌 제안은 모델에게 보이지 않음")
        # Nothing in the open context names the product any more, so the kiosk asks for
        # the menu rather than confirming or running the closed offer.
        self.assertEqual((body["status"], body["reply_text"]), ("needs_clarification", "어떤 메뉴를 주문할까요?"))
        self.assertEqual(body["actions"], [])
        self.assertEqual(self.cart()["items"], [])
        self.assertEqual(self.status(self.say("네")).json()["status"], "needs_clarification")
        self.assertEqual(self.cart()["items"], [])

    def test_first_order_after_a_declined_proposal_is_confirmed_once_then_orders_run_directly(self):
        self.interpreter.result = interpretation(ADD_AMERICANO, reply_text=CONFIRM)
        self.say("아이스 아메리카노 두 잔")
        self.interpreter.result = interpretation(reply_text="어떤 메뉴를 주문할까요?")
        self.say("아니요")
        self.interpreter.result = interpretation(call("add_cart_item", "sandwich", None, 1))
        body = self.status(self.say("샌드위치 하나 주세요")).json()
        self.assertEqual((body["status"], body["reply_text"]), ("needs_confirmation", "에그 샌드위치 1개 담을까요?"))
        self.assertEqual(self.status(self.say("네")).json()["actions"], ["cart_updated"])
        # The mark is gone once an order went through: the next reading runs directly.
        self.interpreter.result = interpretation(call("add_cart_item", "sandwich", None, 2))
        self.assertEqual(self.status(self.say("샌드위치 두 개 더")).json()["actions"], ["cart_updated"])
        self.assertEqual(self.cart()["total_quantity"], 3)

    def test_long_proposal_asks_to_split_instead_of_hiding_items(self):
        self.interpreter.result = interpretation(
            call("add_cart_item", "americano", "iced", 2), call("add_cart_item", "americano", "hot", 1),
            call("add_cart_item", "sandwich", None, 20), call("add_cart_item", "sandwich", None, 1),
            reply_text="네 가지 담을까요?",
        )
        body = self.status(self.say("아이스 아메리카노 두 잔, 따뜻한 거 하나, 샌드위치 하나")).json()
        self.assertEqual(body["status"], "needs_clarification")
        self.assertEqual(body["reply_text"], "주문이 길어요. 두 가지씩 나눠서 말씀해 주세요.")
        self.assertEqual(body["tool_calls"], [])
        # "네" cannot accept what was never read back; the request to split is repeated.
        again = self.status(self.say("네")).json()
        self.assertEqual((again["status"], again["reply_text"]), ("needs_clarification", "주문이 길어요. 두 가지씩 나눠서 말씀해 주세요."))
        self.assertEqual(self.cart()["items"], [])

    def test_split_request_is_not_bypassed_by_a_worded_acceptance(self):
        four = (call("add_cart_item", "americano", "iced", 2), call("add_cart_item", "americano", "hot", 1),
                call("add_cart_item", "sandwich", None, 20), call("add_cart_item", "sandwich", None, 1))
        for text in ("네 그걸로 주세요", "네 맞아요", "네 그렇게 해주세요"):
            with self.subTest(text=text):
                self.session_id = self.client.post("/api/v1/sessions").json()["session_id"]
                self.interpreter.result = interpretation(*four, reply_text="네 가지 담을까요?")
                self.say("아이스 아메리카노 두 잔, 따뜻한 거 하나, 샌드위치 하나")
                # The model now reads the acceptance against the long utterance still in context.
                self.interpreter.result = interpretation(*four)
                body = self.status(self.say(text)).json()
                # Nothing named now and the cart is empty: the kiosk asks again, never runs.
                self.assertEqual(body["status"], "needs_clarification")
                self.assertEqual(body["tool_calls"], [])
                self.assertEqual(body["actions"], [])
                self.assertEqual(self.cart()["items"], [], "읽어 주지 않은 항목은 담기지 않음")

    def test_one_more_after_a_touch_order_adds_one_to_the_cart(self):
        self.add_by_touch("americano", "iced", 2)
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 1))
        body = self.status(self.say("하나 더요")).json()
        self.assertEqual((body["status"], body["actions"]), ("completed", ["cart_updated"]))
        self.assertEqual([(i["product_id"], i["temperature"], i["quantity"]) for i in self.cart()["items"]],
                         [("americano", "iced", 3)])

    def test_one_more_with_a_wrong_model_quantity_does_not_change_the_cart_until_confirmed(self):
        # The reviewer's reproduction: 2 in the cart, model says add 3, "하나 더요" became 5.
        self.add_by_touch("americano", "iced", 2)
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 3))
        body = self.status(self.say("하나 더요")).json()
        self.assertEqual((body["status"], body["actions"]), ("needs_confirmation", []))
        self.assertEqual(self.cart()["total_quantity"], 2)
        body = self.status(self.say("네")).json()
        self.assertEqual((body["status"], body["actions"]), ("completed", ["cart_updated"]))
        self.assertEqual([(i["product_id"], i["temperature"], i["quantity"]) for i in self.cart()["items"]],
                         [("americano", "iced", 3)])

    def test_explicit_order_with_a_wrong_model_quantity_is_confirmed_not_run(self):
        # The reviewer's reproduction: "한 잔" said, three cups returned.
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 3))
        body = self.status(self.say("아이스 아메리카노 한 잔 주세요")).json()
        self.assertEqual((body["status"], body["reply_text"], body["actions"]),
                         ("needs_confirmation", "아이스 아메리카노 1잔 담을까요?", []))
        self.assertEqual(self.cart()["items"], [])
        body = self.status(self.say("네")).json()
        self.assertEqual((body["status"], body["actions"]), ("completed", ["cart_updated"]))
        self.assertEqual([(i["product_id"], i["temperature"], i["quantity"]) for i in self.cart()["items"]],
                         [("americano", "iced", 1)])

    def test_explicit_order_with_a_wrong_model_temperature_is_confirmed_not_run(self):
        # The reviewer's reproduction: "아이스" said, a hot one returned.
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "hot", 1))
        body = self.status(self.say("아이스 아메리카노 한 잔 주세요")).json()
        self.assertEqual((body["status"], body["reply_text"], body["actions"]),
                         ("needs_confirmation", "아이스 아메리카노 1잔 담을까요?", []))
        self.assertEqual(body["tool_calls"], [call("add_cart_item", "americano", "iced", 1)])
        self.assertEqual(self.cart()["items"], [])
        body = self.status(self.say("네")).json()
        self.assertEqual([(i["product_id"], i["temperature"], i["quantity"]) for i in self.cart()["items"]],
                         [("americano", "iced", 1)])

    def test_temperature_said_after_its_product_is_not_given_to_the_next_product(self):
        # The reviewer's reproduction: "아이스" belongs to the americano before it, not the sandwich after.
        self.interpreter.result = interpretation(
            call("add_cart_item", "americano", "hot", 1), call("add_cart_item", "sandwich", None, 1))
        body = self.status(self.say("아메리카노 아이스로 하고 샌드위치 하나 주세요")).json()
        self.assertEqual((body["status"], body["reply_text"], body["actions"]),
                         ("needs_confirmation", "아이스 아메리카노 1잔 담기, 에그 샌드위치 1개 담기, 이대로 할까요?", []))
        self.assertEqual(self.cart()["items"], [])
        body = self.status(self.say("네")).json()
        self.assertEqual([(i["product_id"], i["temperature"], i["quantity"]) for i in self.cart()["items"]],
                         [("americano", "iced", 1), ("sandwich", None, 1)])

    def test_temperature_said_before_the_next_drink_is_not_given_to_the_drink_before(self):
        # The reviewer's reproduction: "아이스로" describes the americano after it, not the latte before.
        menu = [*MENU[:2], MenuItem(product_id="latte", name="카페 라떼", available=True, temperatures=["iced", "hot"])]
        with patch("app.main.menu_from_products", return_value=menu):
            self.interpreter.result = interpretation(
                call("add_cart_item", "latte", "hot", 1), call("add_cart_item", "americano", "hot", 1))
            body = self.status(self.say("카페 라떼 따뜻하게 하나랑 아이스로 아메리카노 하나 주세요")).json()
            self.assertEqual((body["status"], body["reply_text"], body["actions"]),
                             ("needs_confirmation", "따뜻한 카페 라떼 1잔 담기, 아이스 아메리카노 1잔 담기, 이대로 할까요?", []))
            self.assertEqual(self.cart()["items"], [])
            self.status(self.say("네"))
        self.assertEqual([(i["product_id"], i["temperature"], i["quantity"]) for i in self.cart()["items"]],
                         [("latte", "hot", 1), ("americano", "iced", 1)])

    def test_touch_change_between_the_checks_and_execution_is_not_overwritten(self):
        # The reviewer's reproduction: "하나 더요" over 2 cups read as "3잔으로"; a touch makes
        # it 5 before the executor runs. Running 3 now would throw the touch away.
        from app.modules.ordering.schemas import AddItemRequest
        from app.modules.voice.executor import OrderingCartExecutor

        self.add_by_touch("americano", "iced", 2)
        self.interpreter.result = interpretation(call("update_cart_item", "americano", "iced", 3))
        original = OrderingCartExecutor.execute

        def touch_then_execute(executor, session_id, request_id, calls, expected=None):
            cart = executor.service.cart(session_id)
            executor.service.add_item(session_id, str(uuid4()), AddItemRequest(
                expected_version=cart.version, product_id="americano", temperature="iced", quantity=3))
            return original(executor, session_id, request_id, calls, expected)

        with patch.object(OrderingCartExecutor, "execute", autospec=True, side_effect=touch_then_execute):
            body = self.status(self.say("하나 더요")).json()
        self.assertEqual((body["status"], body["reply_text"], body["actions"]),
                         ("needs_confirmation", "아이스 아메리카노 3잔으로 바꿀까요?", []))
        self.assertEqual(self.cart()["total_quantity"], 5, "터치로 더한 3잔이 남아 있음")
        # "네" runs the read-back inputs on the cart as the customer now sees it.
        body = self.status(self.say("네")).json()
        self.assertEqual((body["status"], body["actions"]), ("completed", ["cart_updated"]))
        self.assertEqual(self.cart()["total_quantity"], 3)

    def test_touch_change_after_a_proposal_makes_yes_confirm_again(self):
        self.interpreter.result = interpretation(ADD_AMERICANO, reply_text=CONFIRM)
        self.say("아이스 아메리카노 두 개")
        self.add_by_touch("sandwich", None, 1)
        body = self.status(self.say("네")).json()
        self.assertEqual((body["status"], body["reply_text"], body["actions"]), ("needs_confirmation", CONFIRM, []))
        self.assertEqual(self.cart()["total_quantity"], 1)
        body = self.status(self.say("네")).json()
        self.assertEqual((body["status"], body["actions"]), ("completed", ["cart_updated"]))
        self.assertEqual(self.cart()["total_quantity"], 3)

    def test_addition_with_no_spoken_count_runs_only_as_one(self):
        # One cup, as the prompt says for an order with no count, runs.
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 1))
        body = self.status(self.say("아이스 아메리카노 주세요")).json()
        self.assertEqual((body["status"], body["actions"]), ("completed", ["cart_updated"]))
        self.assertEqual(self.cart()["total_quantity"], 1)
        # The reviewer's reproduction: no count said, twenty returned.
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 20))
        body = self.status(self.say("아이스 아메리카노 주세요")).json()
        self.assertEqual((body["status"], body["reply_text"], body["actions"]),
                         ("needs_confirmation", "아이스 아메리카노 20잔 담을까요?", []))
        self.assertEqual(self.cart()["total_quantity"], 1)
        # The customer corrects the count; the model repeats the offered twenty. The
        # correction is checked, not the offer.
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 20))
        body = self.status(self.say("아이스 아메리카노 한 잔만 주세요")).json()
        self.assertEqual((body["status"], body["reply_text"], body["actions"]),
                         ("needs_confirmation", "아이스 아메리카노 1잔 담을까요?", []))
        self.assertEqual(body["tool_calls"], [call("add_cart_item", "americano", "iced", 1)])
        self.assertEqual(self.cart()["total_quantity"], 1)
        body = self.status(self.say("네")).json()
        self.assertEqual((body["status"], body["actions"]), ("completed", ["cart_updated"]))
        self.assertEqual(self.cart()["total_quantity"], 2)

    def test_wrong_increment_beside_a_removal_is_confirmed_not_run(self):
        # The reviewer's reproduction: "빼" in the sentence must not switch the count check off.
        self.add_by_touch("americano", "iced", 2)
        self.add_by_touch("sandwich", None, 1)
        self.interpreter.result = interpretation(
            call("add_cart_item", "americano", "iced", 3), call("remove_cart_item", "sandwich", None))
        body = self.status(self.say("아이스 아메리카노 하나 더, 샌드위치 빼 주세요")).json()
        self.assertEqual((body["status"], body["actions"]), ("needs_confirmation", []))
        self.assertEqual(body["tool_calls"],
                         [call("add_cart_item", "americano", "iced", 1), call("remove_cart_item", "sandwich", None)])
        self.assertEqual(self.cart()["total_quantity"], 3)
        body = self.status(self.say("네")).json()
        self.assertEqual((body["status"], body["actions"]), ("completed", ["cart_updated"]))
        self.assertEqual([(i["product_id"], i["temperature"], i["quantity"]) for i in self.cart()["items"]],
                         [("americano", "iced", 3)])

    def test_turned_down_offer_repeated_by_the_model_is_not_run(self):
        # The reviewer's reproduction: twenty offered, the customer says no, the model repeats the twenty.
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 20))
        body = self.status(self.say("아이스 아메리카노 주세요")).json()
        self.assertEqual(body["status"], "needs_confirmation")
        body = self.status(self.say("아니요 그거 말고요")).json()
        self.assertEqual((body["status"], body["reply_text"], body["actions"]),
                         ("needs_clarification", "어떤 메뉴를 주문할까요?", []))
        self.assertEqual(body["tool_calls"], [])
        self.assertEqual(self.cart()["items"], [])
        # The offer is gone: a later "네" has nothing to run.
        body = self.status(self.say("네")).json()
        self.assertEqual((body["status"], body["actions"]), ("needs_clarification", []))
        self.assertEqual(self.cart()["items"], [])

    def test_negated_taking_word_does_not_accept_the_offer(self):
        # The reviewer's reproductions: "그대로" beside "안 돼요" or "하지 마세요" is a no, not a yes.
        for text in ["그대로 하면 안 돼요", "그대로 하지 마세요"]:
            with self.subTest(text=text):
                self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 20))
                self.say("아이스 아메리카노 주세요")
                body = self.status(self.say(text)).json()
                self.assertEqual((body["status"], body["reply_text"], body["actions"]),
                                 ("needs_clarification", "어떤 메뉴를 주문할까요?", []))
                self.assertEqual(self.cart()["items"], [])

    def test_anything_off_the_acceptance_list_reads_the_offer_back_instead_of_running(self):
        # Not a listed acceptance, no rejection word either: the offer is never run on it.
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 20))
        self.say("아이스 아메리카노 주세요")
        body = self.status(self.say("그대로 하면 좀 그런데요")).json()
        self.assertEqual((body["status"], body["reply_text"], body["actions"]),
                         ("needs_confirmation", "아이스 아메리카노 20잔 담을까요?", []))
        self.assertEqual(self.cart()["items"], [])

    def test_unclear_answer_to_an_offer_reads_it_back_again(self):
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 20))
        self.say("아이스 아메리카노 주세요")
        body = self.status(self.say("음 잠깐만요")).json()
        self.assertEqual((body["status"], body["reply_text"], body["actions"]),
                         ("needs_confirmation", "아이스 아메리카노 20잔 담을까요?", []))
        self.assertEqual(self.cart()["items"], [])
        body = self.status(self.say("네")).json()
        self.assertEqual((body["status"], body["actions"]), ("completed", ["cart_updated"]))
        self.assertEqual(self.cart()["total_quantity"], 20)

    def test_worded_acceptance_after_a_touch_change_confirms_again(self):
        # The reviewers' reproduction: "네 그걸로 주세요" must run on the cart the offer was
        # checked against, exactly like a bare "네".
        self.add_by_touch("americano", "iced", 2)
        self.interpreter.result = interpretation(call("update_cart_item", "americano", "iced", 3))
        self.interpreter.result = interpretation(call("update_cart_item", "americano", "iced", 3), reply_text="?")
        self.say("하나 더요")
        self.add_by_touch("americano", "iced", 3)
        total = 5
        for text in ["네 그걸로 주세요", "네네", "응 그렇게 해주세요", "네, 담아 주세요"]:
            self.interpreter.result = interpretation(call("update_cart_item", "americano", "iced", 3))
            body = self.status(self.say(text)).json()
            self.assertEqual((body["status"], body["reply_text"], body["actions"]),
                             ("needs_confirmation", "아이스 아메리카노 3잔으로 바꿀까요?", []), text)
            self.assertEqual(self.cart()["total_quantity"], total, text)
            self.add_by_touch("americano", "iced", 1)  # changed again before the next answer
            total += 1
        # With the cart as read back, the worded acceptance runs.
        self.interpreter.result = interpretation(call("update_cart_item", "americano", "iced", 3))
        body = self.status(self.say("네 그걸로 주세요")).json()
        self.assertEqual((body["status"], body["reply_text"]), ("needs_confirmation", "아이스 아메리카노 3잔으로 바꿀까요?"))
        self.interpreter.result = interpretation(call("update_cart_item", "americano", "iced", 3))
        body = self.status(self.say("네 그걸로 주세요")).json()
        self.assertEqual((body["status"], body["actions"]), ("completed", ["cart_updated"]))
        self.assertEqual(self.cart()["total_quantity"], 3)

    def test_target_count_with_an_add_from_the_model_is_confirmed_as_a_change(self):
        # The reviewer's reproduction: "세 잔으로" over two cups is three in all, not three more.
        self.add_by_touch("americano", "iced", 2)
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 3))
        body = self.status(self.say("세 잔으로 바꿔 주세요")).json()
        self.assertEqual((body["status"], body["reply_text"], body["actions"]),
                         ("needs_confirmation", "아이스 아메리카노 3잔으로 바꿀까요?", []))
        self.assertEqual(body["tool_calls"], [call("update_cart_item", "americano", "iced", 3)])
        self.assertEqual(self.cart()["total_quantity"], 2)
        body = self.status(self.say("네")).json()
        self.assertEqual((body["status"], body["actions"]), ("completed", ["cart_updated"]))
        self.assertEqual(self.cart()["total_quantity"], 3)

    def test_sole_cart_line_does_not_stand_in_for_an_unrelated_request(self):
        # The reviewer's reproduction: one line in the cart must not license a request for
        # another product or for nothing in the cart.
        self.add_by_touch("americano", "iced", 2)
        for text in ["라떼 하나 주세요", "화면 좀 내려줘"]:
            with self.subTest(text=text):
                self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 1))
                body = self.status(self.say(text)).json()
                self.assertEqual((body["status"], body["actions"], body["tool_calls"]), ("needs_clarification", [], []))
                self.assertEqual(self.cart()["total_quantity"], 2)

    def test_removal_runs_only_on_words_that_ask_for_one(self):
        # The reviewer's reproduction: "빼지 말아 주세요" with the model removing anyway.
        self.add_by_touch("americano", "iced", 2)
        self.interpreter.result = interpretation(call("remove_cart_item", "americano", "iced"))
        body = self.status(self.say("아이스 아메리카노 빼지 말아 주세요")).json()
        self.assertEqual((body["status"], body["reply_text"], body["actions"], body["tool_calls"]),
                         ("needs_clarification", "어떤 메뉴를 주문할까요?", [], []))
        self.assertEqual(self.cart()["total_quantity"], 2)
        # Nothing about removing at all: the removal is read back, not run.
        self.interpreter.result = interpretation(call("remove_cart_item", "americano", "iced"))
        body = self.status(self.say("아메리카노요")).json()
        self.assertEqual((body["status"], body["reply_text"], body["actions"]),
                         ("needs_confirmation", "아이스 아메리카노 뺄까요?", []))
        self.assertEqual(self.cart()["total_quantity"], 2)
        body = self.status(self.say("네")).json()
        self.assertEqual((body["status"], body["actions"]), ("completed", ["cart_updated"]))
        self.assertEqual(self.cart()["items"], [])
        # Words that ask for a removal still run it.
        self.add_by_touch("americano", "iced", 1)
        self.interpreter.result = interpretation(call("remove_cart_item", "americano", "iced"))
        body = self.status(self.say("아이스 아메리카노 취소해 주세요")).json()
        self.assertEqual((body["status"], body["actions"]), ("completed", ["cart_updated"]))
        self.assertEqual(self.cart()["items"], [])

    def test_negated_removal_with_a_count_is_not_run_as_a_reduction(self):
        # The reviewer's reproduction: "한 잔 빼지 마세요" with the model lowering the line to one.
        self.add_by_touch("americano", "iced", 2)
        self.interpreter.result = interpretation(call("update_cart_item", "americano", "iced", 1))
        body = self.status(self.say("아이스 아메리카노 한 잔 빼지 마세요")).json()
        self.assertEqual((body["status"], body["reply_text"], body["actions"], body["tool_calls"]),
                         ("needs_clarification", "어떤 메뉴를 주문할까요?", [], []))
        self.assertEqual(self.cart()["total_quantity"], 2)

    def test_removal_words_bind_to_their_own_product(self):
        # The reviewer's reproduction: keep the americano, remove the sandwich; the model removes both.
        self.add_by_touch("americano", "iced", 2)
        self.add_by_touch("sandwich", None, 1)
        self.interpreter.result = interpretation(
            call("remove_cart_item", "americano", "iced"), call("remove_cart_item", "sandwich", None))
        body = self.status(self.say("아메리카노 빼지 말고 샌드위치 빼 주세요")).json()
        self.assertEqual((body["status"], body["actions"], body["tool_calls"]), ("needs_clarification", [], []))
        self.assertEqual(self.cart()["total_quantity"], 3)
        # Said the right way round, only the sandwich goes.
        self.interpreter.result = interpretation(call("remove_cart_item", "sandwich", None))
        body = self.status(self.say("아메리카노 빼지 말고 샌드위치 빼 주세요")).json()
        self.assertEqual((body["status"], body["actions"]), ("completed", ["cart_updated"]))
        self.assertEqual([(i["product_id"], i["quantity"]) for i in self.cart()["items"]], [("americano", 2)])

    def test_question_product_does_not_license_an_unrelated_utterance(self):
        # The reviewer's reproduction: a temperature question, then a screen request.
        self.interpreter.result = interpretation(reply_text="아메리카노, 따뜻한 것과 아이스 중 무엇으로 할까요?")
        self.say("아메리카노 한 잔 주세요")
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 1))
        body = self.status(self.say("화면 아래로 내려주세요")).json()
        # The question stands: it is asked again instead of throwing the order away.
        self.assertEqual((body["status"], body["reply_text"], body["actions"], body["tool_calls"]),
                         ("needs_clarification", "아메리카노, 따뜻한 것과 아이스 중 무엇으로 할까요?", [], []))
        self.assertEqual(self.cart()["items"], [])
        # The answer to the question still goes through, with the count asked about.
        self.interpreter.result = interpretation(reply_text="아메리카노, 따뜻한 것과 아이스 중 무엇으로 할까요?")
        self.say("아메리카노 한 잔 주세요")
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 1))
        body = self.status(self.say("아이스로요")).json()
        self.assertEqual((body["status"], body["actions"]), ("completed", ["cart_updated"]))
        self.assertEqual(self.cart()["total_quantity"], 1)

    def test_low_confidence_alternative_does_not_pick_the_product(self):
        # The reviewer's reproduction: the chosen text says sandwich, a 1% alternative says americano.
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 1))
        request_id = self.post(body={**BODY, "text": "샌드위치 주세요", "alternatives": [
            {"text": "아이스 아메리카노 주세요", "confidence": 0.01}]}).json()["request_id"]
        body = self.status(request_id).json()
        self.assertEqual((body["status"], body["reply_text"], body["actions"], body["tool_calls"]),
                         ("needs_clarification", "어떤 메뉴를 주문할까요?", [], []))
        self.assertEqual(self.cart()["items"], [])

    def test_sole_cart_line_is_only_for_counted_or_removing_instructions(self):
        # The reviewer's reproductions: two touch cups, the model adds one on words that name
        # nothing in the cart (screen requests, questions, a stray yes with no offer open).
        self.add_by_touch("americano", "iced", 2)
        for text in ["글씨 더 크게 해 주세요", "화면 좀 더 내려 주세요", "이거 얼마예요?", "추가 할인 있어요?",
                     "네네", "네 주세요", "좋아요 좋아요", "그걸로요"]:
            with self.subTest(text=text):
                self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 1))
                body = self.status(self.say(text)).json()
                self.assertEqual((body["status"], body["actions"], body["tool_calls"]), ("needs_clarification", [], []))
                self.assertEqual(self.cart()["total_quantity"], 2)
        # A count or a removal word attaches to the line and runs.
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 1))
        self.assertEqual(self.status(self.say("하나 더요")).json()["actions"], ["cart_updated"])
        self.interpreter.result = interpretation(call("remove_cart_item", "americano", "iced"))
        self.assertEqual(self.status(self.say("그거 빼 줘")).json()["actions"], ["cart_updated"])
        self.assertEqual(self.cart()["items"], [])

    def test_addition_on_words_that_ask_for_a_removal_is_read_back(self):
        # The backend reviewer's case: "빼 주세요" answered by the model with an addition.
        self.add_by_touch("americano", "iced", 2)
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 1))
        body = self.status(self.say("아이스 아메리카노 빼 주세요")).json()
        self.assertEqual((body["status"], body["reply_text"], body["actions"]),
                         ("needs_confirmation", "아이스 아메리카노 1잔 담을까요?", []))
        self.assertEqual(self.cart()["total_quantity"], 2)

    def test_temperature_question_is_answered_only_by_a_temperature(self):
        self.interpreter.result = interpretation(reply_text="아메리카노, 따뜻한 것과 아이스 중 무엇으로 할까요?")
        self.say("아메리카노 한 잔 주세요")
        for text in ["화면이 하나도 안 보여요", "하나도 모르겠어요", "네네"]:
            with self.subTest(text=text):
                self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 1))
                body = self.status(self.say(text)).json()
                self.assertEqual((body["status"], body["actions"], body["tool_calls"]), ("needs_clarification", [], []))
                self.assertEqual(self.cart()["items"], [])
                self.interpreter.result = interpretation(reply_text="아메리카노, 따뜻한 것과 아이스 중 무엇으로 할까요?")
                self.say("아메리카노 한 잔 주세요")

    def test_removal_runs_only_with_a_requesting_ending(self):
        # The vision reviewer's negations outside any word list, and the requests that still run.
        for text in ["아메리카노 빼지는 마세요", "빼시면 안 돼요", "취소는 하지 마세요", "삭제 안 해도 돼요"]:
            with self.subTest(text=text):
                self.add_by_touch("americano", "iced", 1) if not self.cart()["items"] else None
                self.interpreter.result = interpretation(call("remove_cart_item", "americano", "iced"))
                body = self.status(self.say(text)).json()
                self.assertEqual((body["status"], body["actions"]), ("needs_clarification", []))
                self.assertEqual(self.cart()["total_quantity"], 1)
        for text in ["한 잔 빼시면 안 돼요", "한 잔 빼지는 마세요"]:
            with self.subTest(text=text):
                self.add_by_touch("americano", "iced", 1)
                self.interpreter.result = interpretation(call("update_cart_item", "americano", "iced", 1))
                body = self.status(self.say(text)).json()
                self.assertEqual((body["status"], body["actions"]), ("needs_clarification", []))
                self.assertEqual(self.cart()["total_quantity"], 2)
                self.interpreter.result = interpretation(call("update_cart_item", "americano", "iced", 1))
                self.assertEqual(self.status(self.say("아메리카노 한 잔으로 해 주세요")).json()["actions"], ["cart_updated"])
        for text in ["아메리카노 빼 주세요", "아메리카노 빼 줘", "아메리카노 취소해 주세요"]:
            with self.subTest(text=text):
                self.add_by_touch("americano", "iced", 1) if not self.cart()["items"] else None
                self.interpreter.result = interpretation(call("remove_cart_item", "americano", "iced"))
                self.assertEqual(self.status(self.say(text)).json()["actions"], ["cart_updated"])
                self.assertEqual(self.cart()["items"], [])
        # The reviewer's reproduction: "빼고" followed by "싶지 않아요" is a no, "빼고 샌드위치 주세요" is a request.
        self.add_by_touch("americano", "iced", 2)
        self.interpreter.result = interpretation(call("remove_cart_item", "americano", "iced"))
        body = self.status(self.say("아이스 아메리카노 빼고 싶지 않아요")).json()
        self.assertEqual((body["status"], body["actions"]), ("needs_clarification", []))
        self.assertEqual(self.cart()["total_quantity"], 2)
        self.interpreter.result = interpretation(
            call("remove_cart_item", "americano", "iced"), call("add_cart_item", "sandwich", None, 1))
        body = self.status(self.say("아메리카노 빼고 샌드위치 주세요")).json()
        self.assertEqual((body["status"], body["actions"]), ("completed", ["cart_updated"]))
        self.assertEqual([(i["product_id"], i["quantity"]) for i in self.cart()["items"]], [("sandwich", 1)])

    def test_sole_cart_line_only_for_whole_cart_instructions(self):
        # The vision reviewer's reproductions: words about options, the screen or payment
        # must not make the one cart line their product.
        self.add_by_touch("americano", "iced", 2)
        for text in ["샷 하나 추가해 주세요", "화면이 하나도 안 보여요", "이거 한 개에 얼마예요?", "하나만 물어볼게요", "인터넷 돼요?"]:
            with self.subTest(text=text):
                self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 1))
                body = self.status(self.say(text)).json()
                self.assertEqual((body["status"], body["actions"], body["tool_calls"]), ("needs_clarification", [], []))
                self.assertEqual(self.cart()["total_quantity"], 2)
        for text in ["얼음 빼고 주세요", "포장 말고 먹고 갈게요", "카드 말고 현금으로 할게요"]:
            with self.subTest(text=text):
                self.interpreter.result = interpretation(call("remove_cart_item", "americano", "iced"))
                body = self.status(self.say(text)).json()
                self.assertEqual((body["status"], body["actions"], body["tool_calls"]), ("needs_clarification", [], []))
                self.assertEqual(self.cart()["total_quantity"], 2)
        # Whole instructions about the cart still run.
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 1))
        self.assertEqual(self.status(self.say("한 잔 더 주세요")).json()["actions"], ["cart_updated"])
        self.interpreter.result = interpretation(call("update_cart_item", "americano", "iced", 2))
        self.assertEqual(self.status(self.say("두 잔으로 해 주세요")).json()["actions"], ["cart_updated"])
        self.assertEqual(self.cart()["total_quantity"], 2)
        self.interpreter.result = interpretation(call("remove_cart_item", "americano", "iced"))
        self.assertEqual(self.status(self.say("그거 빼 줘")).json()["actions"], ["cart_updated"])
        self.assertEqual(self.cart()["items"], [])

    def test_question_naming_two_products_is_asked_again_when_nothing_is_chosen(self):
        self.add_by_touch("americano", "iced", 1)
        self.add_by_touch("sandwich", None, 1)
        question = "아이스 아메리카노, 에그 샌드위치 중 어느 것을 말씀하시나요?"
        for text in ["그거요", "네네", "하나요", "이거요"]:
            with self.subTest(text=text):
                self.interpreter.result = interpretation(call("add_cart_item", "sandwich", None, 1))
                self.assertEqual(self.status(self.say("하나 더요")).json()["reply_text"], question)
                self.interpreter.result = interpretation(call("add_cart_item", "sandwich", None, 1))
                body = self.status(self.say(text)).json()
                self.assertEqual((body["status"], body["reply_text"], body["actions"]), ("needs_clarification", question, []))
                self.assertEqual(self.cart()["total_quantity"], 2)
        # Naming one answers it.
        self.interpreter.result = interpretation(call("add_cart_item", "sandwich", None, 1))
        self.assertEqual(self.status(self.say("샌드위치요")).json()["actions"], ["cart_updated"])

    def test_removal_request_negation_and_unclear_are_three_ways(self):
        # Certain requests run.
        for text in ["아이스 아메리카노 빼 주실래요?", "아메리카노 빼 주시면 안 될까요?", "아메리카노 빼고 싶어요"]:
            with self.subTest(text=text):
                self.add_by_touch("americano", "iced", 1)
                self.interpreter.result = interpretation(call("remove_cart_item", "americano", "iced"))
                self.assertEqual(self.status(self.say(text)).json()["actions"], ["cart_updated"], text)
                self.assertEqual(self.cart()["items"], [])
        # Certain negations ask, never run.
        self.add_by_touch("americano", "iced", 2)
        for text in ["아이스 아메리카노 빼 달라고 안 했어요", "아이스 아메리카노 빼 달라는 게 아니에요",
                     "아이스 아메리카노 빼고 싶다고 한 적 없어요", "아이스 아메리카노 취소해 주시면 안 돼요",
                     "아이스 아메리카노 삭제해 주시지 마세요", "아이스 아메리카노 빼고 싶은 것은 아니에요"]:
            with self.subTest(text=text):
                self.interpreter.result = interpretation(call("remove_cart_item", "americano", "iced"))
                body = self.status(self.say(text)).json()
                self.assertEqual((body["status"], body["actions"]), ("needs_clarification", []), text)
                self.assertEqual(self.cart()["total_quantity"], 2)
        self.interpreter.result = interpretation(call("update_cart_item", "americano", "iced", 1))
        body = self.status(self.say("아이스 아메리카노 한 잔 빼 달라고 안 했어요")).json()
        self.assertEqual((body["status"], body["actions"]), ("needs_clarification", []))
        self.assertEqual(self.cart()["total_quantity"], 2)
        # A polite request taken back right after it is a no (reviewer's regression).
        for text in ["아이스 아메리카노 빼 주시면 안 될까요? 아니요 그대로 해 주세요", "아이스 아메리카노 빼 주시면 안 될까요라고 한 적 없어요"]:
            with self.subTest(text=text):
                self.interpreter.result = interpretation(call("remove_cart_item", "americano", "iced"))
                body = self.status(self.say(text)).json()
                self.assertEqual((body["status"], body["actions"]), ("needs_clarification", []), text)
                self.assertEqual(self.cart()["total_quantity"], 2)
        # Unclear: read back, not run.
        self.interpreter.result = interpretation(call("remove_cart_item", "americano", "iced"))
        body = self.status(self.say("아메리카노 빼면 어때요")).json()
        self.assertEqual((body["status"], body["reply_text"], body["actions"]), ("needs_confirmation", "아이스 아메리카노 뺄까요?", []))
        self.assertEqual(self.cart()["total_quantity"], 2)

    def test_negation_for_one_product_does_not_block_another_products_removal(self):
        # The reviewer's regression: keep the sandwich, remove the americano.
        for text in ["아이스 아메리카노 빼 주세요 샌드위치는 빼지 마세요", "아메리카노 빼고 샌드위치는 빼지 마세요"]:
            with self.subTest(text=text):
                self.session_id = self.client.post("/api/v1/sessions").json()["session_id"]
                self.add_by_touch("americano", "iced", 2)
                self.add_by_touch("sandwich", None, 1)
                self.interpreter.result = interpretation(call("remove_cart_item", "americano", "iced"))
                body = self.status(self.say(text)).json()
                self.assertEqual((body["status"], body["actions"]), ("completed", ["cart_updated"]), text)
                self.assertEqual([(i["product_id"], i["quantity"]) for i in self.cart()["items"]], [("sandwich", 1)])

    def test_two_tool_inputs_on_the_same_line_are_confirmed_not_both_run(self):
        self.add_by_touch("americano", "iced", 2)
        for text, quantity in [("아이스 아메리카노 하나 더요", 1), ("아이스 아메리카노 두 잔 더요", 2)]:
            with self.subTest(text=text):
                self.interpreter.result = interpretation(
                    call("update_cart_item", "americano", "iced", 2 + quantity), call("add_cart_item", "americano", "iced", quantity))
                body = self.status(self.say(text)).json()
                self.assertEqual((body["status"], body["actions"]), ("needs_confirmation", []))
                self.assertEqual(self.cart()["total_quantity"], 2)
                self.status(self.say("아니요"))

    def test_particles_between_count_and_its_word_are_skipped(self):
        # Right answers with a particle run unchanged.
        self.add_by_touch("americano", "iced", 3)
        self.interpreter.result = interpretation(call("update_cart_item", "americano", "iced", 2))
        self.assertEqual(self.status(self.say("아이스 아메리카노 한 잔을 빼 주세요")).json()["actions"], ["cart_updated"])
        self.assertEqual(self.cart()["total_quantity"], 2)
        self.interpreter.result = interpretation(call("update_cart_item", "americano", "iced", 3))
        self.assertEqual(self.status(self.say("아이스 아메리카노 하나를 더 주세요")).json()["actions"], ["cart_updated"])
        self.assertEqual(self.cart()["total_quantity"], 3)
        # The reviewer's reproductions: the particle must not hide the removal from the checks.
        self.interpreter.result = interpretation(call("update_cart_item", "americano", "iced", 1))
        body = self.status(self.say("아이스 아메리카노 한 잔은 빼지 마세요")).json()
        self.assertEqual((body["status"], body["actions"]), ("needs_clarification", []))
        self.assertEqual(self.cart()["total_quantity"], 3)
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 1))
        body = self.status(self.say("아이스 아메리카노 한 잔을 빼 주세요")).json()
        self.assertEqual((body["status"], body["actions"]), ("needs_confirmation", []))
        self.assertEqual(self.cart()["total_quantity"], 3)

    def test_temperature_question_accepts_more_words_and_is_repeated_otherwise(self):
        question = "아메리카노, 따뜻한 것과 아이스 중 무엇으로 할까요?"
        for text in ["핫으로요", "따듯한 걸로요"]:
            with self.subTest(text=text):
                self.interpreter.result = interpretation(reply_text=question)
                self.say("아메리카노 한 잔 주세요")
                self.interpreter.result = interpretation(call("add_cart_item", "americano", "hot", 1))
                self.assertEqual(self.status(self.say(text)).json()["actions"], ["cart_updated"])
                self.interpreter.result = interpretation(call("remove_cart_item", "americano", "hot"))
                self.say("아메리카노 빼 주세요")
        self.interpreter.result = interpretation(reply_text=question)
        self.say("아메리카노 한 잔 주세요")
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 1))
        body = self.status(self.say("화면이 하나도 안 보여요")).json()
        self.assertEqual((body["status"], body["reply_text"], body["actions"]), ("needs_clarification", question, []))

    def test_bare_counts_over_the_sole_cart_line_ask(self):
        # The vision reviewer's reproductions: a count alone says neither "more" nor "that many".
        self.add_by_touch("americano", "iced", 2)
        for text, result in [
            ("하나만요", call("add_cart_item", "americano", "iced", 1)), ("한 잔만요", call("add_cart_item", "americano", "iced", 1)),
            ("하나만 주세요", call("update_cart_item", "americano", "iced", 1)), ("두 잔이요", call("add_cart_item", "americano", "iced", 2)),
            ("세 잔이요", call("add_cart_item", "americano", "iced", 3)), ("세 잔이요", call("update_cart_item", "americano", "iced", 3)),
        ]:
            with self.subTest(text=text, result=result):
                self.interpreter.result = interpretation(result)
                body = self.status(self.say(text)).json()
                self.assertEqual((body["status"], body["reply_text"], body["actions"], body["tool_calls"]),
                                 ("needs_clarification", "어떤 메뉴를 주문할까요?", [], []))
                self.assertEqual(self.cart()["total_quantity"], 2)
        # An action word, old or new, still makes the one line theirs; "샷 하나 추가해 주세요"
        # keeps asking (test_sole_cart_line_only_for_whole_cart_instructions).
        total = 2
        for text in ["한 잔 더 추가해 주세요", "하나 더 넣어 주세요", "하나 더 부탁해요", "같은 걸로 하나 더요", "아까 그거 하나 더요", "하나 추가해 주세요"]:
            with self.subTest(text=text):
                self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 1))
                self.assertEqual(self.status(self.say(text)).json()["actions"], ["cart_updated"], text)
                total += 1
                self.assertEqual(self.cart()["total_quantity"], total)
        # The vision reviewer's regression: "하나 추가" is one more, so update(1) is read back as the sum.
        for text in ["하나 추가해 주세요", "한 잔 넣어 주세요"]:
            with self.subTest(text=text):
                self.interpreter.result = interpretation(call("update_cart_item", "americano", "iced", 1))
                body = self.status(self.say(text)).json()
                self.assertEqual((body["status"], body["reply_text"], body["actions"]),
                                 ("needs_confirmation", f"아이스 아메리카노 {total + 1}잔으로 바꿀까요?", []), text)
                self.assertEqual(self.cart()["total_quantity"], total)
                self.status(self.say("아니요"))

    def test_removal_taken_back_negated_or_aimed_at_another_product_is_not_run(self):
        self.add_by_touch("americano", "iced", 2)
        # Taken back after the request: the clause goes on past the ending, so it is read back.
        for text in ["아이스 아메리카노 빼 줄래요? 아 됐어요", "아이스 아메리카노 빼 주시겠어요? 아 잠깐만요",
                     "아이스 아메리카노 빼 줘요 농담이에요", "아이스 아메리카노 빼고 싶어요 근데 그냥 마실게요"]:
            with self.subTest(text=text):
                self.interpreter.result = interpretation(call("remove_cart_item", "americano", "iced"))
                body = self.status(self.say(text)).json()
                self.assertEqual((body["status"], body["reply_text"], body["actions"]),
                                 ("needs_confirmation", "아이스 아메리카노 뺄까요?", []), text)
                self.assertEqual(self.cart()["total_quantity"], 2)
                self.status(self.say("아니요"))
        self.interpreter.result = interpretation(call("update_cart_item", "americano", "iced", 1))
        body = self.status(self.say("아이스 아메리카노 한 잔 빼 줄래요? 아 됐어요")).json()
        self.assertEqual((body["status"], body["actions"]), ("needs_confirmation", []))
        self.assertEqual(self.cart()["total_quantity"], 2)
        self.status(self.say("아니요"))
        # "안" right before the removal word negates it, with or without a count.
        for text, result in [
            ("아이스 아메리카노 안 빼요", call("remove_cart_item", "americano", "iced")),
            ("아이스 아메리카노 안 취소해요", call("remove_cart_item", "americano", "iced")),
            ("아이스 아메리카노 한 잔 안 빼도 돼요", call("update_cart_item", "americano", "iced", 1)),
            ("아이스 아메리카노 한 잔 안 줄여도 돼요", call("update_cart_item", "americano", "iced", 1)),
        ]:
            with self.subTest(text=text):
                self.interpreter.result = interpretation(result)
                body = self.status(self.say(text)).json()
                self.assertEqual((body["status"], body["actions"], body["tool_calls"]), ("needs_clarification", [], []), text)
                self.assertEqual(self.cart()["total_quantity"], 2)
        # "말고" before another product's removal: the first product stays (fresh session, no
        # declined offer behind it).
        self.session_id = self.client.post("/api/v1/sessions").json()["session_id"]
        self.add_by_touch("americano", "iced", 2)
        self.add_by_touch("sandwich", None, 1)
        self.interpreter.result = interpretation(call("remove_cart_item", "americano", "iced"))
        body = self.status(self.say("아메리카노 말고 샌드위치 빼 주세요")).json()
        self.assertEqual((body["status"], body["actions"], body["tool_calls"]), ("needs_clarification", [], []))
        self.assertEqual(self.cart()["total_quantity"], 3)
        self.interpreter.result = interpretation(call("remove_cart_item", "sandwich", None))
        self.assertEqual(self.status(self.say("아메리카노 말고 샌드위치 빼 주세요")).json()["actions"], ["cart_updated"])
        self.assertEqual([(i["product_id"], i["quantity"]) for i in self.cart()["items"]], [("americano", 2)])
        # A temperature word tied to the next product begins that product's words.
        self.add_by_touch("sandwich", None, 1)
        self.interpreter.result = interpretation(
            call("remove_cart_item", "sandwich", None), call("add_cart_item", "americano", "iced", 1))
        body = self.status(self.say("샌드위치 빼고 아이스 아메리카노 주세요")).json()
        self.assertEqual((body["status"], body["actions"]), ("completed", ["cart_updated"]))
        self.assertEqual([(i["product_id"], i["quantity"]) for i in self.cart()["items"]], [("americano", 3)])

    def test_one_spoken_count_over_two_temperature_lines_is_confirmed(self):
        # The vision reviewer's reproductions: one "하나 더" must not become one cup of each.
        self.add_by_touch("americano", "iced", 2)
        self.add_by_touch("americano", "hot", 1)
        for calls in [
            (call("add_cart_item", "americano", "iced", 1), call("add_cart_item", "americano", "hot", 1)),
            (call("update_cart_item", "americano", "iced", 3), call("update_cart_item", "americano", "hot", 2)),
            (call("update_cart_item", "americano", "iced", 3), call("add_cart_item", "americano", "hot", 1)),
        ]:
            with self.subTest(calls=calls):
                self.interpreter.result = interpretation(*calls)
                body = self.status(self.say("아메리카노 하나 더요")).json()
                self.assertEqual((body["status"], body["actions"]), ("needs_confirmation", []))
                self.assertEqual(self.cart()["total_quantity"], 3)
                self.status(self.say("아니요"))
        self.interpreter.result = interpretation(
            call("add_cart_item", "americano", "iced", 2), call("add_cart_item", "americano", "hot", 2))
        body = self.status(self.say("아메리카노 두 잔 더요")).json()
        self.assertEqual((body["status"], body["actions"]), ("needs_confirmation", []))
        self.assertEqual(self.cart()["total_quantity"], 3)
        # An empty cart: "한 잔" is one cup, not one of each temperature.
        self.session_id = self.client.post("/api/v1/sessions").json()["session_id"]
        self.interpreter.result = interpretation(
            call("add_cart_item", "americano", "iced", 1), call("add_cart_item", "americano", "hot", 1))
        body = self.status(self.say("아메리카노 한 잔 주세요")).json()
        self.assertEqual((body["status"], body["actions"]), ("needs_confirmation", []))
        self.assertEqual(self.cart()["items"], [])

    def test_counts_carry_over_a_repeated_question(self):
        # The vision reviewer's reproduction: the question was repeated over "네", and the
        # answer after that must still mean the two cups first asked about.
        question = "아메리카노, 따뜻한 것과 아이스 중 무엇으로 할까요?"
        for between in ["네", "잠깐만요", "화면이 하나도 안 보여요", "하나만 물어볼게요", "두 개만 여쭤볼게요"]:
            with self.subTest(between=between):
                self.session_id = self.client.post("/api/v1/sessions").json()["session_id"]
                self.interpreter.result = interpretation(reply_text=question)
                self.say("아메리카노 두 잔 주세요")
                self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 1))
                self.assertEqual(self.status(self.say(between)).json()["reply_text"], question)
                self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 1))
                body = self.status(self.say("아이스로요")).json()
                self.assertEqual((body["status"], body["reply_text"], body["actions"]),
                                 ("needs_confirmation", "아이스 아메리카노 2잔 담을까요?", []), between)
                self.assertEqual(self.cart()["items"], [])
                self.assertEqual(self.status(self.say("네")).json()["actions"], ["cart_updated"])
                self.assertEqual(self.cart()["total_quantity"], 2)
        # A new order in between is the one asked about from then on.
        self.session_id = self.client.post("/api/v1/sessions").json()["session_id"]
        self.interpreter.result = interpretation(reply_text=question)
        self.say("아메리카노 두 잔 주세요")
        self.interpreter.result = interpretation(reply_text=question)
        self.assertEqual(self.status(self.say("아메리카노 한 잔으로 해 주세요")).json()["reply_text"], question)
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 1))
        self.assertEqual(self.status(self.say("아이스로요")).json()["actions"], ["cart_updated"])
        self.assertEqual(self.cart()["total_quantity"], 1)
        # The vision reviewer's regression: a bare count in between ("한 잔만요") is a correction,
        # so the answer after it means one cup, not the two first asked about.
        for between in ["한 잔만요", "하나만요", "한 잔이요"]:
            with self.subTest(between=between):
                self.session_id = self.client.post("/api/v1/sessions").json()["session_id"]
                self.interpreter.result = interpretation(reply_text=question)
                self.say("아메리카노 두 잔 주세요")
                self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 1))
                self.assertEqual(self.status(self.say(between)).json()["reply_text"], question)
                self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 2))
                body = self.status(self.say("아이스로요")).json()
                self.assertEqual((body["status"], body["reply_text"], body["actions"]),
                                 ("needs_confirmation", "아이스 아메리카노 1잔 담을까요?", []), between)
                self.assertEqual(self.cart()["items"], [])
        # The vision reviewer's next regression: a count inside other words in between
        # ("아니 한 잔이요", "세 잔으로 할게요") may be a correction, so even when the model
        # answers with the two cups first asked about, nothing is added unheard.
        for between in ["아니 한 잔이요", "세 잔으로 할게요", "한 잔만 할게요", "그냥 한 잔만요", "아니요 한 잔만요",
                        "하나만 물어볼게요"]:
            with self.subTest(between=between):
                self.session_id = self.client.post("/api/v1/sessions").json()["session_id"]
                self.interpreter.result = interpretation(reply_text=question)
                self.say("아메리카노 두 잔 주세요")
                self.assertEqual(self.status(self.say(between)).json()["reply_text"], question)
                self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 2))
                body = self.status(self.say("아이스로요")).json()
                self.assertEqual((body["status"], body["actions"]), ("needs_confirmation", []), between)
                self.assertEqual(self.cart()["items"], [])

    def test_two_line_question_answered_by_a_temperature_picks_that_line(self):
        self.add_by_touch("americano", "iced", 1)
        self.add_by_touch("latte", "hot", 1)
        question = "아이스 아메리카노, 따뜻한 카페 라떼 중 어느 것을 말씀하시나요?"
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 1))
        self.assertEqual(self.status(self.say("하나 더요")).json()["reply_text"], question)
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 1))
        self.assertEqual(self.status(self.say("아이스요")).json()["actions"], ["cart_updated"])
        self.assertEqual([(i["product_id"], i["quantity"]) for i in self.cart()["items"]], [("americano", 2), ("latte", 1)])
        # A temperature both lines could have ("따뜻한 거요" over two hot lines) picks nothing.
        self.add_by_touch("americano", "hot", 1)
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "hot", 1))
        self.say("하나 더요")
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "hot", 1))
        body = self.status(self.say("따뜻한 거요")).json()
        self.assertEqual((body["status"], body["actions"]), ("needs_clarification", []))
        self.assertEqual(self.cart()["total_quantity"], 4)

    def test_worded_acceptance_with_the_same_tool_inputs_runs_once(self):
        self.interpreter.result = interpretation(ADD_AMERICANO, reply_text=CONFIRM)
        self.say("아이스 아메리카노 두 개")
        self.interpreter.result = interpretation(ADD_AMERICANO)
        body = self.status(self.say("네 그걸로 주세요")).json()
        self.assertEqual(body["status"], "completed")
        self.assertEqual(body["actions"], ["cart_updated"])
        self.assertEqual(self.cart()["total_quantity"], 2)

    def test_refused_tool_input_fails_with_the_ordering_code_and_keeps_the_cart(self):
        self.post()
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 19))
        body = self.status(self.say("아이스 아메리카노 열아홉 잔 더요")).json()
        self.assertEqual(body["status"], "failed")
        self.assertEqual(body["error"]["code"], "quantity_limit_exceeded")
        self.assertEqual(body["tool_calls"], [])
        self.assertEqual(body["actions"], [])
        self.assertTrue(body["reply_text"])
        self.assertEqual(self.cart()["total_quantity"], 2)
        # A failed execution stays out of the context like any other failure.
        self.say("다음")
        self.assertEqual([t.request.text for t in self.interpreter.histories[-1]], [BODY["text"]])

    def test_unexpected_execution_error_is_not_blamed_on_the_ai(self):
        with patch("app.modules.voice.executor.OrderingCartExecutor.execute", side_effect=RuntimeError("boom")):
            body = self.status(self.post().json()["request_id"]).json()
        self.assertEqual(body["status"], "failed")
        self.assertEqual(body["error"]["code"], "cart_update_failed")
        self.assertTrue(body["reply_text"])
        self.assertEqual(body["actions"], [])
        self.assertEqual(self.cart()["items"], [])

    def test_touch_change_between_interpretation_and_execution_is_still_applied(self):
        # The executor reads the cart version inside the ordering lock, so a touch
        # change made before the voice request does not cause a version conflict.
        self.client.post(f"/api/v1/sessions/{self.session_id}/cart/items", json={
            "product_id": "sandwich", "temperature": None, "quantity": 1, "expected_version": 0,
        }, headers={"Idempotency-Key": str(uuid4())})
        body = self.status(self.post().json()["request_id"]).json()
        self.assertEqual(body["actions"], ["cart_updated"])
        self.assertEqual(self.cart()["total_quantity"], 3)


class StoreFailureTests(VoiceApiCase):
    """A repository call that fails, or the task cancelled, must leave the request as what happened (self-review of #92)."""

    SETTINGS = {"voice_execute_tools": True}

    def crash_in(self, method, at=1, always=False):
        """Make the at-th call (or every call from it) of a repository method raise; returns the calls reached."""
        repository = self.client.app.state.voice_service._repository
        real, seen, reached = getattr(repository, method), [0], []

        def boom(*args, **kwargs):
            seen[0] += 1
            if seen[0] == at or (always and seen[0] >= at):
                reached.append(seen[0])
                raise RuntimeError("boom")
            return real(*args, **kwargs)

        setattr(repository, method, boom)
        self.addCleanup(lambda: repository.__dict__.pop(method, None))
        return reached

    def restore(self, method):
        self.client.app.state.voice_service._repository.__dict__.pop(method, None)

    def test_a_crash_in_the_last_update_after_the_cart_changed_still_reports_what_happened(self):
        # Review of #92 named append_turn and update: the tools ran, then writing the result failed.
        reached = self.crash_in("update", at=2)   # 1: "processing", 2: the result
        body = self.status(self.say("아이스 아메리카노 두 잔 주세요")).json()
        self.assertEqual(reached, [2])
        self.assertEqual(self.cart()["total_quantity"], 2)
        self.assertEqual((body["status"], body["actions"], body["error"]), ("completed", ["cart_updated"], None))

    def test_an_accepted_offer_whose_turn_could_not_be_kept_leaves_no_open_question(self):
        self.interpreter.result = interpretation(ADD_AMERICANO, reply_text=CONFIRM)
        self.say("아이스 아메리카노 두 개")
        reached = self.crash_in("append_turn")
        body = self.status(self.say("네")).json()
        self.restore("append_turn")
        self.assertEqual((reached, body["status"], self.cart()["total_quantity"]), ([1], "completed", 2))
        # The offer ran. Its question must not be the last thing the model sees, or a second
        # "네 그걸로 주세요" is read against it and adds again with no read-back.
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 1))
        again = self.status(self.say("네 그걸로 주세요")).json()
        self.assertNotIn("needs_confirmation", [t.result.status for t in self.interpreter.histories[-1]])
        self.assertNotEqual(again["status"], "completed")
        self.assertEqual(self.cart()["total_quantity"], 2)

    def test_a_store_that_keeps_failing_still_leaves_the_request_finished(self):
        for method in ("discard_proposal_turn", "take_proposal"):
            with self.subTest(method=method):
                self.session_id = self.client.post("/api/v1/sessions").json()["session_id"]
                self.interpreter.result = interpretation(ADD_AMERICANO, reply_text=CONFIRM)
                self.say("아이스 아메리카노 두 개")
                self.crash_in(method, always=True)
                try:
                    request_id = self.say("아니요 그거 말고요")
                finally:
                    self.restore(method)
                self.assertEqual(self.status(request_id).json()["status"], "failed")
                self.assertEqual(self.post().status_code, 202, "the session is not left answering 409")

    def test_an_offer_whose_execution_crashed_leaves_no_question_in_the_context(self):
        # Not an ordering refusal (ToolExecutionFailed) but any other failure of the execution.
        self.interpreter.result = interpretation(ADD_AMERICANO, reply_text=CONFIRM)
        self.say("아이스 아메리카노 두 개")
        executor = self.client.app.state.voice_service._executor
        executor.execute = lambda *a, **k: (_ for _ in ()).throw(RuntimeError("db gone"))
        self.addCleanup(lambda: executor.__dict__.pop("execute", None))
        failed = self.status(self.say("네")).json()
        self.assertEqual((failed["status"], failed["error"]["code"]), ("failed", "cart_update_failed"))
        executor.__dict__.pop("execute", None)
        self.interpreter.result = interpretation(call("add_cart_item", "sandwich", None, 1))
        self.say("에그 샌드위치 하나 주세요")
        self.assertNotIn("needs_confirmation", [t.result.status for t in self.interpreter.histories[-1]])


class CancellationTests(VoiceApiCase):
    SETTINGS = {"voice_execute_tools": True}

    def cancel_during_execution(self, times, outcome=None):
        service = self.client.app.state.voice_service
        executor, entered, hold = service._executor, threading.Event(), threading.Event()
        real = executor.execute

        def slow(*args, **kwargs):
            entered.set()
            hold.wait(5)
            if outcome is not None:
                raise outcome
            return real(*args, **kwargs)

        executor.execute = slow
        self.addCleanup(lambda: executor.__dict__.pop("execute", None))
        request = VoiceRequestCreate(text="아이스 아메리카노 두 잔 주세요", alternatives=[], screen_id="menu_list")
        accepted, _ = service.accept(self.session_id, uuid4(), request)

        async def drive():
            task = asyncio.create_task(service.process(self.session_id, accepted.request_id, request))
            await asyncio.get_running_loop().run_in_executor(None, entered.wait, 5)
            for _ in range(times):
                task.cancel()
                await asyncio.sleep(0.05)
            hold.set()
            with self.assertRaises(asyncio.CancelledError):
                await task

        asyncio.run(drive())
        return self.status(accepted.request_id).json()

    def test_cancelled_while_the_tools_run_ends_as_what_the_worker_did(self):
        for times in (1, 2):
            with self.subTest(cancellations=times):
                self.session_id = self.client.post("/api/v1/sessions").json()["session_id"]
                body = self.cancel_during_execution(times)
                self.assertEqual(self.cart()["total_quantity"], 2)
                self.assertEqual((body["status"], body["actions"]), ("completed", ["cart_updated"]))

    def test_cancellation_is_raised_again_when_the_execution_failed(self):
        body = self.cancel_during_execution(1, outcome=RuntimeError("db gone"))
        self.assertEqual((body["status"], body["error"]["code"]), ("failed", "cart_update_failed"))


class LoopTeardownTests(VoiceApiCase):
    SETTINGS = {"voice_execute_tools": True}

    def test_a_closing_loop_that_cancels_every_task_still_ends_the_request(self):
        # asyncio.run (and a forced server exit) cancels every task still pending, the worker's included.
        service = self.client.app.state.voice_service
        executor, entered, hold = service._executor, threading.Event(), threading.Event()
        real = executor.execute

        def slow(*args, **kwargs):
            entered.set()
            hold.wait(5)
            return real(*args, **kwargs)

        executor.execute = slow
        self.addCleanup(lambda: executor.__dict__.pop("execute", None))
        request = VoiceRequestCreate(text="아이스 아메리카노 두 잔 주세요", alternatives=[], screen_id="menu_list")
        accepted, _ = service.accept(self.session_id, uuid4(), request)

        async def leave_while_the_tools_run():
            asyncio.create_task(service.process(self.session_id, accepted.request_id, request))
            await asyncio.get_running_loop().run_in_executor(None, entered.wait, 5)
            threading.Timer(0.3, hold.set).start()   # the worker ends a little after the loop starts closing

        closing = threading.Thread(target=asyncio.run, args=(leave_while_the_tools_run(),), daemon=True)
        closing.start()
        closing.join(10)
        self.assertFalse(closing.is_alive(), "the loop closed instead of spinning on a cancelled worker task")
        body = self.status(accepted.request_id).json()
        self.assertEqual(self.cart()["total_quantity"], 2)
        self.assertEqual((body["status"], body["actions"]), ("completed", ["cart_updated"]))


class ReviewerCaseTests(VoiceApiCase):
    SETTINGS = {"voice_execute_tools": True}

    def crash_in(self, method, at=1):
        repository = self.client.app.state.voice_service._repository
        real, seen, reached = getattr(repository, method), [0], []

        def boom(*args, **kwargs):
            seen[0] += 1
            if seen[0] == at:
                reached.append(seen[0])
                raise RuntimeError("boom")
            return real(*args, **kwargs)

        setattr(repository, method, boom)
        self.addCleanup(lambda: repository.__dict__.pop(method, None))
        return reached

    def test_a_rolled_back_execution_reads_failed_even_when_writing_the_result_fails(self):
        # Review of #92 (bb): committed changes read completed/cart_updated, rolled-back ones read failed,
        # also when the bookkeeping after the execution fails.
        ordering = self.client.app.state.voice_service._executor.service
        real = ordering.add_item

        def add_then_crash(*args, **kwargs):
            real(*args, **kwargs)              # the line is added inside the transaction...
            raise RuntimeError("db gone")      # ...and the transaction takes it back

        for name, quantity, crash in (("refused by the ordering service", 19, None),
                                      ("crash inside the transaction", 1, add_then_crash)):
            with self.subTest(name):
                self.session_id = self.client.post("/api/v1/sessions").json()["session_id"]
                self.add_by_touch("americano", "iced", 2)
                self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", quantity))
                reached = self.crash_in("update", at=2)   # 1: "processing", 2: the failed result
                ran = []
                execute = self.client.app.state.voice_service._executor.execute
                with patch.object(ordering, "add_item", crash or real), \
                        patch.object(self.client.app.state.voice_service._executor, "execute",
                                     lambda *a, **k: (ran.append(True), execute(*a, **k))[1]):
                    text = "아이스 아메리카노 열아홉 잔 주세요" if quantity == 19 else "아이스 아메리카노 한 잔 주세요"
                    body = self.status(self.say(text)).json()
                self.client.app.state.voice_service._repository.__dict__.pop("update", None)
                self.assertEqual((ran, reached), ([True], [2]), "the execution ran and the write of its result failed")
                self.assertEqual((body["status"], body["actions"], body["tool_calls"]), ("failed", [], []))
                self.assertEqual(self.cart()["total_quantity"], 2, "rolled back")
                self.assertEqual(self.post().status_code, 202)

    def test_the_reviewers_sequence_after_a_lost_turn_runs_once(self):
        # Review of #92 (wdragon): offer -> "네" (append_turn fails once) -> "그걸로 주세요" (model: one more cup).
        self.interpreter.result = interpretation(ADD_AMERICANO, reply_text=CONFIRM)
        self.say("아이스 아메리카노 두 개")
        reached = self.crash_in("append_turn")
        self.assertEqual(self.status(self.say("네")).json()["actions"], ["cart_updated"])
        self.assertEqual(reached, [1])
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 1))
        third = self.status(self.say("그걸로 주세요")).json()
        self.assertEqual((third["status"], third["actions"]), ("needs_clarification", []))
        self.assertEqual(self.cart()["total_quantity"], 2, "ran once")
        self.say("에그 샌드위치 하나 주세요")
        self.assertNotIn("needs_confirmation", [t.result.status for t in self.interpreter.histories[-1]])

    def test_an_answered_clarification_whose_turn_is_lost_does_not_run_again(self):
        # Review of #92 (wdragon, daa6c38): "아메리카노 두 잔" (asks the temperature) -> "아이스로요" (runs,
        # append_turn fails once) -> "아이스로요" again. The question it answered must not stay open.
        self.interpreter.result = interpretation(call("add_cart_item", "americano", None, 2))
        asked = self.status(self.say("아메리카노 두 잔 주세요")).json()
        self.assertEqual(asked["status"], "needs_clarification")
        self.interpreter.result = interpretation(ADD_AMERICANO)
        reached = self.crash_in("append_turn")
        self.assertEqual(self.status(self.say("아이스로요")).json()["actions"], ["cart_updated"])
        self.assertEqual(reached, [1])
        again = self.status(self.say("아이스로요")).json()
        self.assertEqual((again["status"], again["reply_text"], again["actions"]),
                         ("needs_clarification", "어떤 메뉴를 주문할까요?", []))
        self.assertEqual(self.cart()["total_quantity"], 2, "ran once")

    def test_a_repeated_question_whose_answer_lost_its_turn_does_not_run_again(self):
        # Review of #92 (bb, 9cb3b87): "아메리카노 두 잔" (asks the temperature) -> "네" (asks it again) ->
        # "아이스로요" (runs, append_turn fails once) -> "아이스로요". Dropping only the last question left its
        # copy open and the order ran twice (4 cups).
        self.interpreter.result = interpretation(call("add_cart_item", "americano", None, 2))
        asked = self.status(self.say("아메리카노 두 잔 주세요")).json()
        repeated = self.status(self.say("네")).json()
        self.assertEqual((repeated["status"], repeated["reply_text"]), (asked["status"], asked["reply_text"]))
        self.interpreter.result = interpretation(ADD_AMERICANO)
        reached = self.crash_in("append_turn")
        self.assertEqual(self.status(self.say("아이스로요")).json()["actions"], ["cart_updated"])
        self.assertEqual(reached, [1])
        again = self.status(self.say("아이스로요")).json()
        self.assertEqual((again["status"], again["reply_text"], again["actions"]),
                         ("needs_clarification", "어떤 메뉴를 주문할까요?", []))
        self.assertEqual(self.cart()["total_quantity"], 2, "ran once")
        self.assertEqual(self.interpreter.histories[-1], [], "no question of the order is left")

    def test_an_offer_read_back_after_a_clarification_leaves_neither_open_once_its_turn_is_lost(self):
        # The same bug through an offer: "아메리카노 두 잔" (temperature?) -> "아이스로요" (read back) -> "네" (runs,
        # append_turn fails once) -> "아이스로요". Dropping only the offer left the temperature question last.
        self.interpreter.result = interpretation(call("add_cart_item", "americano", None, 2))
        self.say("아메리카노 두 잔 주세요")
        self.interpreter.result = interpretation(ADD_AMERICANO, reply_text="아이스 아메리카노 두 잔 담을까요?")
        self.assertEqual(self.status(self.say("아이스로요")).json()["status"], "needs_confirmation")
        reached = self.crash_in("append_turn")
        self.assertEqual(self.status(self.say("네")).json()["actions"], ["cart_updated"])
        self.assertEqual(reached, [1])
        self.interpreter.result = interpretation(ADD_AMERICANO)
        again = self.status(self.say("아이스로요")).json()
        self.assertEqual((again["status"], again["actions"]), ("needs_clarification", []))
        self.assertEqual(self.cart()["total_quantity"], 2, "ran once")
        self.assertEqual(self.interpreter.histories[-1], [], "no question of the order is left")

    def test_a_repeated_question_answered_without_a_lost_turn_runs_once(self):
        # The same order with its completed turn stored: what the failure path has to match.
        self.interpreter.result = interpretation(call("add_cart_item", "americano", None, 2))
        self.say("아메리카노 두 잔 주세요")
        self.say("네")
        self.interpreter.result = interpretation(ADD_AMERICANO)
        self.assertEqual(self.status(self.say("아이스로요")).json()["actions"], ["cart_updated"])
        again = self.status(self.say("아이스로요")).json()
        self.assertEqual((again["status"], again["actions"]), ("needs_clarification", []))
        self.assertEqual(self.cart()["total_quantity"], 2)

    def test_a_lost_turn_drops_only_a_trailing_question(self):
        # A completed order last in the context stays: only a question reads as still open.
        self.interpreter.result = interpretation(call("add_cart_item", "sandwich", None, 1))
        self.say("에그 샌드위치 하나 주세요")
        self.interpreter.result = interpretation(ADD_AMERICANO)
        self.crash_in("append_turn")
        self.status(self.say("아이스 아메리카노 두 잔 주세요"))
        self.say("네")
        self.assertEqual([t.result.status for t in self.interpreter.histories[-1]], ["completed"])


class StoreFailureMoreTests(VoiceApiCase):
    SETTINGS = {"voice_execute_tools": True}

    def crash_once(self, method, at=1):
        repository = self.client.app.state.voice_service._repository
        real, seen = getattr(repository, method), [0]

        def boom(*args, **kwargs):
            seen[0] += 1
            if seen[0] == at:
                raise RuntimeError("boom")
            return real(*args, **kwargs)

        setattr(repository, method, boom)
        self.addCleanup(lambda: repository.__dict__.pop(method, None))

    def test_a_request_that_crashed_before_taking_the_offer_still_closes_it(self):
        # Guards: offers closed by the handler, the offer's turn discarded (taking the offer: StoreFailureLastTests).
        self.interpreter.result = interpretation(ADD_AMERICANO, reply_text=CONFIRM)
        self.say("아이스 아메리카노 두 개")
        self.crash_once("update")                 # the very first write ("processing") fails
        failed = self.status(self.say("아니요 그거 말고요")).json()
        self.assertEqual(failed["status"], "failed")
        self.interpreter.result = interpretation(ADD_AMERICANO)
        self.assertNotEqual(self.status(self.say("네")).json()["status"], "completed")
        self.assertEqual(self.cart()["items"], [])
        self.interpreter.result = interpretation(call("add_cart_item", "sandwich", None, 1))
        self.say("에그 샌드위치 하나 주세요")
        self.assertNotIn("needs_confirmation", [t.result.status for t in self.interpreter.histories[-1]])

    def test_a_crash_in_the_last_update_reports_the_tool_calls_that_ran(self):
        # Kills: handler completed without tool_calls.
        self.crash_once("update", at=2)
        body = self.status(self.say("아이스 아메리카노 두 잔 주세요")).json()
        self.assertEqual((body["status"], body["tool_calls"], body["actions"]), ("completed", [ADD_AMERICANO], ["cart_updated"]))

    def test_a_touch_between_offer_and_yes_reoffers_with_one_question_in_the_context(self):
        # Kills: CartChanged old turn not discarded.
        self.interpreter.result = interpretation(ADD_AMERICANO, reply_text=CONFIRM)
        self.say("아이스 아메리카노 두 개")
        executor = self.client.app.state.voice_service._executor
        real = executor.execute

        def touch_first(*args, **kwargs):
            executor.__dict__.pop("execute", None)
            self.client.app.state.voice_service._executor.service.add_item  # noqa: B018
            from uuid import uuid4
            from app.modules.ordering.schemas import AddItemRequest
            cart = executor.service.cart(self.session_id)
            executor.service.add_item(self.session_id, str(uuid4()), AddItemRequest(
                expected_version=cart.version, product_id="sandwich", temperature=None, quantity=1))
            return real(*args, **kwargs)

        executor.execute = touch_first
        self.addCleanup(lambda: executor.__dict__.pop("execute", None))
        again = self.status(self.say("네")).json()
        self.assertEqual(again["status"], "needs_confirmation")
        self.interpreter.result = interpretation(call("add_cart_item", "sandwich", None, 1))
        self.say("음 잠깐만요")
        statuses = [t.result.status for t in self.interpreter.histories[-1]]
        self.assertEqual(statuses.count("needs_confirmation"), 1, statuses)


class StoreFailureLastTests(VoiceApiCase):
    SETTINGS = {"voice_execute_tools": True}

    def test_a_crashed_request_takes_the_stored_offer(self):
        repository = self.client.app.state.voice_service._repository
        self.interpreter.result = interpretation(ADD_AMERICANO, reply_text=CONFIRM)
        self.say("아이스 아메리카노 두 개")
        real, seen = repository.update, [0]
        def boom(*a, **k):
            seen[0] += 1
            if seen[0] == 1:
                raise RuntimeError("boom")
            return real(*a, **k)
        repository.update = boom
        self.addCleanup(lambda: repository.__dict__.pop("update", None))
        self.assertEqual(self.status(self.say("아니요 그거 말고요")).json()["status"], "failed")
        self.assertIsNone(repository.take_proposal(self.session_id))

    def test_cancelled_before_the_tools_run_fails_the_request(self):
        service = self.client.app.state.voice_service
        entered = threading.Event()
        interpreter = service._interpreter
        real = interpreter.interpret
        async def slow(*a, **k):
            entered.set()
            await asyncio.sleep(5)
            return await real(*a, **k)
        interpreter.interpret = slow
        self.addCleanup(lambda: interpreter.__dict__.pop("interpret", None))
        request = VoiceRequestCreate(text="아이스 아메리카노 두 잔 주세요", alternatives=[], screen_id="menu_list")
        accepted, _ = service.accept(self.session_id, uuid4(), request)
        async def drive():
            task = asyncio.create_task(service.process(self.session_id, accepted.request_id, request))
            while not entered.is_set():
                await asyncio.sleep(0.01)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
        asyncio.run(drive())
        body = self.status(accepted.request_id).json()
        self.assertEqual((body["status"], body["error"]["code"]), ("failed", "ai_unavailable"))
        self.assertEqual(self.post().status_code, 202)


class CancellationLastTests(CancellationTests):
    def test_cancellation_is_raised_again_when_the_ordering_service_refused(self):
        body = self.cancel_during_execution(1, outcome=ToolExecutionFailed(VoiceErrorResponse(code="quantity_limit_exceeded", detail="x"), "한 상품은 20개까지 담을 수 있어요."))
        self.assertEqual((body["status"], body["error"]["code"]), ("failed", "quantity_limit_exceeded"))

    def test_a_cancelled_worker_future_is_not_waited_for_forever(self):
        service = self.client.app.state.voice_service
        request = VoiceRequestCreate(text="아이스 아메리카노 두 잔 주세요", alternatives=[], screen_id="menu_list")
        accepted, _ = service.accept(self.session_id, uuid4(), request)
        async def drive():
            loop = asyncio.get_running_loop()
            real = loop.run_in_executor
            def cancelled(executor, func, *args):
                if getattr(func, "args", ())[:2] == (service._executor.execute,) or service._executor.execute in getattr(func, "args", ()):
                    f = loop.create_future(); f.cancel(); return f
                return real(executor, func, *args)
            with patch.object(loop, "run_in_executor", cancelled):
                task = asyncio.create_task(service.process(self.session_id, accepted.request_id, request))
                with self.assertRaises(asyncio.CancelledError):
                    await task
        closing = threading.Thread(target=asyncio.run, args=(drive(),), daemon=True)
        closing.start(); closing.join(5)
        self.assertFalse(closing.is_alive(), "spun on a cancelled worker future")
        self.assertEqual(self.status(accepted.request_id).json()["status"], "failed")


class AuditCaseTests(VoiceApiCase):
    """Cases from a review of the whole PR (cf6f7c3): each failed before its fix."""

    SETTINGS = {"voice_execute_tools": True}

    def crash_in(self, method, at=1):
        repository = self.client.app.state.voice_service._repository
        real, seen, reached = getattr(repository, method), [0], []

        def boom(*args, **kwargs):
            seen[0] += 1
            if seen[0] == at:
                reached.append(seen[0])
                raise RuntimeError("store down")
            return real(*args, **kwargs)

        setattr(repository, method, boom)
        self.addCleanup(lambda: repository.__dict__.pop(method, None))
        return reached

    def shift_clock(self, delta):
        repository = self.client.app.state.voice_service._repository
        real = repository._clock
        repository._clock = lambda: real() + delta

    def test_an_unanswered_question_lapses_like_an_offer(self):
        # PROPOSAL_TTL keeps the next person's "좋아요" from adding the last customer's offer; an open
        # temperature question is the same, and its answer would run without a read-back.
        self.interpreter.result = interpretation(call("add_cart_item", "americano", None, 2))
        self.assertEqual(self.status(self.say("아메리카노 두 잔 주세요")).json()["status"], "needs_clarification")
        self.shift_clock(timedelta(minutes=30))
        self.interpreter.result = interpretation(ADD_AMERICANO)
        body = self.status(self.say("아이스로요")).json()
        self.assertEqual((body["status"], body["actions"]), ("needs_clarification", []))
        self.assertEqual(self.cart()["total_quantity"], 0)
        self.assertEqual(self.interpreter.histories[-1], [], "the lapsed question left the context")

    def test_a_question_answered_in_time_still_runs(self):
        self.interpreter.result = interpretation(call("add_cart_item", "americano", None, 2))
        self.say("아메리카노 두 잔 주세요")
        self.shift_clock(timedelta(minutes=1))
        self.interpreter.result = interpretation(ADD_AMERICANO)
        self.assertEqual(self.status(self.say("아이스로요")).json()["actions"], ["cart_updated"])
        self.assertEqual(self.cart()["total_quantity"], 2)

    def test_a_refusal_keeps_its_code_when_writing_it_fails_once(self):
        # Nothing ran: the request ends as the ordering service's refusal, not as an AI outage.
        self.add_by_touch("americano", "iced", 2)
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 19))
        reached = self.crash_in("update", at=2)
        body = self.status(self.say("아이스 아메리카노 열아홉 잔 주세요")).json()
        self.assertEqual(reached, [2])
        self.assertEqual((body["status"], body["error"]["code"]), ("failed", "quantity_limit_exceeded"))
        self.assertNotEqual(body["reply_text"], FALLBACK_REPLY)
        self.assertEqual(self.cart()["total_quantity"], 2)

    def test_an_offer_read_back_after_the_cart_changed_fails_and_closes_when_its_turn_is_lost(self):
        # As any offer whose turn could not be stored (test_a_crash_before_anything_ran_fails_the_request_and_
        # leaves_the_cart): nothing ran, the request fails and its offer is closed, so "네" cannot run it.
        executor = self.client.app.state.voice_service._executor

        def changed(*args, **kwargs):
            raise CartChanged([CartLine(product_id="americano", temperature="iced", quantity=5)])

        executor.execute = changed
        self.addCleanup(lambda: executor.__dict__.pop("execute", None))
        reached = self.crash_in("append_turn")
        self.interpreter.result = interpretation(ADD_AMERICANO)
        body = self.status(self.say("아이스 아메리카노 두 잔 주세요")).json()
        self.assertEqual(reached, [1])
        self.assertEqual((body["status"], body["error"]["code"], body["actions"]), ("failed", "ai_unavailable", []))
        self.assertNotIn(self.session_id, self.client.app.state.voice_service._repository._proposals)

    def test_a_long_product_name_still_gets_its_temperature_question(self):
        long = MenuItem(product_id="long", name="제주 유기농 말차 크림 콜드브루 라떼 스페셜 에디션 그란데 사이즈 한정판",
                        available=True, temperatures=["iced", "hot"])
        self.client.app.state.voice_service._menu_provider = lambda: [long]
        self.interpreter.result = interpretation(call("add_cart_item", "long", None, 1))
        body = self.status(self.say("말차 크림 콜드브루 라떼 하나 주세요")).json()
        self.assertEqual(body["status"], "needs_clarification")
        self.assertLessEqual(len(body["reply_text"]), REPLY_MAX)
        self.assertTrue(body["reply_text"].startswith("제주 유기농 말차") and body["reply_text"].endswith(TEMPERATURE_QUESTION))
        # The shortened name still names it, so the answer runs instead of the question coming back.
        self.interpreter.result = interpretation(call("add_cart_item", "long", "iced", 1))
        answered = self.status(self.say("아이스로요")).json()
        # It reached the ordering service, whose catalog has no such product here: not the question again.
        self.assertEqual((answered["status"], answered["error"]["code"]), ("failed", "product_not_found"))
        self.assertEqual(self.interpreter.histories[-1][-1].result.status, "needs_clarification")

    def ask_and_answer(self, menu, ordered, answered_with, utterance="주세요"):
        """Order `ordered` without a temperature, then answer "아이스로요" read as `answered_with` (iced)."""
        self.client.app.state.voice_service._menu_provider = lambda: menu
        self.interpreter.result = interpretation(call("add_cart_item", ordered, None, 1))
        asked = self.status(self.say(utterance)).json()
        self.interpreter.result = interpretation(call("add_cart_item", answered_with, "iced", 1))
        return asked, self.status(self.say("아이스로요")).json()

    def test_a_long_name_without_spaces_asks_without_it_and_the_answer_still_runs(self):
        # Review of #92 (wdragon, 507b8c4): a one-word name too long for the question asked "따뜻한 것과 아이스
        # 중?" with no name, and every answer brought the same question back.
        long = MenuItem(product_id="long", name="제주유기농말차크림콜드브루라떼스페셜에디션그란데사이즈한정판리미티드시즌에디션",
                        available=True, temperatures=["iced", "hot"])
        asked, answered = self.ask_and_answer([long], "long", "long", f"{long.name} 하나 주세요")
        self.assertEqual(asked["reply_text"], TEMPERATURE_QUESTION)
        # It reached the ordering service (the test catalog has no such product), not the question again.
        self.assertEqual((answered["status"], answered["error"]["code"]), ("failed", "product_not_found"))

    def test_a_shortened_question_never_reads_out_another_products_name(self):
        # Self-review of a5bf7c4: "카페 라떼, …?" for "카페 라떼 나나…" would have the customer repeat it and order
        # the latte. Prefixes naming another product are skipped; the answer goes to the long one by _about.
        latte = MenuItem(product_id="latte_c", name="카페 라떼", available=True, temperatures=["iced", "hot"])
        long = MenuItem(product_id="long", name="카페 라떼 " + "나" * 50, available=True, temperatures=["iced", "hot"])
        question = ask_for_missing_temperature(
            interpretation(call("add_cart_item", "long", None, 1)), [latte, long], [])
        self.assertNotIn("라떼", question.reply_text)
        self.assertLessEqual(len(question.reply_text), REPLY_MAX)
        self.assertEqual(question._about, "long")

    def test_the_answer_goes_to_the_product_asked_about_not_to_a_name_the_question_text_runs_into(self):
        # Review of #92 (wdragon, 507b8c4): with "말차" and "말차 따뜻한" on the menu, "말차, 따뜻한 것과…?" read
        # without spaces holds "말차따뜻한", and an answer read as that product was added.
        matcha = MenuItem(product_id="matcha", name="말차", available=True, temperatures=["iced", "hot"])
        warm = MenuItem(product_id="matcha_warm", name="말차 따뜻한", available=True, temperatures=["iced", "hot"])
        asked, answered = self.ask_and_answer([matcha, warm], "matcha", "matcha_warm", "말차 주세요")
        self.assertEqual(asked["reply_text"], f"말차, {TEMPERATURE_QUESTION}")
        self.assertEqual((answered["status"], answered["actions"], answered["reply_text"]),
                         ("needs_clarification", [], asked["reply_text"]), "the other product is not added")
        self.session_id = self.client.post("/api/v1/sessions").json()["session_id"]
        _, answered = self.ask_and_answer([matcha, warm], "matcha", "matcha", "말차 주세요")
        self.assertEqual((answered["status"], answered["actions"]), ("completed", ["cart_updated"]),
                         "the product asked about is answered (cf6f7c3 asked again here)")

    def test_a_kiosk_question_the_model_repeats_keeps_its_product_and_the_count(self):
        # Self-review of 85e99d1: the model asking the kiosk's question again word for word ended the walk back
        # to "두 잔", and one cup was added without a read-back (main read back 2 cups).
        self.interpreter.result = interpretation(call("add_cart_item", "americano", None, 2))
        asked = self.status(self.say("아메리카노 두 잔 주세요")).json()["reply_text"]
        self.interpreter.result = interpretation(reply_text=asked)
        self.say("잠깐만요")
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 1))
        body = self.status(self.say("아이스로요")).json()
        self.assertEqual((body["status"], body["reply_text"], body["actions"]),
                         ("needs_confirmation", "아이스 아메리카노 2잔 담을까요?", []))

    def test_a_nameless_question_the_model_repeats_still_leads_to_its_product(self):
        # Self-review of 85e99d1: after the model echoed the nameless question once, every answer brought it back.
        long = MenuItem(product_id="long", name="제주유기농말차크림콜드브루라떼스페셜에디션그란데사이즈한정판리미티드시즌에디션",
                        available=True, temperatures=["iced", "hot"])
        self.client.app.state.voice_service._menu_provider = lambda: [long]
        self.interpreter.result = interpretation(call("add_cart_item", "long", None, 1))
        self.assertEqual(self.status(self.say(f"{long.name} 하나 주세요")).json()["reply_text"], TEMPERATURE_QUESTION)
        self.interpreter.result = interpretation(reply_text=TEMPERATURE_QUESTION)
        self.say("잠깐만요")
        self.interpreter.result = interpretation(call("add_cart_item", "long", "iced", 1))
        body = self.status(self.say("아이스로요")).json()
        # It reached the ordering service (the test catalog has no such product), not the question again.
        self.assertEqual((body["status"], body["error"]["code"]), ("failed", "product_not_found"))

    def chocolates(self):
        choco = MenuItem(product_id="choco", name="초코", available=True, temperatures=["iced", "hot"])
        ice_choco = MenuItem(product_id="ice_choco", name="아이스초코", available=True, temperatures=["iced"])
        americano = MenuItem(product_id="americano", name="아메리카노", available=True, temperatures=["iced", "hot"])
        self.client.app.state.voice_service._menu_provider = lambda: [choco, ice_choco, americano]

    def test_yes_to_an_offer_read_back_as_a_name_holding_another_runs(self):
        # Self-review of 1563871: "아이스 초코 2잔 담을까요?" holds "아이스초코" (another product); the offer for
        # 초코 must still run on "네" and "네 그걸로 주세요".
        self.chocolates()
        for answer in ("네", "네 그걸로 주세요"):
            with self.subTest(answer=answer):
                self.session_id = self.client.post("/api/v1/sessions").json()["session_id"]
                self.interpreter.result = interpretation(call("add_cart_item", "choco", "iced", 2),
                                                         reply_text="아이스 초코 2잔 담을까요?")
                self.assertEqual(self.status(self.say("아이스 초코 두 잔 주세요")).json()["status"], "needs_confirmation")
                self.interpreter.result = interpretation(call("add_cart_item", "choco", "iced", 2))
                body = self.status(self.say(answer)).json()
                # It reached the ordering service (the test catalog has no such product): the offer ran.
                self.assertEqual((body["status"], body["error"]["code"]), ("failed", "product_not_found"))

    def test_the_which_line_question_answered_by_a_temperature_picks_that_line(self):
        # Self-review of 1563871: "아이스 초코, 따뜻한 아메리카노 중 어느 것을…?" answered "아이스요" is 초코.
        self.chocolates()
        lines = [CartLine(product_id="choco", temperature="iced", quantity=1),
                 CartLine(product_id="americano", temperature="hot", quantity=1)]
        question = VoiceTurn(request=VoiceRequestCreate(text="하나 더요", alternatives=[], screen_id="menu_list"),
                             result=interpretation(reply_text="아이스 초코, 따뜻한 아메리카노 중 어느 것을 말씀하시나요?"))
        request = VoiceRequestCreate(text="아이스요", alternatives=[], screen_id="menu_list")
        result = require_named_products(interpretation(call("update_cart_item", "choco", "iced", 2)),
                                        request, [question], self.client.app.state.voice_service._menu_provider(), lines)
        self.assertEqual((result.status, [c.arguments.product_id for c in result.tool_calls]), ("completed", ["choco"]))

    def test_a_customer_saying_a_name_inside_another_still_names_both(self):
        # The customer's "아이스 초코" is 초코 iced, though the menu also has 아이스초코: a name inside a longer one
        # still names its product.
        choco = MenuItem(product_id="choco", name="초코", available=True, temperatures=["iced", "hot"])
        ice_choco = MenuItem(product_id="ice_choco", name="아이스초코", available=True, temperatures=["iced"])
        self.client.app.state.voice_service._menu_provider = lambda: [choco, ice_choco]
        self.interpreter.result = interpretation(call("add_cart_item", "choco", "iced", 1))
        body = self.status(self.say("아이스 초코 한 잔 주세요")).json()
        # It reached the ordering service (the test catalog has no such product), not "어떤 메뉴를…?".
        self.assertEqual((body["status"], body["error"]["code"]), ("failed", "product_not_found"))

    def test_an_answer_to_a_product_whose_name_holds_another_name_runs(self):
        # "제주 유기농 말차" is inside "제주 유기농 말차 라떼": the question about the latte names the latte only,
        # so "아이스로요" answers it instead of bringing the question back forever.
        latte = MenuItem(product_id="latte_m", name="제주 유기농 말차 라떼", available=True, temperatures=["iced", "hot"])
        plain = MenuItem(product_id="plain_m", name="제주 유기농 말차", available=True, temperatures=["iced", "hot"])
        self.client.app.state.voice_service._menu_provider = lambda: [latte, plain]
        self.interpreter.result = interpretation(call("add_cart_item", "latte_m", None, 2))
        asked = self.status(self.say("제주 유기농 말차 라떼 두 잔 주세요")).json()
        self.assertEqual(asked["reply_text"], f"제주 유기농 말차 라떼, {TEMPERATURE_QUESTION}")
        self.interpreter.result = interpretation(call("add_cart_item", "latte_m", "iced", 2))
        answered = self.status(self.say("아이스로요")).json()
        # It reached the ordering service (the test catalog has no such product), not the question again.
        self.assertEqual((answered["status"], answered["error"]["code"]), ("failed", "product_not_found"))

    def test_every_reply_naming_a_product_fits_a_long_name(self):
        name = "제주 유기농 말차 크림 콜드브루 라떼 스페셜 에디션 그란데 사이즈 한정판 리미티드 시즌 메뉴"
        long = MenuItem(product_id="long", name=name, available=True, temperatures=["iced", "hot"])
        missing = require_cart_items(interpretation(call("remove_cart_item", "long", "iced")), [], [long])
        asked = ask_for_missing_temperature(interpretation(call("add_cart_item", "long", None, 1)), [long], [])
        for reply in (missing.reply_text, asked.reply_text):
            self.assertLessEqual(len(reply), REPLY_MAX)
            self.assertNotIn(name, reply)

    def test_a_format_error_beside_a_sold_out_drink_stays_a_failure(self):
        # A temperature on the sandwich is the model's format: the whole reading fails, as it does alone.
        self.interpreter.result = interpretation(call("add_cart_item", "sandwich", "iced", 1),
                                                 call("add_cart_item", "latte", "hot", 1))
        body = self.status(self.say("샌드위치 하나랑 라떼 하나요")).json()
        self.assertEqual((body["status"], body["error"]["code"]), ("failed", "ai_unavailable"))

    def test_a_blank_screen_id_is_refused(self):
        response = self.post(body={"text": "아메리카노", "alternatives": [], "screen_id": "   "})
        self.assertEqual((response.status_code, response.json()["code"]), (422, "invalid_request"))

    def test_a_refusal_keeps_its_code_when_closing_the_offer_fails(self):
        # The refusal is kept before the offer is closed: a failing close must not turn it into an AI outage.
        self.add_by_touch("americano", "iced", 2)
        self.interpreter.result = interpretation(call("add_cart_item", "americano", "iced", 19), reply_text=CONFIRM)
        self.assertEqual(self.status(self.say("아이스 아메리카노 열아홉 잔 주세요")).json()["status"], "needs_confirmation")
        reached = self.crash_in("discard_proposal_turn")
        body = self.status(self.say("네")).json()
        self.assertEqual(reached, [1])
        self.assertEqual((body["status"], body["error"]["code"]), ("failed", "quantity_limit_exceeded"))
        self.assertEqual(self.cart()["total_quantity"], 2)

    def test_a_cancellation_goes_on_when_the_last_write_fails(self):
        service = self.client.app.state.voice_service
        executor, entered, hold = service._executor, threading.Event(), threading.Event()
        real = executor.execute

        def slow(*args, **kwargs):
            entered.set()
            hold.wait(5)
            return real(*args, **kwargs)

        executor.execute = slow
        self.addCleanup(lambda: executor.__dict__.pop("execute", None))
        self.crash_in("update", at=2)
        self.interpreter.result = interpretation(ADD_AMERICANO)
        request = VoiceRequestCreate(text="아이스 아메리카노 두 잔 주세요", alternatives=[], screen_id="menu_list")
        accepted, _ = service.accept(self.session_id, uuid4(), request)
        raised = []

        async def drive():
            task = asyncio.create_task(service.process(self.session_id, accepted.request_id, request))
            await asyncio.get_running_loop().run_in_executor(None, entered.wait, 5)
            task.cancel()
            await asyncio.sleep(0.05)
            hold.set()
            try:
                await task
            except asyncio.CancelledError:
                raised.append(True)

        asyncio.run(drive())
        body = self.status(accepted.request_id).json()
        self.assertEqual((body["status"], body["actions"]), ("completed", ["cart_updated"]))
        self.assertEqual(raised, [True], "the cancellation is raised again, as on the other paths")


class RetentionTests(unittest.TestCase):
    def setUp(self):
        self.now = datetime(2026, 10, 12, 10, 0, tzinfo=timezone.utc)
        self.repository = VoiceRepository(retention=timedelta(hours=1), clock=lambda: self.now)

    def accept(self, session_id="s1", key=None):
        return self.repository.accept(session_id, key or uuid4(), "fingerprint")

    def test_an_offer_nobody_answered_lapses_with_its_question(self):
        offer = interpretation(ADD_AMERICANO, reply_text=CONFIRM)
        turn = VoiceTurn(request=VoiceRequestCreate.model_validate(BODY), result=offer)
        self.repository.append_turn("s1", turn)
        self.repository.set_proposal("s1", offer.tool_calls)
        self.now += timedelta(minutes=1)
        self.assertEqual(self.repository.take_proposal("s1").tool_calls, offer.tool_calls, "answered in time")
        self.repository.set_proposal("s1", offer.tool_calls)
        self.now += timedelta(minutes=3)   # the customer left; the next person says "좋아요"
        self.assertIsNone(self.repository.take_proposal("s1"))
        self.assertEqual(self.repository.history("s1"), [], "the lapsed question leaves the context")
        self.assertTrue(self.repository.needs_reconfirm("s1"), "a reading against it is still not an order")

    def test_an_offer_or_a_mark_whose_turn_was_never_stored_goes_with_its_last_request(self):
        offer = interpretation(ADD_AMERICANO, reply_text=CONFIRM)
        self.accept("kept")
        self.repository.mark_reconfirm("kept")       # its request is still retained
        self.repository.mark_reconfirm("lost")       # no request, no turn: the store failed after marking
        self.repository.set_proposal("lost-offer", offer.tool_calls)
        self.accept("other")                         # any request prunes
        self.assertTrue(self.repository.needs_reconfirm("kept"))
        self.assertFalse(self.repository.needs_reconfirm("lost"))
        self.assertIsNone(self.repository.take_proposal("lost-offer"))
        self.now += timedelta(hours=2)
        self.accept("other")
        self.assertFalse(self.repository.needs_reconfirm("kept"), "gone with its request")

    def test_an_offer_lapses_just_after_two_minutes_not_before(self):
        offer = interpretation(ADD_AMERICANO, reply_text=CONFIRM)
        self.repository.set_proposal("s1", offer.tool_calls)
        self.now += timedelta(minutes=2)
        self.assertIsNotNone(self.repository.take_proposal("s1"), "two minutes exactly: still open")
        self.repository.set_proposal("s1", offer.tool_calls)
        self.now += timedelta(minutes=2, seconds=1)
        self.assertIsNone(self.repository.take_proposal("s1"))

    def test_only_an_unfinished_request_is_closed_as_failed(self):
        error = VoiceErrorResponse(code="ai_unavailable", detail="x")
        record, _ = self.accept()
        self.assertTrue(self.repository.fail_unfinished(record.request_id, "안내", error))
        self.assertEqual(self.repository.get("s1", record.request_id).status, "failed")
        done, _ = self.accept(session_id="s2")
        self.repository.update(done.request_id, "completed", tool_calls=interpretation(ADD_AMERICANO).tool_calls)
        self.assertFalse(self.repository.fail_unfinished(done.request_id, "안내", error))
        self.assertEqual(self.repository.get("s2", done.request_id).status, "completed")

    def test_old_requests_keys_and_idle_context_are_dropped(self):
        key = uuid4()
        record, _ = self.accept(key=key)
        self.repository.update(record.request_id, "completed",
                               tool_calls=interpretation(ADD_AMERICANO).tool_calls)
        self.repository.append_turn("s1", VoiceTurn(
            request=VoiceRequestCreate.model_validate(BODY), result=interpretation(ADD_AMERICANO)))

        self.now += timedelta(minutes=59)
        self.assertEqual(self.accept(key=key)[1], False)  # still a replay within retention
        self.assertEqual(len(self.repository.history("s1")), 1)

        self.now += timedelta(minutes=2)
        self.accept(session_id="s2")  # any request triggers cleanup
        self.assertIsNone(self.repository.get("s1", record.request_id))
        self.assertEqual(self.repository.history("s1"), [])
        self.assertEqual(self.accept(key=key)[1], True)  # the old key starts a new request

    def test_update_after_cleanup_is_ignored(self):
        record, _ = self.accept()
        self.now += timedelta(hours=2)
        self.accept(session_id="s2")
        self.repository.update(record.request_id, "completed")  # must not raise
        self.assertIsNone(self.repository.get("s1", record.request_id))

    def test_expired_key_in_completed_session_is_treated_as_new_request(self):
        key = uuid4()
        record, _ = self.repository.accept("s1", key, "fingerprint")
        self.now += timedelta(hours=1, seconds=1)
        with self.assertRaises(VoiceSessionCompleted):
            self.repository.accept("s1", key, "fingerprint", is_completed=lambda: True)
        self.assertIsNone(self.repository.get("s1", record.request_id))


class AcceptedCartTests(unittest.TestCase):
    """When a request was accepted and the cart quantity it was accepted on, kept for the judgment layer's 2-2 row
    (request_acceptances)."""

    def test_the_cart_is_read_once_for_a_new_request_and_listed_earliest_first(self):
        now = {"t": datetime(2026, 12, 3, 10, 0, tzinfo=timezone.utc)}
        repository = VoiceRepository(clock=lambda: now["t"])
        reads = []

        def cart(quantity):
            def read():
                reads.append(quantity)
                return quantity
            return read

        key = uuid4()
        first, _ = repository.accept("s1", key, "fingerprint", cart_items=cart(0))
        repository.update(first.request_id, "completed")
        self.assertFalse(repository.accept("s1", key, "fingerprint", cart_items=cart(5))[1], "a replay")
        now["t"] += timedelta(seconds=1)
        second, _ = repository.accept("s1", uuid4(), "fingerprint", cart_items=cart(1))
        repository.update(second.request_id, "completed")
        now["t"] += timedelta(seconds=1)
        third, _ = repository.accept("s1", uuid4(), "fingerprint")
        self.assertEqual(reads, [0, 1], "a replay reads nothing")
        self.assertEqual(list(repository.request_acceptances("s1").items()),
                         [(first.request_id, (first.accepted_at, 0)), (second.request_id, (second.accepted_at, 1)),
                          (third.request_id, (third.accepted_at, None))])
        self.assertEqual(repository.request_acceptances("s1", accepted_by=first.accepted_at),
                         {first.request_id: (first.accepted_at, 0)})
        self.assertEqual(repository.request_acceptances("s2"), {})


class ConfirmationTextTests(unittest.TestCase):
    def text(self, *tool_calls):
        from app.modules.voice.service import confirmation_text

        return confirmation_text(interpretation(*tool_calls, reply_text="?").tool_calls, MENU)

    def test_single_tool_inputs_read_naturally(self):
        self.assertEqual(self.text(call("add_cart_item", "americano", "iced", 2)), "아이스 아메리카노 2잔 담을까요?")
        self.assertEqual(self.text(call("add_cart_item", "sandwich", None, 1)), "에그 샌드위치 1개 담을까요?")
        self.assertEqual(self.text(call("update_cart_item", "americano", "hot", 3)), "따뜻한 아메리카노 3잔으로 바꿀까요?")
        self.assertEqual(self.text(call("remove_cart_item", "americano", "iced")), "아이스 아메리카노 뺄까요?")

    def test_counted_by_piece_takes_ro_and_a_name_too_long_to_show_is_not_confirmed(self):
        from app.modules.voice.service import confirmation_text

        self.assertEqual(self.text(call("update_cart_item", "sandwich", None, 3)), "에그 샌드위치 3개로 바꿀까요?")
        long_menu = [MenuItem(product_id="long", name="가" * 55, available=True, temperatures=[])]
        calls = interpretation(call("add_cart_item", "long", None, 1), reply_text="?").tool_calls
        self.assertIsNone(confirmation_text(calls, long_menu))

    def test_several_tool_inputs_are_listed_and_stay_short(self):
        self.assertEqual(
            self.text(call("add_cart_item", "americano", "iced", 2), call("remove_cart_item", "sandwich", None)),
            "아이스 아메리카노 2잔 담기, 에그 샌드위치 빼기, 이대로 할까요?",
        )
        # Items the customer cannot read back are never confirmed by a count.
        many = [call("add_cart_item", "americano", "iced", 1)] * 4
        self.assertIsNone(self.text(*many))


class AcceptanceWordsTests(unittest.TestCase):
    def test_yes_and_taking_words_accept_unless_something_turns_the_offer_down(self):
        from app.modules.voice.service import is_acceptance, is_rejection

        for text in ["네", "네 그걸로 주세요", "그걸로요", "그렇게 해 주세요", "응 맞아요", "네, 담아 주세요"]:
            with self.subTest(text=text):
                self.assertTrue(is_acceptance(text))
                self.assertFalse(is_rejection(text))
        for text in ["아니요 그거 말고요", "아뇨", "그거 말고 다른 거요", "취소해 주세요", "네 아니요",
                     "그대로 하면 안 돼요", "그대로 하지 마세요", "그렇게 하지 않을래요", "그걸로는 못 해요",
                     "괜찮아요 됐어요", "좋아요 근데 그만할래요"]:
            with self.subTest(text=text):
                self.assertFalse(is_acceptance(text))
                self.assertTrue(is_rejection(text))
        # Neither: not on the acceptance list, so an offer is read back, never run.
        for text in ["음 잠깐만요", "아이스 아메리카노 주세요", "얼마예요", "그대로 하면 좀 그런데요", "네 잔 더요",
                     "좋아요 근데 하나만요"]:
            with self.subTest(text=text):
                self.assertFalse(is_acceptance(text))
                self.assertFalse(is_rejection(text))


class RemovalIntentTests(unittest.TestCase):
    def test_removal_words_and_their_negations(self):
        from app.modules.voice.service import removal_intent

        for text, expected in [
            ("아이스 아메리카노 빼 주세요", "yes"), ("그거 취소해 주세요", "yes"), ("아메리카노 말고 라떼로요", "yes"),
            ("하나 더 빼 주세요", "yes"), ("빼지 말고 하나 더요", "no"), ("한 잔 줄여 주세요", "yes"),
            ("아이스 아메리카노 빼지 말아 주세요", "no"), ("빼지 마세요", "no"), ("취소하면 안 돼요", "no"),
            ("지우지 않을래요", "no"), ("한 잔 줄이지 마세요", "no"), ("빼지는 마세요", "no"), ("빼시면 안 돼요", "no"),
            ("취소는 하지 마세요", "no"), ("삭제 안 해도 돼요", "no"), ("빼면 좋겠는데 아니다", "no"),
            ("빼고 싶지 않아요", "no"), ("빼 주지 마세요", "no"), ("빼 주시면 안 돼요", "no"), ("빼고 싶어요", "yes"),
            ("빼 달라고 안 했어요", "no"), ("빼 달라는 게 아니에요", "no"), ("빼고 싶다고 한 적 없어요", "no"),
            ("취소해 주시면 안 돼요", "no"), ("삭제해 주시지 마세요", "no"), ("빼고 싶은 것은 아니에요", "no"),
            ("빼 주실래요", "yes"), ("빼 주시면 안 될까요", "yes"), ("빼면 어때요", "unclear"), ("빼는 게 좋을까요", "unclear"),
            ("아메리카노요", "unclear"), ("네", "unclear"), ("아이스 아메리카노 주세요", "unclear"),
            ("빼 줄래요", "yes"), ("빼 주시겠어요", "yes"), ("빼 주십시오", "yes"),
            ("빼 줄래요? 아 됐어요", "unclear"), ("빼 주시겠어요? 아 잠깐만요", "unclear"), ("빼 줘요 농담이에요", "unclear"),
            ("빼고 싶어요 근데 그냥 마실게요", "unclear"), ("안 빼요", "no"), ("안 취소해요", "no"), ("한 잔 안 빼도 돼요", "no"),
        ]:
            with self.subTest(text=text):
                self.assertEqual(removal_intent(text), expected)

    def test_removal_words_go_with_the_product_named_before_them(self):
        from app.modules.voice.service import removal_intents

        menu = [MenuItem(product_id="americano", name="아메리카노", available=True, temperatures=["iced", "hot"]),
                MenuItem(product_id="sandwich", name="에그 샌드위치", available=True, temperatures=[])]
        for text, expected in [
            ("아메리카노 빼지 말고 샌드위치 빼 주세요", {"americano": "no", "sandwich": "yes"}),
            ("아이스 아메리카노 빼 주세요 샌드위치는 빼지 마세요", {"americano": "yes", "sandwich": "no"}),
            ("아메리카노 빼고 샌드위치는 빼지 마세요", {"americano": "yes", "sandwich": "no"}),
            ("아메리카노 빼 주시면 안 될까요? 아니요 그대로 해 주세요", {"americano": "no"}),
            ("샌드위치 빼고 아메리카노는 두세요", {"sandwich": "yes"}),
            ("아메리카노 말고 샌드위치로요", {"americano": "yes"}),
            ("아메리카노 말고 샌드위치 빼 주세요", {"americano": "no", "sandwich": "yes"}),
            ("샌드위치 빼고 아이스 아메리카노 주세요", {"sandwich": "yes"}),
            ("아이스 아메리카노 안 빼요", {"americano": "no"}),
            ("그거 빼 줘", {None: "yes"}),
            ("아메리카노 한 잔 빼지 마세요", {"americano": "no"}),
        ]:
            with self.subTest(text=text):
                self.assertEqual(removal_intents(text, menu), expected)


class CartInstructionTests(unittest.TestCase):
    def test_whole_utterance_shapes(self):
        from app.modules.voice.service import is_cart_instruction

        for text in ["하나 더요", "한 잔 더 주세요", "두 잔으로 해 주세요", "그거 빼 줘", "하나 빼 주세요", "이거 두 개로요",
                     "한 잔 더 추가해 주세요", "하나 더 넣어 주세요", "하나 더 부탁해요", "같은 걸로 하나 더요", "아까 그거 하나 더요",
                     "하나 추가해 주세요"]:
            with self.subTest(text=text):
                self.assertTrue(is_cart_instruction(text))
        for text in ["샷 하나 추가해 주세요", "화면이 하나도 안 보여요", "이거 한 개에 얼마예요?", "하나만 물어볼게요",
                     "얼음 빼고 주세요", "포장 말고 먹고 갈게요", "카드 말고 현금으로 할게요", "글씨 더 크게 해 주세요", "네네", "",
                     "하나만요", "한 잔만요", "하나만 주세요", "두 잔이요", "세 잔이요", "그걸로 세 잔"]:
            with self.subTest(text=text):
                self.assertFalse(is_cart_instruction(text))


class SpokenIncrementTests(unittest.TestCase):
    def test_counts_before_더_are_read(self):
        from app.modules.voice.service import spoken_increment

        for text, expected in [
            ("하나 더요", 1), ("아메리카노 한 잔 더", 1), ("한 잔만 더요", 1), ("두 잔 더 주세요", 2),
            ("3개 더", 3), ("열 잔 더", 10), ("열아홉 잔 더요", 19), ("스무 잔 더", 20),
            ("하나 추가해 주세요", 1), ("두 개 넣어 주세요", 2), ("한 잔을 추가해 줘", 1),
        ]:
            with self.subTest(text=text):
                self.assertEqual(spoken_increment(text), expected)

    def test_하나도_before_a_negation_is_not_a_count(self):
        from app.modules.voice.service import spoken_mentions

        for text in ["화면이 하나도 안 보여요", "하나도 모르겠어요", "한 개도 없어요", "하나도 못 알아듣겠어요"]:
            with self.subTest(text=text):
                self.assertEqual(spoken_mentions(text, [])[0], [])
        self.assertEqual(spoken_mentions("하나도 더 주세요", [])[0], [(None, "more", 1)])

    def test_other_utterances_are_not_increments(self):
        from app.modules.voice.service import spoken_increment

        for text in ["네", "네 더 주세요", "더 주세요", "아이스 아메리카노 두 잔", "세 잔으로 바꿔 주세요",
                     "하나 더 빼 주세요", "따뜻한 거 더 주세요", "하나 더 줄여 주세요"]:
            with self.subTest(text=text):
                self.assertIsNone(spoken_increment(text))

    def test_removal_in_the_same_breath_is_left_alone(self):
        from app.modules.voice.service import match_spoken_details

        request = VoiceRequestCreate(text="샌드위치 하나 더요, 아메리카노는 빼 주세요", alternatives=[], screen_id="menu_list")
        result = interpretation(call("add_cart_item", "sandwich", None, 1), call("remove_cart_item", "americano", "iced"))
        self.assertIs(match_spoken_details(result, request, []), result)

    def test_counts_bind_to_the_product_named_before_them(self):
        from app.modules.voice.service import spoken_increments

        menu = [MenuItem(product_id="americano", name="아메리카노", available=True, temperatures=["iced", "hot"]),
                MenuItem(product_id="sandwich", name="에그 샌드위치", available=True, temperatures=[])]
        for text, expected in [
            ("아메리카노 하나 더, 샌드위치 두 개 더", [("americano", 1), ("sandwich", 2)]),
            ("아이스 아메리카노 하나 더, 샌드위치 빼 주세요", [("americano", 1)]),
            ("샌드위치 빼고 아메리카노 하나 더", [("americano", 1)]),
            ("아메리카노 두 잔이랑 샌드위치 하나 더", [("sandwich", 1)]),
            ("하나 더요", [(None, 1)]),
            ("하나 더 빼 주세요", []),
        ]:
            with self.subTest(text=text):
                self.assertEqual(spoken_increments(text, menu), expected)

    def test_counts_and_temperatures_are_read_with_their_kind_and_product(self):
        from app.modules.voice.service import spoken_mentions

        menu = [MenuItem(product_id="americano", name="아메리카노", available=True, temperatures=["iced", "hot"]),
                MenuItem(product_id="latte", name="카페 라떼", available=True, temperatures=["iced", "hot"])]
        for text, counts, temperatures in [
            ("아이스 아메리카노 한 잔 주세요", [("americano", "abs", 1)], [("americano", "iced")]),
            ("아메리카노 세 잔으로", [("americano", "to", 3)], []),
            ("아메리카노 세 잔", [("americano", "abs", 3)], []),
            ("아메리카노 한 잔을 빼 주세요", [("americano", "less", 1)], []),
            ("아메리카노 하나를 더 주세요", [("americano", "more", 1)], []),
            ("아메리카노 두 잔은 그대로", [("americano", "abs", 2)], []),
            ("아메리카노 하나 빼 주세요", [("americano", "less", 1)], []),
            ("하나 더 빼 주세요", [(None, "less", 1)], []),
            ("아메리카노 아이스로 바꿔 주세요", [], [("americano", "iced")]),
            ("따뜻한 걸로요", [], [(None, "hot")]),
            ("아이스 아메리카노 하나랑 따뜻한 카페라떼 하나",
             [("americano", "abs", 1), ("latte", "abs", 1)], [("americano", "iced"), ("latte", "hot")]),
            ("아메리카노 아이스로 하고 카페라떼 하나 주세요", [("latte", "abs", 1)], [("americano", "iced")]),
            ("카페 라떼 따뜻하게 하나랑 아이스로 아메리카노 하나 주세요",
             [("latte", "abs", 1), ("americano", "abs", 1)], [("latte", "hot"), ("americano", "iced")]),
            ("아이스로 해서 아메리카노랑 카페라떼 주세요", [], [(None, "iced")]),
            ("네", [], []),
        ]:
            with self.subTest(text=text):
                self.assertEqual(spoken_mentions(text, menu), (counts, temperatures))

    def test_counts_that_cannot_be_matched_to_the_tool_inputs_confirm_them_as_they_are(self):
        from app.modules.voice.service import match_spoken_details

        menu = [MenuItem(product_id="americano", name="아메리카노", available=True, temperatures=["iced", "hot"]),
                MenuItem(product_id="sandwich", name="에그 샌드위치", available=True, temperatures=[])]
        for text, tool_calls in [
            # The customer counted the sandwich too; the model left it out.
            ("아메리카노 하나 더, 샌드위치 두 개 더", [call("add_cart_item", "americano", "iced", 1)]),
            # One unnamed count, two additions: which one is "하나"?
            ("하나 더요", [call("add_cart_item", "americano", "iced", 1), call("add_cart_item", "sandwich", None, 1)]),
            # A temperature tied to nothing, two additions: which one is iced?
            ("아이스로 해서 아메리카노랑 샌드위치 주세요",
             [call("add_cart_item", "americano", "hot", 1), call("add_cart_item", "sandwich", None, 1)]),
            # Two temperatures for one product: which cup is which?
            ("아이스 아메리카노 하나랑 따뜻한 아메리카노 하나",
             [call("add_cart_item", "americano", "iced", 1), call("add_cart_item", "americano", "hot", 1)]),
            # A temperature tied to a product sold at no temperature.
            ("아이스 샌드위치 하나", [call("add_cart_item", "sandwich", None, 1)]),
        ]:
            with self.subTest(text=text):
                request = VoiceRequestCreate(text=text, alternatives=[], screen_id="menu_list")
                result = match_spoken_details(interpretation(*tool_calls), request, [], menu)
                self.assertEqual(result.status, "needs_confirmation")
                self.assertEqual(result.tool_calls, interpretation(*tool_calls).tool_calls)


class MissingTemperatureTests(unittest.TestCase):
    def test_sold_out_drink_without_temperature_is_still_rejected(self):
        from app.modules.voice.service import ask_for_missing_temperature, matches_menu

        menu = [MenuItem(product_id="americano", name="아메리카노", available=False,
                         temperatures=["iced", "hot"])]
        result = ask_for_missing_temperature(
            interpretation(call("add_cart_item", "americano", None, 1)), menu)
        self.assertEqual(result.status, "completed")
        self.assertFalse(matches_menu(result, menu))


class NamedProductTests(unittest.TestCase):
    LATTES = [
        MenuItem(product_id="latte", name="카페 라떼", available=True, temperatures=["iced", "hot"]),
        MenuItem(product_id="vanilla", name="바닐라 라떼", available=True, temperatures=["iced", "hot"]),
    ]

    def check(self, text, *tool_calls, history=()):
        from app.modules.voice.service import require_named_products

        request = VoiceRequestCreate(text=text, alternatives=[], screen_id="menu_list")
        return require_named_products(interpretation(*tool_calls), request, list(history), self.LATTES)

    def test_full_name_keeps_the_named_latte(self):
        result = self.check("따뜻한 바닐라 라떼 두 잔", call("add_cart_item", "vanilla", "hot", 2))
        self.assertEqual(result.status, "completed")

    def test_shared_word_does_not_let_another_latte_through(self):
        result = self.check("따뜻한 바닐라 라떼 두 잔", call("add_cart_item", "latte", "hot", 2))
        self.assertEqual(result.status, "needs_clarification")
        self.assertEqual(result.tool_calls, [])

    def test_only_a_shared_word_asks_which_one(self):
        result = self.check("따뜻한 라떼 두 잔", call("add_cart_item", "vanilla", "hot", 2))
        self.assertEqual(result.status, "needs_clarification")
        self.assertEqual(result.reply_text, "라떼 중 어떤 메뉴로 할까요?")

    def test_answer_to_a_question_about_that_latte_is_kept(self):
        question = VoiceTurn(
            request=VoiceRequestCreate(text="카페라떼 하나요", alternatives=[], screen_id="menu_list"),
            result=interpretation(reply_text="카페 라떼는 아이스, 따뜻한 것 중 무엇으로 할까요?"),
        )
        result = self.check("아이스로요", call("add_cart_item", "latte", "iced", 1), history=[question])
        self.assertEqual(result.status, "completed")


class ToolExecutionTests(unittest.TestCase):
    """The executor runs tool inputs through the real ordering service and repository."""

    def setUp(self):
        from app.modules.ordering.repository import OrderingRepository
        from app.modules.ordering.service import OrderingService
        from app.modules.voice.executor import OrderingCartExecutor

        self.repository = OrderingRepository()
        self.service = OrderingService(lambda session_id: True, self.repository)
        self.executor = OrderingCartExecutor(self.service, self.repository)

    def execute(self, *tool_calls, request_id="vr_1"):
        return self.executor.execute("s1", request_id, interpretation(*tool_calls).tool_calls)

    @staticmethod
    def lines(cart):
        return [(item.product_id, item.temperature, item.quantity) for item in cart.items]

    def test_cart_other_than_the_one_checked_runs_nothing(self):
        from app.modules.voice.executor import CartChanged
        from app.modules.voice.schemas import CartLine

        self.execute(call("add_cart_item", "americano", "iced", 5))
        checked = [CartLine(product_id="americano", temperature="iced", quantity=2)]
        with self.assertRaises(CartChanged) as raised:
            self.executor.execute("s1", "vr_2", interpretation(call("update_cart_item", "americano", "iced", 3)).tool_calls, checked)
        self.assertEqual(raised.exception.cart, [CartLine(product_id="americano", temperature="iced", quantity=5)])
        self.assertEqual(self.lines(self.service.cart("s1")), [("americano", "iced", 5)])
        # The same cart as checked runs as before.
        cart = self.executor.execute("s1", "vr_3", interpretation(call("update_cart_item", "americano", "iced", 3)).tool_calls,
                                     raised.exception.cart)
        self.assertEqual(self.lines(cart), [("americano", "iced", 3)])

    def test_applies_tool_inputs_in_spoken_order(self):
        cart = self.execute(
            call("add_cart_item", "americano", "iced", 2),
            call("update_cart_item", "americano", "iced", 3),
            call("add_cart_item", "sandwich", None, 1),
            call("remove_cart_item", "americano", "iced"),
        )
        self.assertEqual(self.lines(cart), [("sandwich", None, 1)])
        self.assertEqual(cart.version, 4)
        self.assertEqual(self.lines(self.service.cart("s1")), [("sandwich", None, 1)])

    def test_one_refused_tool_input_changes_nothing(self):
        from app.modules.voice.executor import ToolExecutionFailed

        self.execute(call("add_cart_item", "americano", "iced", 1))
        before = self.service.cart("s1")
        with self.assertRaises(ToolExecutionFailed) as raised:
            self.execute(call("add_cart_item", "latte", "hot", 1),
                         call("remove_cart_item", "cake", None), request_id="vr_2")
        self.assertEqual(raised.exception.error.code, "cart_item_not_found")
        self.assertTrue(raised.exception.reply_text)
        self.assertEqual(self.service.cart("s1"), before)
        self.assertFalse([key for _, key in self.repository.replays if key.startswith("voice:vr_2")])

    def test_quantity_limit_and_completed_session_are_reported(self):
        from app.modules.ordering.schemas import OrderRequest
        from app.modules.voice.executor import ToolExecutionFailed

        self.execute(call("add_cart_item", "americano", "iced", 19))
        with self.assertRaises(ToolExecutionFailed) as raised:
            self.execute(call("add_cart_item", "americano", "iced", 2), request_id="vr_2")
        self.assertEqual(raised.exception.error.code, "quantity_limit_exceeded")
        self.service.create_order("s1", "order-key", OrderRequest(expected_version=1))
        with self.assertRaises(ToolExecutionFailed) as raised:
            self.execute(call("add_cart_item", "americano", "iced", 1), request_id="vr_3")
        self.assertEqual(raised.exception.error.code, "session_expired")


class PromptVersionTests(unittest.TestCase):
    def test_current_prompt_explains_every_status(self):
        from app.modules.voice import interpreter

        self.assertEqual(interpreter.PROMPT_VERSION, "interpret_v4")
        prompt = interpreter._PROMPT_PATH.read_text(encoding="utf-8")
        for status in ("completed", "needs_confirmation", "needs_clarification", "ignored"):
            self.assertIn(f"- {status}:", prompt)

    def test_current_prompt_reads_more_against_the_cart(self):
        from app.modules.voice import interpreter

        prompt = interpreter._PROMPT_PATH.read_text(encoding="utf-8")
        self.assertIn("- cart:", prompt)
        self.assertIn("더 담을 개수만 넣는다", prompt)
        self.assertIn("quantity 3이 아니다", prompt)
        self.assertIn("cart에 없는 상품을 바꾸거나 빼 달라고 하면", prompt)


    def test_current_prompt_asks_temperature_and_does_not_invent_answers(self):
        from app.modules.voice import interpreter

        prompt = interpreter._PROMPT_PATH.read_text(encoding="utf-8")
        self.assertIn("temperature를 null로 두지 않는다", prompt)
        self.assertIn("상품을 지어내지 않는다", prompt)


class MenuFromProductsTests(unittest.TestCase):
    def test_ordering_catalog_becomes_interpreter_menu(self):
        from app.modules.ordering.catalog import PRODUCTS
        from app.modules.voice.service import menu_from_products

        menu = menu_from_products(PRODUCTS)
        self.assertEqual(len(menu), len(PRODUCTS))
        americano = next(item for item in menu if item.product_id == "americano")
        self.assertEqual(americano, MENU[0])
        sandwich = next(item for item in menu if item.product_id == "sandwich")
        self.assertEqual(sandwich.temperatures, [])


class DefaultWiringTests(unittest.TestCase):
    def request_status(self, client):
        session_id = client.post("/api/v1/sessions").json()["session_id"]
        base = f"/api/v1/sessions/{session_id}/voice/requests"
        request_id = client.post(
            base, json=BODY, headers={"Idempotency-Key": str(uuid4())}
        ).json()["request_id"]
        return client.get(f"{base}/{request_id}").json()

    def test_empty_menu_skips_the_interpreter(self):
        interpreter = FakeInterpreter()
        with patch("app.main.build_voice_interpreter", return_value=interpreter),                 patch("app.main.PRODUCTS", ()):
            app = create_app(Settings(_env_file=None, openai_api_key=None))
            with TestClient(app) as client:
                body = self.request_status(client)
        self.assertEqual(interpreter.calls, 0)
        self.assertEqual(body["status"], "failed")
        self.assertEqual(body["error"]["code"], "ai_unavailable")
        self.assertIn("메뉴", body["error"]["detail"])

    def test_app_without_key_uses_stub_question(self):
        app = create_app(Settings(_env_file=None, openai_api_key=None))
        with TestClient(app) as client:
            self.assertIsInstance(
                client.app.state.voice_service._interpreter, StubVoiceInterpreter
            )
            body = self.request_status(client)
        self.assertEqual(body["status"], "needs_clarification")
        self.assertEqual(body["tool_calls"], [])


    def test_no_key_on_a_server_set_up_for_real_use_fails_instead_of_the_development_sentence(self):
        app = create_app(Settings(_env_file=None, openai_api_key=None, voice_execute_tools=True))
        with TestClient(app) as client:
            body = self.request_status(client)
        self.assertEqual((body["status"], body["error"]["code"]), ("failed", "ai_unavailable"))
        self.assertNotIn("개발용", body["reply_text"])

    def test_the_store_is_read_off_the_event_loop(self):
        seen = []

        def menu(products):
            try:
                asyncio.get_running_loop()
                seen.append("event loop")
            except RuntimeError:
                seen.append("worker thread")
            return MENU

        interpreter = FakeInterpreter()
        with patch("app.main.build_voice_interpreter", return_value=interpreter), patch("app.main.menu_from_products", menu):
            app = create_app(Settings(_env_file=None, openai_api_key=None))
            with TestClient(app) as client:
                self.assertEqual(self.request_status(client)["status"], "completed")
        self.assertEqual(seen, ["worker thread"])

    def test_screen_id_is_bounded(self):
        app = create_app(Settings(_env_file=None, openai_api_key=None))
        with TestClient(app) as client:
            session_id = client.post("/api/v1/sessions").json()["session_id"]
            for screen_id in ("", "m" * 65):
                response = client.post(f"/api/v1/sessions/{session_id}/voice/requests",
                                       json={**BODY, "screen_id": screen_id}, headers={"Idempotency-Key": str(uuid4())})
                self.assertEqual(response.status_code, 422, len(screen_id))


def openai_response(content):
    return httpx.Response(200, json={"choices": [{"message": {"content": content}}]})


def openai_output(**fields):
    output = {"status": "completed", "tool_calls": [ADD_AMERICANO], "reply_text": None, **fields}
    return lambda request: openai_response(json.dumps(output, ensure_ascii=False))


class OpenAiInterpreterTests(unittest.IsolatedAsyncioTestCase):
    async def interpret(self, handler, timeout=1.0, history=()):
        async with httpx.AsyncClient(
            base_url="https://api.openai.com/v1", transport=httpx.MockTransport(handler)
        ) as http:
            interpreter = OpenAiVoiceInterpreter(OpenAiClient(http, "test-model", timeout))
            return await interpreter.interpret(
                VoiceRequestCreate.model_validate(BODY), MENU, list(history)
            )

    async def test_sends_menu_and_parses_tool_calls(self):
        seen = {}

        def handler(request):
            seen["path"] = request.url.path
            seen["payload"] = json.loads(request.content)
            return openai_output()(request)

        result = await self.interpret(handler)
        self.assertEqual(result.model_dump()["tool_calls"], [ADD_AMERICANO])
        self.assertEqual(seen["path"], "/v1/chat/completions")
        payload = seen["payload"]
        self.assertEqual(payload["model"], "test-model")
        self.assertEqual(payload["response_format"]["type"], "json_schema")
        self.assertTrue(payload["response_format"]["json_schema"]["strict"])
        user = json.loads(payload["messages"][-1]["content"])
        self.assertEqual(set(user), {"text", "alternatives", "screen_id", "menu", "cart"})
        self.assertEqual(user["cart"], [])
        self.assertEqual([item["product_id"] for item in user["menu"]],
                         ["americano", "sandwich", "latte"])

    async def test_reply_text_slips_that_do_not_touch_the_order_are_mended(self):
        long = "가" * 61
        for fields, expected in (
            ({"reply_text": "담았어요"}, ("needs_confirmation", "?")),                            # says and runs at once: confirm
            ({"status": "needs_confirmation", "reply_text": long}, ("needs_confirmation", "?")),   # rebuilt by the service
            ({"status": "needs_confirmation", "reply_text": ""}, ("needs_confirmation", "?")),
            ({"status": "needs_clarification", "tool_calls": [], "reply_text": long}, ("needs_clarification", ASK_MENU_REPLY)),
            ({"status": "needs_clarification", "tool_calls": [], "reply_text": None}, ("needs_clarification", ASK_MENU_REPLY)),
        ):
            with self.subTest(fields=fields):
                result = await self.interpret(openai_output(**fields))
                self.assertEqual((result.status, result.reply_text), expected)
        # What would run is still checked: these stay unusable.
        for fields in ({"tool_calls": []}, {"status": "needs_clarification", "reply_text": "어떤 걸로 할까요?"},
                       {"tool_calls": [ADD_AMERICANO] * 11}, {"tool_calls": [call("add_cart_item", "americano", "iced", 0)]}):
            with self.subTest(fields=fields):
                self.assertIsNone(await self.interpret(openai_output(**fields)))

    async def test_previous_turns_are_sent_in_order(self):
        seen = {}

        def handler(request):
            seen["messages"] = json.loads(request.content)["messages"]
            return openai_output()(request)

        proposal = interpretation(ADD_AMERICANO, reply_text=CONFIRM)
        turn = VoiceTurn(
            request=VoiceRequestCreate.model_validate({**BODY, "text": "아아 두 개"}),
            result=proposal,
        )
        await self.interpret(handler, history=[turn])
        messages = seen["messages"]
        self.assertEqual([m["role"] for m in messages], ["system", "user", "assistant", "user"])
        previous = json.loads(messages[1]["content"])
        self.assertEqual(previous["text"], "아아 두 개")
        self.assertNotIn("menu", previous)
        self.assertEqual(json.loads(messages[2]["content"])["status"], "needs_confirmation")
        self.assertIn("menu", json.loads(messages[3]["content"]))

    async def test_confirmation_output_is_parsed(self):
        result = await self.interpret(
            openai_output(status="needs_confirmation", reply_text=CONFIRM)
        )
        self.assertEqual(result.status, "needs_confirmation")
        self.assertEqual(result.reply_text, CONFIRM)

    async def test_ignored_output_is_parsed(self):
        result = await self.interpret(openai_output(status="ignored", tool_calls=[]))
        self.assertEqual((result.status, result.tool_calls, result.reply_text), ("ignored", [], None))

    async def test_failures_return_none(self):
        async def slow(request):
            await asyncio.sleep(1)
            return openai_response("{}")

        def offline(request):
            raise httpx.ConnectError("offline", request=request)

        handlers = [
            lambda r: httpx.Response(500),
            offline,
            lambda r: openai_response("not json"),
            lambda r: openai_response("[]"),
            lambda r: httpx.Response(200, json={"choices": []}),
            openai_output(status="ready"),
            openai_output(tool_calls=[]),                       # completed without calls
            openai_output(status="needs_clarification"),        # a question with tool inputs
            openai_output(status="needs_confirmation", tool_calls=[], reply_text="담을까요?"),
            openai_output(status="ignored"),                    # ignored with calls
            openai_output(status="ignored", tool_calls=[], reply_text="네?"),  # ignored with text
            openai_output(tool_calls=[{**ADD_AMERICANO, "tool": "pay"}]),
            openai_output(tool_calls=[call("add_cart_item", "americano", "iced", 21)]),
            openai_output(tool_calls=[call("update_cart_item", "americano", "iced", 0)]),
            openai_output(tool_calls=[{"tool": "add_cart_item", "arguments": {
                **ADD_AMERICANO["arguments"], "item_id": "x"}}]),
        ]
        for handler in handlers:
            self.assertIsNone(await self.interpret(handler))
        self.assertIsNone(await self.interpret(slow, timeout=0.05))


if __name__ == "__main__":
    unittest.main()
