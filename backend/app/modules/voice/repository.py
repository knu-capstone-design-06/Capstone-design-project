from collections import deque
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from threading import Lock
from uuid import UUID, uuid4

from app.modules.voice.exceptions import (
    IdempotencyKeyReused, RequestInProgress, VoiceSessionCompleted,
)
from app.modules.voice.schemas import (
    CartLine, ToolCall, VoiceAction, VoiceErrorResponse, VoiceRequestStatus, VoiceStatus, VoiceTurn,
)

ACTIVE_STATUSES = {"accepted", "processing"}


@dataclass
class Proposal:
    """An offer read back to the customer, with the cart its tool inputs were checked against."""

    tool_calls: list[ToolCall]
    cart: list[CartLine] = field(default_factory=list)
    made_at: datetime | None = None


# Proposed value: recent exchanges per session passed to the interpreter as context.
HISTORY_TURNS = 10
# Proposed value: requests, idempotency keys and idle session context are dropped after this.
RETENTION = timedelta(hours=1)
# Proposed value: an offer nobody answered lapses after this. Nothing ends a session when a customer
# walks away, so without it the next person's "좋아요" would add the last customer's offer.
PROPOSAL_TTL = timedelta(minutes=2)
# The kiosk's questions: the last turn of the context with one of these reads as still open.
QUESTION_STATUSES = ("needs_confirmation", "needs_clarification")


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


@dataclass
class VoiceRecord:
    request_id: str
    session_id: str
    fingerprint: str
    accepted_at: datetime
    status: VoiceStatus = "accepted"
    reply_text: str | None = None
    tool_calls: list[ToolCall] = field(default_factory=list)
    actions: list[VoiceAction] = field(default_factory=list)
    error: VoiceErrorResponse | None = None
    # The total quantity in the session's cart when the request was accepted, before its own result could change it
    # (read for the judgment layer's 2-2 row); None when the request was accepted without it.
    cart_items: int | None = None

    def to_status(self) -> VoiceRequestStatus:
        return VoiceRequestStatus(
            request_id=self.request_id, status=self.status, reply_text=self.reply_text,
            tool_calls=list(self.tool_calls), actions=list(self.actions), error=self.error,
        )


