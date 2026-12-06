"""The runtime chain shared by replay.py and live.py.

Per frame (FrameChain.process): features.Observer row (MediaPipe face / face detector / pose, plus blendshapes when
on) -> H1 head boxes (app/inference/head.py) -> head tracks, the main user as a track, companion and people behind
from the tracks' cues, and the main user's P1 direction (columns.py HeadPeople; its state lives as long as the
FrameChain and starts again when the touch log's sessionId changes - with the live runner's touch entry also when
its first session arrives, since the runner was tracking before any order session - as does the Observer's session-start reference
of iod_ratio_start / dyaw_start_deg / dpitch_start_deg) -> the face values blanked where the tracked face
is someone else's (columns.FACE_VALUE_COLUMNS, face_in_primary False) -> shoulders, mouth_motion (its face run starts
again on a row that starts a new user, events.starts_new_user) -> the main user's
face size against the running reference (iod_ratio_user, columns.FaceSizeRef; it starts again with a new main-user
track and a new touch-log session, a later main user of the session from its own press, and a walk-up found by a size
reference starts every reference of the user again) -> the main user's head pitch against that user's first face
after the same
anchors (dpitch_user_deg, columns.PitchRef; the gate of face_approach reads it) -> touch counts since the previous row (touch.py). Each part that is not
available (no ONNX model, blendshapes off, no touch log) leaves its columns blank or absent, so the events layer treats
the cue as missing ('모름'), never as 'absent' (except --aid-start-only: a switched-off stretch answers aid_use false
with a pointer to its start judgment, aid_confirm.py).

Per window (WindowJudge.evaluate, one every params.segment_s; the runners add one shorter window for the input's last
stretch, marked 'partial'): situation.assess over [t - window_s, t] with the reasons of an 'unknown' (unknown_reasons),
touch counts of the segment (t - segment_s, t], the rule table v0 (judgment/rule_table_v0.py) on the emulated session
state, the Jev question recorded in shadow mode, and the contract view (contract_view.py). When the touch log's
sessionId changes (a new order or a reload), the emulated session state starts again (tree section 4 ①: 새 세션은
처음부터 다시 판정) and that window's record says session_reset; from then on a window reads only the rows from the
new session's first event (touch.TouchTimeline.session_since), so the previous user's observations stay out of it.
Nothing after t is read, so a replay gives what the kiosk would have given at t.
"""
from __future__ import annotations

import math
import time

from . import columns as C
from .contract_view import to_contract
from .events import HEAD_CENTRE, HEAD_CENTRE_CARRY, SEEN, new_user_rows, observe_window, starts_new_user
from .judgment import rule_table_v0 as R
from .judgment.jev_stub import ShadowJev
from .situation import RULES, TAGS, UNKNOWN, assess
from .touch import SCREEN_FLOW

LANDMARKER_NUM_FACES = 1        # app/inference/vision.py runs the Face Landmarker with num_faces=1 (smoothing on)
SOURCE_KIND = {"video": "영상", "folder": "이미지", "camera": "카메라"}   # run.py's source_kind column values
BEHIND, COMPANION, AROUND = TAGS
TURN_KINDS = ("look_back", "yaw_sweep_offscreen")   # the window record's 'turns': these events with their observations


def finite(v):
    try:
        v = float(v)
    except (TypeError, ValueError):
        return None
    return v if math.isfinite(v) else None


class _Capture:
    """The models behind features.Observer, keeping the last FrameInference (pose, blendshapes) for the columns."""

    def __init__(self, models):
        self.models, self.last = models, None

    def infer(self, frame):
        self.last = self.models.infer(frame)
        return self.last


