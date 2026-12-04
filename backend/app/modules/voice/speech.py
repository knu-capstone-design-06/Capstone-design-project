"""Reads the kiosk's spoken replies with OpenAI speech synthesis.

The screen falls back to the browser voice on any error. A switched-off server answers 503
speech_disabled (the screen stops asking for a while); a failure that may pass answers 503
speech_unavailable (the next sentence asks again). Sentences repeat across customers
("주문하시겠어요?"), so recent audio is kept in a small in-memory cache: a repeat is free and
plays at once. Requests for a sentence that is already being synthesized share that one call.
Nothing is written to the database, disk or logs; the text and audio live only in this cache.
"""

import asyncio
import time
from collections import OrderedDict, deque
from collections.abc import Callable
from typing import Protocol

from starlette.concurrency import run_in_threadpool

from app.modules.voice.exceptions import (
    SpeechDisabled, SpeechRateLimited, SpeechUnavailable, VoiceSessionNotFound,
)

# Tone only. OpenAI's usage policy asks that listeners are told the voice is AI-generated;
# the order screen says so beside the voice-mode control.
INSTRUCTIONS = (
    "Speak Korean as a calm, friendly kiosk guide for older customers. "
    "Speak a little slowly and clearly. Read numbers, quantities and prices exactly as written."
)
# Keeps the repeated prompts (greetings, confirmations); a few MB of MP3 at most.
CACHE_SIZE = 64
# Per session. A spoken reply is at most a few per minute; this only stops runaway loops.
RATE_LIMIT = 30
RATE_WINDOW_S = 60.0
# All sessions together, so new sessions cannot add paid calls without bound (cache hits cost nothing but still count).
GLOBAL_LIMIT = 120
GLOBAL_KEY = ""


class SpeechClient(Protocol):
    async def speech(
        self, text: str, model: str, voice: str, instructions: str, timeout_seconds: float
    ) -> bytes | None: ...


class VoiceSpeechService:
    def __init__(
        self,
        session_exists: Callable[[str], bool],
        client: SpeechClient | None,
        model: str,
        voice: str,
        timeout_seconds: float,
        clock: Callable[[], float] = time.monotonic,
    ):
        self._session_exists = session_exists
        self._client = client
        self._model = model
        self._voice = voice
        self._timeout_seconds = timeout_seconds
        self._clock = clock
        self._cache: OrderedDict[str, bytes] = OrderedDict()
        self._calls: dict[str, deque[float]] = {}
        self._pending: dict[str, asyncio.Task[bytes | None]] = {}

    @property
    def available(self) -> bool:
        return self._client is not None

    def _admit(self, session_id: str) -> None:
        now = self._clock()
        for key in [key for key, calls in self._calls.items() if not calls or now - calls[-1] >= RATE_WINDOW_S]:
            del self._calls[key]
        session_calls = self._calls.setdefault(session_id, deque())
        all_calls = self._calls.setdefault(GLOBAL_KEY, deque())
        for calls in (session_calls, all_calls):
            while calls and now - calls[0] >= RATE_WINDOW_S:
                calls.popleft()
        if len(session_calls) >= RATE_LIMIT or len(all_calls) >= GLOBAL_LIMIT:
            raise SpeechRateLimited()
        session_calls.append(now)
        all_calls.append(now)

    async def synthesize(self, session_id: str, text: str) -> bytes:
        """MP3 audio for text. A completed session still reads (a sentence spoken after ordering)."""
        if self._client is None:
            raise SpeechDisabled()
        try:
            # The database session check is blocking I/O: keep it off the event loop.
            exists = await run_in_threadpool(self._session_exists, session_id)
        except Exception:
            raise SpeechUnavailable() from None
        if not exists:
            raise VoiceSessionNotFound()
        self._admit(session_id)
        cached = self._cache.get(text)
        if cached is not None:
            self._cache.move_to_end(text)
            return cached
        task = self._pending.get(text)
        if task is None:
            task = asyncio.create_task(self._fetch(text))
            self._pending[text] = task
            task.add_done_callback(lambda done, text=text: self._settle(text, done))
        # A caller that goes away (closed connection) must not cancel the call others wait on.
        audio = await asyncio.shield(task)
        if audio is None:
            raise SpeechUnavailable()
        return audio

    async def _fetch(self, text: str) -> bytes | None:
        return await self._client.speech(
            text, self._model, self._voice, INSTRUCTIONS, self._timeout_seconds
        )

    def _settle(self, text: str, task: asyncio.Task[bytes | None]) -> None:
        """Ends the shared call: success fills the cache, failure leaves the next request to retry."""
        if self._pending.get(text) is task:
            del self._pending[text]
        if task.cancelled() or task.exception() is not None:
            return
        audio = task.result()
        if audio is None:
            return
        self._cache[text] = audio
        if len(self._cache) > CACHE_SIZE:
            self._cache.popitem(last=False)