class VoiceRepository:
    """Process-local voice request storage, reset on application restart.

    Request records keep a fingerprint only. Recognized text is kept solely in the
    per-session context (last HISTORY_TURNS exchanges) and is never logged.
    Everything older than the retention period is dropped on the next request.
    """

    def __init__(
        self, retention: timedelta = RETENTION, clock: Callable[[], datetime] = utc_now
    ):
        self._records: dict[str, VoiceRecord] = {}
        self._keys: dict[tuple[str, UUID], str] = {}
        self._history: dict[str, deque[VoiceTurn]] = {}
        # A needs_confirmation proposal waiting for the very next utterance of its session.
        self._proposals: dict[str, Proposal] = {}
        # Sessions whose next completed reading must be confirmed again: a proposal is
        # open or has just lapsed, so an answer read against the context is not an order.
        self._reconfirm: set[str] = set()
        self._last_turn_at: dict[str, datetime] = {}
        self._retention = retention
        self._clock = clock
        self._lock = Lock()

    def _prune(self, now: datetime) -> None:
        cutoff = now - self._retention
        expired = {rid for rid, r in self._records.items() if r.accepted_at < cutoff}
        for rid in expired:
            del self._records[rid]
        self._keys = {k: rid for k, rid in self._keys.items() if rid not in expired}
        for session_id in [s for s, at in self._last_turn_at.items() if at < cutoff]:
            del self._last_turn_at[session_id]
            self._history.pop(session_id, None)
            self._proposals.pop(session_id, None)
            self._reconfirm.discard(session_id)
        # An offer or a reconfirm mark whose turn was never stored (the store failed) has no turn time:
        # it goes once the session has no request left either.
        active = {r.session_id for r in self._records.values()}
        for session_id in (set(self._proposals) | self._reconfirm) - set(self._last_turn_at) - active:
            self._proposals.pop(session_id, None)
            self._reconfirm.discard(session_id)

    def accept(
        self, session_id: str, key: UUID, fingerprint: str,
        is_completed: Callable[[], bool] | None = None,
        cart_items: Callable[[], int] | None = None,
    ) -> tuple[VoiceRecord, bool]:
        """Return (record, created). Replays with the same key do not create a request.

        cart_items, when given, is read once for a request that is created and kept on its record."""
        with self._lock:
            now = self._clock()
            self._prune(now)
            existing_id = self._keys.get((session_id, key))
            if existing_id is not None:
                existing = self._records[existing_id]
                if existing.fingerprint != fingerprint:
                    raise IdempotencyKeyReused()
                return existing, False
            if is_completed is not None and is_completed():
                raise VoiceSessionCompleted()
            if any(
                r.session_id == session_id and r.status in ACTIVE_STATUSES
                for r in self._records.values()
            ):
                raise RequestInProgress()
            record = VoiceRecord(
                request_id=f"vr_{uuid4().hex}", session_id=session_id,
                fingerprint=fingerprint, accepted_at=now,
                cart_items=cart_items() if cart_items is not None else None,
            )
            self._records[record.request_id] = record
            self._keys[(session_id, key)] = record.request_id
            return record, True

    def request_acceptances(self, session_id: str, accepted_by: datetime | None = None
                            ) -> dict[str, tuple[datetime, int | None]]:
        """The ids of the session's kept voice requests (each accepted request once; a replay of the same key is no
        new request), each with when it was accepted and the cart quantity kept then (VoiceRecord.cart_items), the
        earliest accepted first. With accepted_by, only those accepted at or before it (accepted_at, this repository's
        clock: the server's UTC wall clock by default)."""
        with self._lock:
            kept = sorted((r.accepted_at, rid, r.cart_items) for rid, r in self._records.items()
                          if r.session_id == session_id and (accepted_by is None or r.accepted_at <= accepted_by))
            return {rid: (at, cart) for at, rid, cart in kept}

    def get(self, session_id: str, request_id: str) -> VoiceRequestStatus | None:
        with self._lock:
            record = self._records.get(request_id)
            if record is None or record.session_id != session_id:
                return None
            return record.to_status()

    def update(
        self, request_id: str, status: VoiceStatus, reply_text: str | None = None,
        tool_calls: list[ToolCall] | None = None, error: VoiceErrorResponse | None = None,
        actions: list[VoiceAction] | None = None,
    ) -> None:
        with self._lock:
            record = self._records.get(request_id)
            if record is None:  # dropped by retention while processing
                return
            record.status = status
            record.reply_text = reply_text
            record.tool_calls = list(tool_calls or [])
            record.actions = list(actions or [])
            record.error = error

    def fail_unfinished(self, request_id: str, reply_text: str, error: VoiceErrorResponse) -> bool:
        """Close a request still accepted or processing as failed; True when it was. Finished ones are kept."""
        with self._lock:
            record = self._records.get(request_id)
            if record is None or record.status not in ACTIVE_STATUSES:
                return False
            record.status, record.reply_text, record.error = "failed", reply_text, error
            record.tool_calls, record.actions = [], []
            return True

    def finish_unfinished(self, request_id: str, status: VoiceStatus, reply_text: str | None,
                          tool_calls: list[ToolCall], actions: list[VoiceAction]) -> bool:
        """Close a request still accepted or processing as what happened; True when it was."""
        with self._lock:
            record = self._records.get(request_id)
            if record is None or record.status not in ACTIVE_STATUSES:
                return False
            record.status, record.reply_text, record.error = status, reply_text, None
            record.tool_calls, record.actions = list(tool_calls), list(actions)
            return True

    def history(self, session_id: str) -> list[VoiceTurn]:
        with self._lock:
            return list(self._history.get(session_id, ()))

    def append_turn(self, session_id: str, turn: VoiceTurn) -> None:
        with self._lock:
            self._history.setdefault(session_id, deque(maxlen=HISTORY_TURNS)).append(turn)
            self._last_turn_at[session_id] = self._clock()

    def take_proposal(self, session_id: str) -> Proposal | None:
        """Return and clear the pending proposal: it answers one utterance only.

        An offer older than PROPOSAL_TTL has lapsed: it is dropped with its question, as a refused one is
        (the reconfirm mark stays), and None is returned. A question nobody answered within PROPOSAL_TTL
        (the temperature, which menu) lapses the same way: the questions at the end of the context are
        dropped, so the next customer's "아이스로요" is not read as the answer to the last one's order.
        """
        with self._lock:
            now = self._clock()
            proposal = self._proposals.pop(session_id, None)
            lapsed = proposal is not None and proposal.made_at is not None and now - proposal.made_at > PROPOSAL_TTL
            asked_at = self._last_turn_at.get(session_id)
            history = self._history.get(session_id)
            if lapsed or (asked_at is not None and now - asked_at > PROPOSAL_TTL):
                while history and history[-1].result.status in QUESTION_STATUSES:
                    history.pop()
            return None if lapsed else proposal

    def set_proposal(self, session_id: str, tool_calls: list[ToolCall], cart: Iterable[CartLine] = ()) -> None:
        """Keep the offer with the cart it was checked against, so "네" runs it on that cart only."""
        with self._lock:
            self._proposals[session_id] = Proposal(list(tool_calls), list(cart), self._clock())
            self._reconfirm.add(session_id)

    def mark_reconfirm(self, session_id: str) -> None:
        """An offer was refused before it could be read back; the next reading is not an order."""
        with self._lock:
            self._reconfirm.add(session_id)

    def needs_reconfirm(self, session_id: str) -> bool:
        with self._lock:
            return session_id in self._reconfirm

    def clear_reconfirm(self, session_id: str) -> None:
        """An order went through; the session's readings are orders again."""
        with self._lock:
            self._reconfirm.discard(session_id)

    def discard_question_turn(self, session_id: str) -> None:
        """Drop every question (confirmation or clarification) at the end of the context after an executed order.

        All of them go, not only the last: a question asked again ("네" to the temperature question), or the
        clarification an offer answered, stays behind it and would read as still open once the last one is gone.
        With its completed turn stored, the order would have closed them all the same way: only the last turn
        is read as an open question.
        """
        with self._lock:
            history = self._history.get(session_id)
            while history and history[-1].result.status in QUESTION_STATUSES:
                history.pop()

    def discard_proposal_turn(self, session_id: str) -> None:
        """Drop the trailing needs_confirmation exchange: its offer is no longer open.

        The reconfirm mark stays, independent of what else the history holds.
        """
        with self._lock:
            history = self._history.get(session_id)
            if history and history[-1].result.status == "needs_confirmation":
                history.pop()