class FrameChain:
    """One frame -> one row: features.COLUMNS + columns.OPTIONAL_COLUMNS (when their source ran) + touch counts +
    timing (ms_heads, ms_head_dir, ms_chain = wall time of this whole step, cpu_ms_chain = process CPU time)."""

    def __init__(self, models, params, heads=None, direction=None, timeline=None, blendshapes: bool = False,
                 source_kind: str = "", aids=None, phones=None, aid_confirm=None):
        from .features import Observer          # OpenCV; imported here so the window part loads without it
        self.capture = _Capture(models)
        self.observer = Observer(self.capture)
        self.p = params
        self.heads, self.direction, self.timeline = heads, direction, timeline
        self.aids = aids                        # walking-aid detector (app/inference/aid.py) or None: columns absent
        self.phones = phones                    # phone detector (app/inference/phone.py) or None: columns absent
        self.aid_confirm = aid_confirm          # wheelchair confirm step (aid_confirm.py) or None: off
        self.phone_k = 0                        # processed frames since the start: the detector runs every
                                                # params.phone_every-th of them
        self.blendshapes = bool(blendshapes)
        self.source_kind = source_kind
        self.mouth = C.MouthMotion(params.mouth_dials, params.mouth_baseline_s)
        self.people = C.HeadPeople(params)
        self.size_ref = C.FaceSizeRef(params.approach_ratio_min, params.track_max_gap_s)   # iod_ratio_user
        self.head_ref = C.HeadSizeRef(params.head_approach_ratio_min, params.track_max_gap_s)  # head_ratio_user
        self.pitch_ref = C.PitchRef(params.track_max_gap_s)                                  # dpitch_user_deg
        self.change = C.MainUserChange(params.track_iou_min, params.track_max_gap_s,        # the change columns
                                       params.role_window_s, params.segment_s,
                                       params.stitch_shift_max, params.stitch_size_max)
        self.aid_carry = C.AidCarry(params.track_iou_min, params.track_max_gap_s)   # aid_rule head_centre_carry
        self.session = None                     # the touch log's sessionId at the previous row
        self.prev_t = None

    def process(self, frame) -> dict:
        wall0, cpu0 = time.perf_counter(), time.process_time()
        t = round(frame.t_s, 4)                 # = the row's t_s (features.Observer)
        if self.timeline is not None:           # tree section 4 ①: a new session is judged from the start
            session = self.timeline.session_at(t)
            # A change of session resets the per-session state. The first known session resets it too when the
            # timeline says the frames before it belong to no session (FIRST_SESSION_RESETS: the live runner's touch
            # entry, touch_entry.LiveTouch); a replay's touch log starts with its first session, so nothing changes.
            first = self.session is None and getattr(self.timeline, "FIRST_SESSION_RESETS", False)
            if session is not None and session != self.session and (self.session is not None or first):
                self.observer.reset_reference()  # the start-relative columns (iod_ratio_start, d*_start_deg)
                self.people.reset()
                self.size_ref.reset()
                self.head_ref.reset()
                self.pitch_ref.reset()
                self.change.reset()
                self.aid_carry.reset()
                if self.aid_confirm is not None:   # its hold starts only on rows from here on (aid_confirm.py)
                    self.aid_confirm.reset = (t, session)
            if self.aid_confirm is not None and session is not None and session != self.session:
                self.aid_confirm.new_start(t, session)   # --aid-start-only: the session's judgment starts again
            if session is not None:
                self.session = session
        row, _ = self.observer.process(frame, source_kind=self.source_kind)
        inf = self.capture.last
        t = float(row["t_s"])
        if self.heads is not None:
            heads = self.heads(frame.image)
            face = C.face_xy(row)
            roles = self.people.update(t, heads.boxes, heads.frame_wh, face)
            probs = None
            row["ms_head_dir"] = 0.0
            if self.direction is not None and roles.primary is not None:
                probs = self.direction.probs(frame.image, heads.boxes_px[[roles.primary]])[0]
                row["ms_head_dir"] = sum(self.direction.last_ms.values())
            row.update(C.head_columns(heads, roles, probs))
            k = C.face_box(heads.boxes, face)
            row["face_track"] = None if k is None else roles.tracks[k]
            if face is None or roles.primary_track is None:
                row["face_in_primary"] = None     # no face, or no main user: cannot be told
            elif roles.primary is not None:
                row["face_in_primary"] = C.inside(face, heads.boxes[roles.primary])
            else:   # the main user's track is alive without a box here: a face in another track's box is someone
                    # else's; a face in no box cannot be told (it may be the main user's, missed by the head detector)
                row["face_in_primary"] = False if k is not None else None
            if row["face_in_primary"] is False:  # someone else's face: its values are not the main user's
                for col in C.FACE_VALUE_COLUMNS:
                    if col in row:
                        row[col] = None
            row.update(self.change.update(row))
            if self.aid_confirm is not None:     # --aid-start-only: a counted change of main user starts it again
                self.aid_confirm.row_change(row, self.session)
            if starts_new_user(row):            # a new user's mouth baseline is its own: the face run starts again
                self.mouth.reset()
            row["ms_heads"] = sum(heads.ms.values())
        row.update(C.shoulder_columns(inf.pose if inf is not None else None))
        if self.aids is not None and self.aid_confirm is not None and self.aid_confirm.start_skip():
            # --aid-start-only: the stretch was judged without an aid; the detector does not run (blank columns)
            row.update(dict.fromkeys(C.AID_COLUMNS + C.AID_HEAD_COLUMNS
                                     + (C.AID_CARRY_COLUMNS if self.p.aid_rule == HEAD_CENTRE_CARRY else ())))
            row["ms_aids"] = None
        elif self.aids is not None:
            aids = self.aids(frame.image)
            row.update(C.aid_columns(aids, inf.pose if inf is not None else None, row.get("primary_box"),
                                     self.heads is not None, self.p.aid_person_min))
            if self.p.aid_rule == HEAD_CENTRE:  # the kiosk-view detector files: the aid-class box at the user's head
                row.update(C.aid_head_columns(aids, row.get("primary_box")))
            elif self.p.aid_rule == HEAD_CENTRE_CARRY:   # the same, followed through the rows without the head box
                # while the main user's head box or any body is seen (features.Observer writes body_state on every row)
                row.update(self.aid_carry.update(t, aids, row.get("primary_box"), row.get("body_state") == SEEN))
            if self.aid_confirm is not None:    # the confirm reader's input image of the main user (no reading)
                self.aid_confirm.add_row(row, frame.image, aids)
            row["ms_aids"] = sum(aids.ms.values())
        if self.phones is not None:             # the main user's phone: the head box and the pose's hands
            if self.phone_k % self.p.phone_every == 0:
                phones = self.phones(frame.image)
                row.update(C.phone_columns(phones, inf.pose if inf is not None else None, row.get("primary_box"),
                                           row.get("head_boxes"), self.p.hand_vis_min))
                row["ms_phones"] = sum(phones.ms.values())
            else:                               # not run on this frame: the columns blank (the events skip them)
                row.update(dict.fromkeys(C.PHONE_COLUMNS))
                row["ms_phones"] = None
            self.phone_k += 1
        face_seen = row.get("face_state") == SEEN and row.get("face_in_primary") is not False
        scores = inf.blendshapes if (self.blendshapes and face_seen and inf is not None) else None
        row["mouth_motion"] = self.mouth.update(t, scores)
        logged = self.timeline is not None                  # a touch log: the press anchors the references
        pressed, press_t = self._pressed(t)
        # Both size references are asked before the pitch is read, so that a walk-up found by either one (a new user,
        # columns.FaceSizeRef) starts every reference of the user again before the row's three values are written.
        row["iod_ratio_user"] = self.size_ref.update(row, pressed, logged, press_t)
        if self.size_ref.walked_up:
            self.head_ref.new_user(row)
            self.pitch_ref.new_user(row)
        if self.heads is not None:
            row["head_ratio_user"] = self.head_ref.update(row, pressed, logged, press_t)
            if self.head_ref.walked_up:                     # found by the head box after the face size was read
                self.size_ref.new_user(row)                 # against the earlier user: read again as the new user's
                self.pitch_ref.new_user(row)
                row["iod_ratio_user"] = self.size_ref.update(row, pressed, logged, press_t)
        row["dpitch_user_deg"] = self.pitch_ref.update(row, pressed, logged, press_t)
        if self.timeline is not None:
            counts = self.timeline.counts(self.prev_t, t)
            row["tap_count"] = None if counts is None else counts["tap_count"]
            row["miss_tap_count"] = None if counts is None else counts["miss_tap_count"]
        self.prev_t = t
        row["ms_chain"] = (time.perf_counter() - wall0) * 1000.0
        row["cpu_ms_chain"] = (time.process_time() - cpu0) * 1000.0
        return row

    def _pressed(self, t: float) -> tuple:
        """(whether the user references collect at t, the latest press at t). Without a touch log (True, None); with
        one, they collect once the touch-log session at t has had a press (its first press anchors the reference, so
        walking up is left out), and the press time lets a later main user of the session wait for its own press
        (columns._UserAnchor)."""
        if self.timeline is None:
            return True, None
        press, since = self.timeline.last_press(t), self.timeline.session_since(t)
        return press is not None and (since is None or press >= since), press


