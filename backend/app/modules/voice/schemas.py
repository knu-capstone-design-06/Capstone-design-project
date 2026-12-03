from typing import Annotated, Literal, Self

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, PrivateAttr, field_validator, model_validator

Confidence = Annotated[float, Field(ge=0, le=1, allow_inf_nan=False)]
Quantity = Annotated[int, Field(strict=True, ge=1, le=20)]
Temperature = Literal["iced", "hot"] | None
VoiceStatus = Literal[
    "accepted", "processing", "completed", "needs_confirmation", "needs_clarification",
    "ignored", "failed",
]
VoiceAction = Literal["cart_updated", "ui_changed", "confirmation_required"]
VoiceErrorCode = Literal[
    "invalid_request", "session_not_found", "session_expired", "voice_request_not_found",
    "request_in_progress", "idempotency_key_reused", "ai_unavailable",
    # Ordering errors passed through when executing tool_calls fails, and the code for
    # an execution failure that is not one of them (the interpretation itself succeeded).
    "cart_version_conflict", "product_not_found", "product_unavailable",
    "cart_item_not_found", "quantity_limit_exceeded", "invalid_option", "cart_update_failed",
    # Server speech (POST .../voice/speech).
    "rate_limited", "speech_unavailable", "speech_disabled",
]


class RecognitionAlternative(BaseModel):
    text: str = Field(max_length=500)
    confidence: Confidence | None


class VoiceRequestCreate(BaseModel):
    text: str = Field(min_length=1, max_length=500)
    alternatives: list[RecognitionAlternative] = Field(max_length=5)
    # A screen name, kept with each turn and sent to the model with it: bounded like the text.
    screen_id: str = Field(min_length=1, max_length=64)

    @field_validator("text", "screen_id")
    @classmethod
    def reject_blank(cls, value: str, info) -> str:
        if not value.strip():
            raise ValueError(f"{info.field_name} must not be blank")
        return value


class MenuItem(BaseModel):
    """Product fields the interpreter needs, as in the product-cart-order draft."""

    product_id: str
    name: str
    available: bool
    temperatures: list[Literal["iced", "hot"]]


class CartLine(BaseModel):
    """What is in the cart now, as the interpreter sees it: enough to read "하나 더" and "빼 줘"."""

    product_id: str
    temperature: Temperature
    quantity: int


class _Arguments(BaseModel):
    model_config = ConfigDict(extra="forbid")


class CartItemTarget(_Arguments):
    # MCP tools resolve item_id, expected_version and Idempotency-Key from the cart.
    product_id: str
    temperature: Temperature


class CartItemQuantity(CartItemTarget):
    quantity: Quantity


class AddCartItemCall(_Arguments):
    tool: Literal["add_cart_item"]
    arguments: CartItemQuantity


class UpdateCartItemCall(_Arguments):
    """quantity is the absolute value after the change."""

    tool: Literal["update_cart_item"]
    arguments: CartItemQuantity


class RemoveCartItemCall(_Arguments):
    tool: Literal["remove_cart_item"]
    arguments: CartItemTarget


ToolCall = Annotated[
    AddCartItemCall | UpdateCartItemCall | RemoveCartItemCall, Field(discriminator="tool")
]


class VoiceInterpretation(BaseModel):
    """Interpreter output.

    completed: tool_calls are ready for MCP. needs_confirmation: tool_calls are a
    proposal awaiting the user's answer. needs_clarification: question only.
    ignored: not addressed to the kiosk (chatter, talk to companions); nothing to do.
    """

    status: Literal["completed", "needs_confirmation", "needs_clarification", "ignored"]
    tool_calls: list[ToolCall] = Field(max_length=10)
    # Short enough to read at a glance on the kiosk.
    reply_text: str | None = Field(max_length=60)
    # The product a question the kiosk itself asked is about ("아메리카노, 따뜻한 것과 아이스 중?"). Set by the
    # server only (a private attribute: never read from the model's output, never sent), so the answer
    # ("아이스로요") goes to that product without finding its name again in the question's text.
    _about: str | None = PrivateAttr(default=None)

    @model_validator(mode="after")
    def validate_status(self) -> Self:
        needs_calls = self.status in {"completed", "needs_confirmation"}
        needs_reply = self.status in {"needs_confirmation", "needs_clarification"}
        if bool(self.tool_calls) != needs_calls:
            raise ValueError(f"{self.status} tool_calls mismatch")
        if bool(self.reply_text and self.reply_text.strip()) != needs_reply:
            raise ValueError(f"{self.status} reply_text mismatch")
        return self


class VoiceTurn(BaseModel):
    """One exchange kept as per-session context: what the user said and how it was read."""

    request: VoiceRequestCreate
    result: VoiceInterpretation


class VoiceRequestAccepted(BaseModel):
    request_id: str
    status: Literal["accepted"] = "accepted"
    accepted_at: AwareDatetime


class VoiceErrorResponse(BaseModel):
    code: VoiceErrorCode
    detail: str


class VoiceRequestStatus(BaseModel):
    request_id: str
    status: VoiceStatus
    reply_text: str | None = None
    tool_calls: list[ToolCall] = Field(default_factory=list)
    actions: list[VoiceAction] = Field(default_factory=list)
    error: VoiceErrorResponse | None = None


class VoiceSpeechCreate(BaseModel):
    """One sentence the kiosk reads aloud. The text is not stored or logged."""

    model_config = ConfigDict(extra="forbid")
    text: str = Field(min_length=1, max_length=200)

    @field_validator("text")
    @classmethod
    def strip_text(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("text must not be blank")
        return value
