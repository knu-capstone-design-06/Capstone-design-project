import asyncio
import json
import unittest

import httpx
from fastapi.testclient import TestClient

from app.common.config.settings import Settings
from app.infrastructure.external.openai_client import OpenAiClient
from app.main import create_app
from app.modules.voice.speech import GLOBAL_LIMIT, RATE_LIMIT, RATE_WINDOW_S, VoiceSpeechService

AUDIO = b"ID3fake-mp3"


class FakeSpeechClient:
    def __init__(self, audio=AUDIO):
        self.audio = audio
        self.calls = []

    async def speech(self, text, model, voice, instructions, timeout_seconds):
        self.calls.append((text, model, voice, timeout_seconds))
        return self.audio


class SpeechApiTests(unittest.TestCase):
    def setUp(self):
        app = create_app(Settings(_env_file=None, openai_api_key=None))
        self.client = self.enterContext(TestClient(app))
        self.app = app
        self.session_id = self.client.post("/api/v1/sessions").json()["session_id"]

    def use(self, client):
        exists = self.app.state.voice_speech._session_exists
        self.app.state.voice_speech = VoiceSpeechService(exists, client, "gpt-4o-mini-tts", "marin", 8.0)

    def speak(self, body, session_id=None):
        return self.client.post(f"/api/v1/sessions/{session_id or self.session_id}/voice/speech", json=body)

    def test_off_by_default_answers_speech_disabled(self):
        response = self.speak({"text": "주문하시겠어요?"})
        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.json(), {"code": "speech_disabled", "detail": "서버 음성 안내가 꺼져 있습니다."})

    def test_returns_mp3_audio_of_the_trimmed_text(self):
        fake = FakeSpeechClient()
        self.use(fake)
        response = self.speak({"text": "  아메리카노 2잔, 12,500원입니다.  "})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["content-type"], "audio/mpeg")
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertEqual(response.content, AUDIO)
        self.assertEqual(fake.calls, [("아메리카노 2잔, 12,500원입니다.", "gpt-4o-mini-tts", "marin", 8.0)])

    def test_unknown_session_is_not_found_before_any_call(self):
        fake = FakeSpeechClient()
        self.use(fake)
        response = self.speak({"text": "안녕하세요"}, session_id="no-such-session")
        self.assertEqual(response.status_code, 404)
        self.assertEqual(response.json()["code"], "session_not_found")
        self.assertEqual(fake.calls, [])

    def test_invalid_bodies_are_rejected_without_a_call(self):
        fake = FakeSpeechClient()
        self.use(fake)
        for body in ({"text": "   "}, {"text": ""}, {"text": "가" * 201}, {"text": "네", "voice": "x"}, {}):
            with self.subTest(body=body):
                response = self.speak(body)
                self.assertEqual(response.status_code, 422)
                self.assertEqual(response.json()["code"], "invalid_request")
        self.assertEqual(fake.calls, [])

    def test_failed_synthesis_is_unavailable_and_not_cached(self):
        fake = FakeSpeechClient(audio=None)
        self.use(fake)
        failed = self.speak({"text": "다시 말씀해 주세요."})
        self.assertEqual((failed.status_code, failed.json()["code"]), (503, "speech_unavailable"))
        fake.audio = AUDIO
        self.assertEqual(self.speak({"text": "다시 말씀해 주세요."}).status_code, 200)
        self.assertEqual(len(fake.calls), 2)

    def test_the_new_error_codes_are_in_the_generated_schema(self):
        codes = self.app.openapi()["components"]["schemas"]["VoiceErrorResponse"]["properties"]["code"]["enum"]
        for code in ("rate_limited", "speech_unavailable", "speech_disabled"):
            self.assertIn(code, codes)

    def test_default_deadline_is_shorter_than_the_screen_wait(self):
        self.assertLess(Settings.model_fields["openai_tts_timeout_seconds"].default, 5.0)


class SpeechServiceTests(unittest.TestCase):
    def setUp(self):
        self.now = 0.0
        self.fake = FakeSpeechClient()
        self.service = VoiceSpeechService(lambda _: True, self.fake, "m", "v", 8.0, clock=lambda: self.now)

    def run_sync(self, session_id, text):
        return asyncio.run(self.service.synthesize(session_id, text))

    def test_repeated_sentences_come_from_the_cache(self):
        self.assertEqual(self.run_sync("s1", "주문하시겠어요?"), AUDIO)
        self.assertEqual(self.run_sync("s2", "주문하시겠어요?"), AUDIO)
        self.assertEqual(len(self.fake.calls), 1)

    def test_a_session_is_limited_per_window_and_recovers(self):
        for i in range(RATE_LIMIT):
            self.run_sync("s1", f"문장 {i}")
        with self.assertRaises(Exception) as caught:
            self.run_sync("s1", "하나 더")
        self.assertEqual(caught.exception.code, "rate_limited")
        self.run_sync("s2", "다른 세션은 따로 셉니다")
        self.now += RATE_WINDOW_S
        self.assertEqual(self.run_sync("s1", "하나 더"), AUDIO)

    def test_disabled_without_a_client(self):
        service = VoiceSpeechService(lambda _: True, None, "m", "v", 8.0)
        self.assertFalse(service.available)
        with self.assertRaises(Exception) as caught:
            asyncio.run(service.synthesize("s1", "안녕하세요"))
        self.assertEqual(caught.exception.code, "speech_disabled")

    def test_all_sessions_share_one_overall_limit(self):
        for i in range(GLOBAL_LIMIT):
            self.run_sync(f"s{i}", f"문장 {i}")
        with self.assertRaises(Exception) as caught:
            self.run_sync("new-session", "새 세션도 막힘")
        self.assertEqual(caught.exception.code, "rate_limited")

    def test_session_check_runs_off_the_event_loop_and_outages_are_unavailable(self):
        import threading
        seen = []

        def exists(_):
            seen.append(threading.current_thread() is threading.main_thread())
            return True

        service = VoiceSpeechService(exists, self.fake, "m", "v", 8.0)
        asyncio.run(service.synthesize("s1", "안녕하세요"))
        self.assertEqual(seen, [False])

        def broken(_):
            raise OSError("database down")

        service = VoiceSpeechService(broken, self.fake, "m", "v", 8.0)
        with self.assertRaises(Exception) as caught:
            asyncio.run(service.synthesize("s1", "안녕하세요"))
        self.assertEqual(caught.exception.code, "speech_unavailable")