# --- why a window is 'unknown' (mirrors the rules of situation.py; tests check it against assess) ------------------
def _turn_gaps(c) -> list:
    out = []
    if not c.yaw_ok:
        out.append("yaw_missing")                    # no face frame, or a face frame without a yaw
    if not c.shoulders_ok:
        out.append("shoulder_visibility_missing")    # face lost, body seen, no shoulder visibility
    if c.turns_unresolved:
        out.append("turn_unresolved")                # a head turn broken by a stretch that hides the head
    return out


def missing_cues(tag: str, c, sp) -> list:
    """The cues that keep a tag at 'cannot tell' (status None) in one window, as codes."""
    out = []
    behind_unknown = not c.of("people_behind") and "people_behind_count" not in c.measured
    turns_ok = c.yaw_ok and c.shoulders_ok and not c.turns_unresolved
    if tag == BEHIND:
        if behind_unknown:
            out.append("column:people_behind_count")
        if len(c.of("look_back")) < sp.look_back_min_count and not turns_ok:
            out += _turn_gaps(c)
    elif tag == COMPANION:
        if not c.of("companion_present") and "companion_box" not in c.measured:
            out.append("column:companion_box")
        toward = c.of("yaw_toward_companion") if c.face_ok else []
        if not toward and not (c.face_ok and c.yaw_ok and not c.companion_side_unknown):
            if not c.face_ok:
                out.append("face_visible_ratio<face_visible_min")
            if not c.yaw_ok:
                out.append("yaw_missing")
            if c.companion_side_unknown:
                out.append("companion_side_unknown")
        if c.any_tap is None:
            out.append("column:tap_count")
        if c.body_still is None:
            out.append("body_position_missing")
    elif tag == AROUND:
        turns = c.of("look_back") + (c.of("yaw_sweep_offscreen") if c.face_ok else [])
        if len(turns) < sp.sweep_min_count and not (c.face_ok and turns_ok):
            if not c.face_ok:
                out.append("face_visible_ratio<face_visible_min")
            out += _turn_gaps(c)
        if c.any_tap is None:
            out.append("column:tap_count")
        if c.body_still is None:
            out.append("body_position_missing")
        if behind_unknown:
            out.append("column:people_behind_count")
    return out


