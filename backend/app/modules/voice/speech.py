"""Reads the kiosk's spoken replies with OpenAI speech synthesis.

The screen falls back to the browser voice on any error, so every failure here is a plain
503 (speech_unavailable). Sentences repeat across customers ("주문하시겠어요?"), so recent
audio is kept in a small in-memory cache: a repeat is free and plays at once.
"""

import time
from collections import OrderedDict, deque
from collections.abc import Callable
from typing import Protocol

from app.modules.voice.exceptions import SpeechRateLimited, SpeechUnavailable, VoiceSessionNotFound

# Tone only. OpenAI's usage policy asks that listeners are told the voice is AI-generated;
# the order screen says so beside the voice-mode control.
INSTRUCTIONS = (
    "Speak Korean as a calm, friendly kiosk guide for older customers. "
    "Speak a little slowly and clearly. Read numbers, quantities and prices exactly as written."
)
CACHE_SIZE = 64
# Per session. A spoken reply is at most a few per minute; this only stops runaway loops.
RATE_LIMIT = 30
RATE_WINDOW_S = 60.0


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

    @property
    def available(self) -> bool:
        return self._client is not None

    def _admit(self, session_id: str) -> None:
        now = self._clock()
        for key in [key for key, calls in self._calls.items() if not calls or now - calls[-1] >= RATE_WINDOW_S]:
            del self._calls[key]
        calls = self._calls.setdefault(session_id, deque())
        while calls and now - calls[0] >= RATE_WINDOW_S:
            calls.popleft()
        if len(calls) >= RATE_LIMIT:
            raise SpeechRateLimited()
        calls.append(now)

    async def synthesize(self, session_id: str, text: str) -> bytes:
        """MP3 audio for text. Completed sessions still read (the order number after ordering)."""
        if not self._session_exists(session_id):
            raise VoiceSessionNotFound()
        if self._client is None:
            raise SpeechUnavailable()
        self._admit(session_id)
        cached = self._cache.get(text)
        if cached is not None:
            self._cache.move_to_end(text)
            return cached
        audio = await self._client.speech(
            text, self._model, self._voice, INSTRUCTIONS, self._timeout_seconds
        )
        if audio is None:
            raise SpeechUnavailable()
        self._cache[text] = audio
        if len(self._cache) > CACHE_SIZE:
            self._cache.popitem(last=False)
        return audio