class SharedCallTests(unittest.IsolatedAsyncioTestCase):
    """Requests for a sentence that is still being synthesized share the one call."""

    def make(self):
        release = asyncio.Event()
        calls = []
        checks = []
        outcome = {"audio": AUDIO}

        def exists(session_id):
            checks.append(session_id)
            return True

        class Held:
            async def speech(self, text, model, voice, instructions, timeout_seconds):
                calls.append(text)
                await release.wait()
                return outcome["audio"]

        self.checks = checks
        return VoiceSpeechService(exists, Held(), "m", "v", 4.0), release, calls, outcome

    async def both_waiting(self, calls):
        """Waits until both requests passed the threaded session check and joined the one held call."""
        for _ in range(500):
            if len(self.checks) == 2 and len(calls) == 1:
                await asyncio.sleep(0)
                return
            await asyncio.sleep(0.01)
        self.fail("requests did not reach the shared call")

    async def test_concurrent_requests_for_one_sentence_make_one_call(self):
        service, release, calls, _ = self.make()
        first = asyncio.create_task(service.synthesize("s1", "주문하시겠어요?"))
        second = asyncio.create_task(service.synthesize("s2", "주문하시겠어요?"))
        await self.both_waiting(calls)
        release.set()
        self.assertEqual(await asyncio.gather(first, second), [AUDIO, AUDIO])
        self.assertEqual(calls, ["주문하시겠어요?"])
        self.assertEqual(await service.synthesize("s3", "주문하시겠어요?"), AUDIO)
        self.assertEqual(len(calls), 1)

    async def test_a_failed_shared_call_is_retried_by_the_next_request(self):
        service, release, calls, outcome = self.make()
        outcome["audio"] = None
        first = asyncio.create_task(service.synthesize("s1", "안녕하세요"))
        second = asyncio.create_task(service.synthesize("s2", "안녕하세요"))
        await self.both_waiting(calls)
        release.set()
        for result in await asyncio.gather(first, second, return_exceptions=True):
            self.assertEqual(result.code, "speech_unavailable")
        outcome["audio"] = AUDIO
        self.assertEqual(await service.synthesize("s1", "안녕하세요"), AUDIO)
        self.assertEqual(len(calls), 2)

    async def test_a_caller_that_goes_away_does_not_cancel_the_others(self):
        service, release, calls, _ = self.make()
        leaving = asyncio.create_task(service.synthesize("s1", "안녕하세요"))
        staying = asyncio.create_task(service.synthesize("s2", "안녕하세요"))
        await self.both_waiting(calls)
        leaving.cancel()
        release.set()
        self.assertEqual(await staying, AUDIO)
        self.assertEqual(len(calls), 1)


class OpenAiSpeechTests(unittest.TestCase):
    def call(self, handler):
        async def run():
            async with httpx.AsyncClient(base_url="https://api.openai.com/v1", transport=httpx.MockTransport(handler)) as http:
                return await OpenAiClient(http, "gpt-4o-mini").speech("네, 담았어요.", "gpt-4o-mini-tts", "marin", "calm", 2.0)
        return asyncio.run(run())

    def test_posts_the_speech_request_and_returns_the_audio(self):
        seen = {}

        def handler(request):
            seen["path"] = request.url.path
            seen["body"] = json.loads(request.content)
            return httpx.Response(200, content=AUDIO, headers={"content-type": "audio/mpeg"})

        self.assertEqual(self.call(handler), AUDIO)
        self.assertEqual(seen["path"], "/v1/audio/speech")
        self.assertEqual(seen["body"], {
            "model": "gpt-4o-mini-tts", "voice": "marin", "input": "네, 담았어요.",
            "instructions": "calm", "response_format": "mp3",
        })

    def test_http_errors_and_empty_audio_are_none(self):
        for response in (httpx.Response(500), httpx.Response(429), httpx.Response(200, content=b"")):
            with self.subTest(status=response.status_code):
                with self.assertLogs("app.infrastructure.external.openai_client", "WARNING"):
                    self.assertIsNone(self.call(lambda request, r=response: r))


if __name__ == "__main__":
    unittest.main()