def unknown_reasons(rows: list, t_end: float, sp, landmarker_num_faces: int = LANDMARKER_NUM_FACES) -> list:
    """Why the window [t_end - window_s, t_end] is 'unknown' (sem section 4 check rule 2 and the tie row), as a list of
    {code, ...}: no_frames | sensor_failure | tie | missing_cue (per tag, with the missing cues) | too_few_events."""
    t0 = t_end - sp.window_s
    if not any(t0 <= float(r["t_s"]) <= t_end for r in rows):
        return [{"code": "no_frames"}]
    cues = observe_window(rows, (t0, t_end), sp, landmarker_num_faces=landmarker_num_faces)
    if cues.track_conf is None or cues.track_conf < sp.track_conf_min:
        return [{"code": "sensor_failure", "track_conf": cues.track_conf, "track_conf_min": sp.track_conf_min}]
    verdicts = {name: rule(cues, sp) for name, rule in RULES.items()}
    reasons = []
    strong = [n for n in TAGS if verdicts[n].status is True and len(verdicts[n].support) >= sp.min_events]
    if len(strong) >= 2:
        top = max(len(verdicts[n].support) for n in strong)
        tied = [n for n in strong if len(verdicts[n].support) == top]
        if len(tied) >= 2:
            reasons.append({"code": "tie", "tags": tied, "events": top})
    for n in TAGS:
        v = verdicts[n]
        if v.status is None:
            reasons.append({"code": "missing_cue", "tag": n, "missing": missing_cues(n, cues, sp)})
        elif v.status is True and len(v.support) < sp.min_events:
            reasons.append({"code": "too_few_events", "tag": n, "events": len(v.support), "min_events": sp.min_events})
    return reasons


