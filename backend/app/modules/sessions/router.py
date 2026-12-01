from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute

from app.infrastructure.external.ai_client import AiEngineClient, get_ai_engine_client
from app.modules.sessions.exceptions import ReactionMismatch, SessionCompleted, SessionNotFound
from app.modules.sessions.schemas import (
    FeatureValidationError, FeatureWindowRequest, FeatureWindowResponse, SessionCreateResponse,
    SupportReactionRequest, VisionWindowAccepted, VisionWindowRequest,
)
from app.modules.sessions.service import SessionService

class SessionRoute(APIRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()

        async def handle(request: Request):
            try:
                return await handler(request)
            except RequestValidationError as exc:
                # Return field locations without echoing submitted values, including nonfinite numbers.
                detail = [
                    {key: issue[key] for key in ("loc", "msg", "type")} for issue in exc.errors()
                ]
                return JSONResponse(status_code=422, content={"detail": detail})

        return handle


router = APIRouter(prefix="/api/v1/sessions", tags=["sessions"], route_class=SessionRoute)


def get_session_service(request: Request) -> SessionService:
    return request.app.state.session_service


@router.post("", response_model=SessionCreateResponse, status_code=201)
def create_session(service: SessionService = Depends(get_session_service)):
    return service.create()


@router.post("/{session_id}/features", response_model=FeatureWindowResponse,
             responses={404: {"description": "session not found"},
                        410: {"description": "session expired"},
                        422: {"model": FeatureValidationError}})
async def features(
    session_id: str, window: FeatureWindowRequest,
    service: SessionService = Depends(get_session_service),
    ai: AiEngineClient = Depends(get_ai_engine_client),
):
    try:
        return await service.analyze(session_id, window, ai)
    except SessionNotFound:
        raise HTTPException(status_code=404, detail="session not found") from None
    except SessionCompleted:
        raise HTTPException(status_code=410, detail="session_expired") from None


@router.post("/{session_id}/vision-windows", response_model=VisionWindowAccepted, status_code=202,
             responses={404: {"description": "session not found"},
                        410: {"description": "session expired"},
                        422: {"description": "invalid window, or a body session_id other than the path's"}})
async def vision_windows(
    session_id: str, window: VisionWindowRequest,
    service: SessionService = Depends(get_session_service),
):
    """The AI engine's window (situation tags, gaze, face) for this session; read by its /features windows whose pairing
    span holds its end (DecisionService.paired_vision)."""
    if window.session_id is not None and window.session_id != session_id:
        raise HTTPException(status_code=422, detail="session_id does not match the path")
    try:
        return await service.receive_vision(session_id, window)
    except SessionNotFound:
        raise HTTPException(status_code=404, detail="session not found") from None
    except SessionCompleted:
        raise HTTPException(status_code=410, detail="session_expired") from None


@router.post("/{session_id}/support-reactions", status_code=204, response_class=Response,
             responses={404: {"description": "session not found"},
                        410: {"description": "session expired"},
                        422: {"description": "malformed body, a reaction other than answered for "
                                             "continue_or_new_order, or a support other than the held decision's"}})
async def support_reactions(
    session_id: str, reaction: SupportReactionRequest,
    service: SessionService = Depends(get_session_service),
):
    """The order screen's answer to an ask (accept, refuse, revert, or answered for the 2-2 dialog), for the rule
    table's react() under DECISION_SEND_SUPPORT; without the switch 204 and nothing done. A decision no longer held
    (a late or repeated call) is no error; a decision_id that names the held decision with another support is 422 and
    records nothing."""
    try:
        await service.react(session_id, reaction)
    except SessionNotFound:
        raise HTTPException(status_code=404, detail="session not found") from None
    except SessionCompleted:
        raise HTTPException(status_code=410, detail="session_expired") from None
    except ReactionMismatch:
        raise HTTPException(status_code=422, detail="support does not match the held decision") from None
    return Response(status_code=204)