def history_s(bundle) -> float:
    """Seconds of rows a window needs: the window plus gap_s of context before it (a head turn's facing frame, the
    companion's side), doubled for safety; segment_s when there are no situation values."""
    sp = bundle.situation
    if sp is None:
        return max(bundle.chain.segment_s, bundle.chain.touch_span_s)
    return sp.window_s + 2.0 * sp.gap_s


def facing(seg_rows: list, sp, main_only: bool = False) -> bool | None:
    """The rule table's gaze gate (JP 0-2 '고개 방향이 화면 안'): at the last frame of the segment that saw the face or
    the body - True = face seen with |yaw| below offscreen_yaw_deg, False = face seen with |yaw| at or beyond it;
    None = that frame saw the body without the face (the head direction cannot be measured: covered, turned beyond
    the landmarker's range, or lost), no such frame, no yaw, or no situation values. A None window takes the raised
    criterion of the tap rows (tree section 4 ⑦), not the 'looking away' path. main_only (phone_use's hand path): a
    face counts only when it is the main user's (columns.main_user_face: with the head detector, matched to the main
    user's head box), and a frame whose face is not confirmed as the main user's is skipped as no direction evidence
    (the gate goes back to the frame before it). After a change of user inside the segment (events.user_since) only
    the new user's rows are read: the gate never goes back to the earlier user's face."""
    if sp is None:
        return None
    for r in reversed(new_user_rows(seg_rows)):
        if r.get("face_state") == SEEN and (not main_only or C.main_user_face(r)):
            yaw = finite(r.get("yaw_deg"))
            return None if yaw is None else abs(yaw) < sp.offscreen_yaw_deg
        if main_only and r.get("face_state") == SEEN:
            continue                                   # a face not confirmed as the main user's: no direction evidence
        if r.get("body_state") == SEEN:
            return None
    return None


def _toward_screen(row: dict, sp) -> bool:
    """The row's face is not turned off the screen: |yaw| below offscreen_yaw_deg (facing's criterion), or no yaw."""
    yaw = finite(row.get("yaw_deg"))
    return yaw is None or abs(yaw) < sp.offscreen_yaw_deg


def away_from_screen(seg_rows: list, sp) -> bool | None:
    """phone_use's hand path: the main user not facing the screen in the segment. The gaze gate here reads only the
    main user's face (facing with main_only: with the head detector, a face not matched to the main user's head box,
    face_in_primary None or False, is no direction evidence). True when that gate says so (facing False), or when the
    segment has rows with the main user's head box and none of them shows the main user's face turned to the screen
    (columns.main_user_face with |yaw| below offscreen_yaw_deg, the gate's own criterion, or no yaw; the camera sits
    above the screen: a head seen without its face is not turned to the screen, and a face seen only turned beyond
    offscreen_yaw_deg is not either) - checked first, so it holds even when the gate says facing; otherwise False when
    the gate says facing, or a row with the head box shows the main user's face turned to the screen; None otherwise
    (no row with the head box and the gate cannot tell, or no situation values). After a change of user inside the
    segment (events.user_since) only the new user's rows are read: the earlier user's do not decide the new user's."""
    if sp is None:
        return None
    seg_rows = new_user_rows(seg_rows)
    gaze = facing(seg_rows, sp, main_only=True)
    boxed = [r for r in seg_rows if not C.blank_box(r.get("primary_box"))]
    face_in_box = any(C.main_user_face(r) and _toward_screen(r, sp) for r in boxed)
    if gaze is False or (boxed and not face_in_box):
        return True
    return False if (gaze is True or face_in_box) else None


def _ids(evidence: list) -> list:
    seen = []
    for item in evidence:
        if item["event_id"] not in seen:
            seen.append(item["event_id"])
    return seen


def situation_view(out: dict | None, reasons: list) -> dict:
    """The situation part of a window record: the assess output with its evidence ids listed apart; alternatives keep
    name, confidence and evidence ids; tags = the scene tags as assess gives them (no value bundle: no window, [])."""
    if out is None:
        return {"name": UNKNOWN, "display_text": "", "evidence_ids": [], "evidence": [], "confidence": UNKNOWN,
                "alternatives": [],
                "quality": None, "unknown_reason": reasons, "window_s": None, "source": None, "tags": []}
    return {"name": out["name"], "display_text": out["display_text"], "evidence_ids": _ids(out["evidence"]),
            "evidence": out["evidence"], "confidence": out["confidence"],
            "alternatives": [{"name": a["name"], "confidence": a["confidence"], "evidence_ids": _ids(a["evidence"])}
                             for a in out["alternatives"]],
            "quality": out["quality"], "unknown_reason": reasons, "window_s": out["window_s"],
            "source": out["source"], "tags": out["tags"]}


class WindowJudge:
    """Per-window evaluation with the session state of the rule table carried from window to window; a new sessionId
    in the touch log starts the state again and limits the rows to that session (tree section 4 ①)."""

    def __init__(self, bundle, timeline=None, session_id: str = "replay", jev=None, aid_confirm=None):
        self.b = bundle
        self.aid_confirm = aid_confirm        # wheelchair confirm step (aid_confirm.py) or None: off
        self.timeline = timeline
        self.session_id = session_id          # the contract view's session_id
        self.state = R.SessionState()
        self.jev = jev or ShadowJev()
        self.log_session = None               # the touch log's last sessionId seen at a window end

    def _touch(self, t_end: float, seg_len: float) -> tuple:
        p, tl = self.b.chain, self.timeline
        if tl is None:
            return None, None, {"name": None, "steps_left": None, "pause_s": None, "options_open": None}, None, None
        seg = tl.counts(t_end - seg_len, t_end)
        recent = tl.counts(t_end - p.touch_span_s, t_end)
        screen, since = tl.screen_at(t_end)
        steps_left = (len(SCREEN_FLOW) - 1 - SCREEN_FLOW.index(screen)) if screen in SCREEN_FLOW else None
        last_press = tl.last_press(t_end)
        # tree 4-2 '고른 뒤 멈춤': the pause counts from a press of this screen visit; reading a screen without
        # choosing anything yet is not a pause after choosing
        chosen = last_press is not None and since is not None and last_press >= since
        pause = t_end - last_press if chosen else None
        flags = tl.flags(t_end - seg_len, t_end) if seg is not None else None
        # cart_progress (tree 3-나): a screen forward is progress the log shows. A press on the cart-add button is an
        # attempt - a cancelled press or a failed order call leaves the cart as it was - and the raw log has no result
        # of it (Touch-Log-Review T06), so it leaves progress unknown (None), which withdraws nothing
        if flags is None:
            progress = None
        else:
            progress = True if flags["forward"] else (None if flags["cart_add"] else False)
        return seg, recent, {"name": screen, "steps_left": steps_left, "pause_s": pause,
                             "options_open": tl.options_open_at(t_end)}, progress, flags

    def evaluate(self, rows: list, t_end: float, segment_s: float | None = None, confirm_images=None,
                 confirm_session: str | None = None) -> dict:
        """One window record. segment_s = the length of this window's segment (rows and touch counts); default the
        bundle's segment_s. A shorter one (the input's last stretch) is recorded as record['partial'].
        confirm_images = AidConfirm.snapshot of the rows (the wheelchair confirm step read later on live.py's release
        worker); None = the step's kept images now. confirm_session = the session id the window's release names
        (live.py, where this judge has no touch log): the confirm step's hold ends at a new one (aid_confirm.py)."""
        w0 = time.perf_counter()
        p, sp = self.b.chain, self.b.situation
        seg_len = p.segment_s if segment_s is None else segment_s
        # tree section 4 ①: a new session is judged from the start - its state and its rows. The session is read
        # before the situation: after a change of session a window reads only the rows from the session's first event,
        # so the previous user's observations reach neither the situation nor measurable nor the gaze gate
        log_session = None if self.timeline is None else self.timeline.session_at(t_end)
        session_reset = log_session is not None and self.log_session is not None and log_session != self.log_session
        if session_reset:
            self.state = R.SessionState()
        if log_session is not None:
            self.log_session = log_session
        session_start = None if self.timeline is None else self.timeline.session_since(t_end)
        if session_start is not None:
            rows = [r for r in rows if float(r["t_s"]) >= session_start]
        seg_rows = [r for r in rows if t_end - seg_len < float(r["t_s"]) <= t_end]
        turns = None                                   # head turns of the window (observation only)
        confirm = None                                 # the wheelchair confirm step's result (aid_confirm.py)
        gaze = facing(seg_rows, sp)                    # the rule table's gaze gate
        away = away_from_screen(seg_rows, sp)          # phone_use's hand path
        if sp is None:
            out, reasons = None, [{"code": "no_value_bundle"}]
        else:
            out, events = assess(rows, t_end, sp, landmarker_num_faces=LANDMARKER_NUM_FACES,
                                 baseline_s=p.mouth_baseline_s, seated_face_cy_min=p.seated_face_cy_min,
                                 approach_ratio_min=p.approach_ratio_min, aid_use_min=p.aid_use_min,
                                 seated_head_cy_min=p.seated_head_cy_min, head_down_pitch_min=p.head_down_pitch_min,
                                 head_approach_ratio_min=p.head_approach_ratio_min, segment_s=p.segment_s,
                                 away=away, aid_rule=p.aid_rule, aid_head_min=p.aid_head_min,
                                 seated_head_size_k=p.seated_head_size_k, seated_head_adj_min=p.seated_head_adj_min)
            reasons = unknown_reasons(rows, t_end, sp) if out["name"] == UNKNOWN else []
            if self.aid_confirm is not None and self.aid_confirm.start_only:   # the window's session: aid_confirm.py
                confirm = self.aid_confirm.check_start(out, rows, t_end, sp, p, confirm_images,
                                                       log_session if confirm_session is None else confirm_session)
            elif self.aid_confirm is not None:   # before the rule table reads the tags
                confirm = self.aid_confirm.check(out, rows, t_end, sp, p, confirm_images, session_reset,
                                                 confirm_session)
            turns = [{"event_id": e["event_id"], "kind": e["kind"], "t_start": e["t_start"], "t_end": e["t_end"],
                      "obs": e["obs"]} for e in events if e["kind"] in TURN_KINDS]
        situation = situation_view(out, reasons)
        seg, recent, screen, progress, _ = self._touch(t_end, seg_len)
        face_seen = any(r.get("face_state") == SEEN for r in new_user_rows(seg_rows))
        has_touch = seg is not None and (seg["tap_count"] > 0 or seg["back_count"] > 0)
        # the team placeholder (a press or a back, or a face seen in the segment; after a change of user inside the
        # segment, the new user's face: events.user_since). The scene tag phone_use true counts for the 3-2 row and its
        # hold only, in the rule table (rule_table_v0.decide 0''), never for the other rows
        measurable = bool(has_touch or face_seen)
        self.state, expired = R.tick(self.state, t_end, p)
        held_before = self.state.held.decision_id if self.state.held else None
        inp = R.WindowInput(t=t_end, measurable=measurable, situation=out, screen=screen["name"],
                            steps_left=screen["steps_left"], gaze=gaze,
                            misses_recent=None if recent is None else recent["miss_tap_count"],
                            fixes_recent=None if recent is None else recent["near_miss_fix_count"],
                            backs_recent=None if recent is None else recent["back_count"], pause_s=screen["pause_s"],
                            taps_segment=None if seg is None else seg["tap_count"], progress_segment=progress,
                            options_open=screen["options_open"])
        decision = R.decide(inp, self.state, p)
        self.state, decision = R.apply(self.state, decision)
        withdrawn_id = expired
        if decision.transition == "withdraw":
            withdrawn_id = decision.decision_id
        elif decision.transition == "replace":
            withdrawn_id = held_before
        jev = None
        if decision.jev_request:   # the request itself stays in decision.jev_request and in the ShadowJev log
            entry = self.jev.ask(decision.policy["kind"], decision.jev_request)
            jev = {k: v for k, v in entry.items() if k != "request"}
        d = decision.to_dict() | {"withdrawn_id": withdrawn_id}
        record = {
            "t": round(t_end, 4), "segment_s": [round(t_end - seg_len, 4), round(t_end, 4)],
            "frames": len(seg_rows), "situation": situation, "touch": seg,
            "screen": {**screen, "pause_s": None if screen["pause_s"] is None else round(screen["pause_s"], 3)},
            "vision": vision_summary(seg_rows, gaze), "detectors": detectors(seg_rows), "turns": turns,
            "measurable": measurable, "decision": d,
            "session": self.state.snapshot(), "session_reset": session_reset, "jev": jev,
        }
        if seg_len != p.segment_s:
            record["partial"] = {"segment_s": round(seg_len, 4)}
        if self.aid_confirm is not None:
            record["aid_confirm"] = confirm
        record["contract"] = to_contract(record, self.session_id)
        record["ms_window"] = (time.perf_counter() - w0) * 1000.0
        return record


# a column each optional detector writes on every row while it is on (FrameChain; HEAD_COLUMNS, AID_COLUMNS,
# PHONE_COLUMNS: phone_owner is blank on the rows phone_every skips, but present)
DETECTOR_COLUMNS = (("heads", "head_count"), ("aids", "aid_owner"), ("phones", "phone_owner"))


def detectors(seg_rows: list) -> dict:
    """Which optional detectors ran on the segment's rows: {heads, aids, phones} (the window record's and the contract
    view's 'detectors'). A detector counts when a row of the segment carries its column (DETECTOR_COLUMNS); a segment
    without rows gives False for all three (record['frames'] is 0 then)."""
    return {name: any(column in r for r in seg_rows) for name, column in DETECTOR_COLUMNS}


def vision_summary(seg_rows: list, gaze) -> dict:
    """What the camera saw in the segment (observation only). After a change of user inside the segment
    (events.user_since) the main user's values - face_seen_ratio, body_seen_ratio, mouth_motion_max - read the new
    user's rows (the ratios over all the segment's frames); frames and the scene's values - head_count_max,
    people_behind_max, companion_frames - read every row."""
    n = len(seg_rows)
    own = new_user_rows(seg_rows)

    def mx(key, rows):
        vals = [v for v in (finite(r.get(key)) for r in rows) if v is not None]
        return max(vals) if vals else None
    return {"frames": n,
            "face_seen_ratio": sum(r.get("face_state") == SEEN for r in own) / n if n else None,
            "body_seen_ratio": sum(r.get("body_state") == SEEN for r in own) / n if n else None,
            "head_count_max": mx("head_count", seg_rows), "people_behind_max": mx("people_behind_count", seg_rows),
            "companion_frames": sum(r.get("companion_box") is not None for r in seg_rows),
            "mouth_motion_max": mx("mouth_motion", own), "facing_screen": gaze}
