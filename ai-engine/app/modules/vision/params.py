"""Parameters of the runtime chain (perception -> optional columns -> windows -> rule table v0), each with a source.

Two kinds live here:
- PilotParams: the values the chain added on 2026-10-22 (head boxes, the optional columns, the runners' segment, the
  rule table v0) and on 2026-11-04 (head tracks and the roles of the other heads). Every field has a default and a
  `source` text in its metadata. A value with no standard and no measured data behind it is tagged [파일럿] in its
  source: it is a start value to be replaced from sources or public data before the 2026-10-28 recording, or reported
  per value bundle (decision list 2026-10-13, items 3 and 19). The three role boundaries (ROLE_BOUNDARIES) have no
  value at all (None, source UNDECIDED): the roles they decide stay 'unknown' until a bundle gives a value, and the
  cues behind them are still written every frame (columns.py). The five scene-tag boundaries (SCENE_BOUNDARIES) are
  the same: their method is fixed (SCENE_METHOD), their value depends on the camera and comes from a bundle. A None
  value leaves its part unjudged (situation.py): without approach_ratio_min face_approach says 'unknown'; seated_height
  has a face part (seated_face_cy_min) and a head-box part (seated_head_cy_min, with the head detector), either decides
  alone when the other is None, and it says 'unknown' only when both are None or the face value is None without the
  head detector; the two gates head_down_pitch_min and head_approach_ratio_min are not applied when None. The two
  stitch boundaries of the user
  change (STITCH_BOUNDARIES, columns.MainUserChange) are the same kind: method STITCH_METHOD, value per camera from a
  bundle; without one a broken main-user track is never stitched (the behaviour before 2026-11-22). The hand-point
  limit of the phone columns (HAND_BOUNDARIES, columns.phone_columns) has no value either: without one no hand box
  is built and the phone path's hand half is held (a phone away from the heads is 'unknown'); the head half runs.
  The walking-aid detector has three readings (aid_rule, AID_RULES; 2026-11-26): the default owner_box keeps the rule
  of 2026-11-22 with its values aid_use_min and aid_person_min; head_centre is the reading of the kiosk-view detector
  files, and its aid_use cut (AID_HEAD_BOUNDARIES, aid_head_min) has no value: without one aid_use under that
  reading is 'unknown' (no_value_for_model). head_centre_carry is head_centre with the user's aid box followed through
  the rows without the head box (columns.AidCarry); it reads aid_head_min too and adds no value of its own: it
  follows the box with the head tracker's track_iou_min and track_max_gap_s, and ends when neither the main user's
  head box nor any body (whoever's) has been seen for longer than track_max_gap_s.
- events.PilotParams (re-exported here as SituationParams): the 13 values of the events and situation rules. They keep
  NO defaults on purpose (vision README '상황 층'; tests/test_situation.py checks it), so they only come from a value
  bundle file (load_bundle). Without one the runners still run and the situation output is 'unknown'.

Value bundle file (JSON; one per replay run, fixed before the run - D13 3 and 19):
    {"bundle_id": "...", "note": "...",
     "situation": {<each of the 13 events.PilotParams fields>: {"value": v, "source": "..."}},   # optional section;
                                                                                                 # all 13 when present
     "chain": {<PilotParams field>: {"value": v, "source": "..."}, ...}}   # optional overrides of the defaults below
Every value in the file carries its own non-empty source: the bundle is the one place where values are fixed before a
recording, and every constant names where it comes from. A bare value or an empty source is an error (ValueError naming
the field). Bundle.to_dict() records each value with its source and origin: 'bundle' (the file's source text),
'default' (a chain default with the source written below), 'option' (a runner option, with_options: replay.py / live.py
--aid-rule, --aid-head-min; the source names the option, with [파일럿] for a boundary value such as --aid-head-min) or
'code' (set in code without a source, e.g. in tests).

Plain Python (dataclasses, json): no numpy, OpenCV or ONNX Runtime.
"""
from __future__ import annotations

import json
import math
import numbers
from dataclasses import dataclass, field, fields, replace

from .events import AID_RULES, OWNER_BOX
from .events import PilotParams as SituationParams

PILOT = "[파일럿]"

# Mouth and jaw dials of the 52 MediaPipe blendshapes: the names of Apple ARKit's "Mouth and Jaw" group of
# ARFaceAnchor.BlendShapeLocation (MediaPipe's 52 names follow ARKit's), i.e. every name that starts with jaw or mouth.
MOUTH_AND_JAW_DIALS = (
    "jawForward", "jawLeft", "jawOpen", "jawRight", "mouthClose", "mouthDimpleLeft", "mouthDimpleRight",
    "mouthFrownLeft", "mouthFrownRight", "mouthFunnel", "mouthLeft", "mouthLowerDownLeft", "mouthLowerDownRight",
    "mouthPressLeft", "mouthPressRight", "mouthPucker", "mouthRight", "mouthRollLower", "mouthRollUpper",
    "mouthShrugLower", "mouthShrugUpper", "mouthSmileLeft", "mouthSmileRight", "mouthStretchLeft",
    "mouthStretchRight", "mouthUpperUpLeft", "mouthUpperUpRight",
)
PRIMARY_RULES = ("face_then_largest", "largest")
UNDECIDED = "정할 수 없음(결정 3 · 19): 값 묶음 곡선으로 보고"
ROLE_BOUNDARIES = ("companion_rel_dist_max", "companion_lateral_min", "behind_rel_dist_min")   # None = no value yet
SCENE_BOUNDARIES = ("seated_face_cy_min", "approach_ratio_min", "seated_head_cy_min", "head_down_pitch_min",
                    "head_approach_ratio_min")   # None = no value yet (situation.py scene tags)
SEATED_SIZE = ("seated_head_size_k", "seated_head_adj_min")   # both None = off (situation.seated_height head path)
AID_BOUNDARIES = ("aid_use_min", "aid_person_min")   # None allowed (no value); defaults: [파일럿] values from a public set
AID_HEAD_BOUNDARIES = ("aid_head_min",)   # None = no value yet (situation.aid_use under aid_rule head_centre: unknown)
STITCH_BOUNDARIES = ("stitch_shift_max", "stitch_size_max")   # None = no value yet (columns.MainUserChange: no stitch)
HAND_BOUNDARIES = ("hand_vis_min",)   # None = no value yet (columns.phone_columns: no hand box, the hand path held)
# every boundary value (a cut or a limit; not a rule switch): one given as a runner option is recorded [파일럿]
BOUNDARIES = (ROLE_BOUNDARIES + SCENE_BOUNDARIES + AID_BOUNDARIES + AID_HEAD_BOUNDARIES + STITCH_BOUNDARIES
              + HAND_BOUNDARIES)
SCENE_METHOD = ("정하는 방법 = 그 카메라 앞에서 서서 보통으로 쓰는 녹화(평가 촬영본과 따로 찍은 것)의 창 중앙값(창 길이 = "
                "값 묶음의 window_s)으로 기준선 평균 + 2 SD(Wu 외, W4A 2021의 기준선 ± 2 SD; 조사 22 §2-1 · §2-11), "
                "tools/calibrate_scene.py")
STITCH_METHOD = ("정하는 방법 = 그 카메라 앞에서 서서 보통으로 쓰는 녹화에서 같은 주 사용자 트랙의 머리 상자가 "
                 "track_max_gap_s(트랙 잇기가 건너는 가장 긴 시간) 안에 움직인 위치 차 · 크기 차(상자 하나와 그 뒤 "
                 "track_max_gap_s 안의 같은 트랙 마지막 상자)의 평균 + 2 SD(Wu 외, W4A 2021의 기준선 + 2 SD; 조사 84 §4-3 "
                 "'트랙 안 상자 변화의 위쪽 꼬리'), tools/calibrate_scene.py")

SEATED_SIZE_METHOD = ("정하는 방법 = 그 카메라 앞에서 서서 보통으로 쓰는 녹화의 자리 잡은 줄(main_user_settled)로 낸 창 "
                      "중앙값(세로 가운데, ln 높이)의 SD 비, 기울기 부호는 녹화 안 최소제곱(녹화마다 평균을 뺀 줄). 높이와 "
                      "크기를 함께 보는 생각: 휠체어 사용자를 얼굴 높이와 거리 분포로 가리는 승강기 영상 특허(US 7142694), "
                      "더 크고 낮은 상자를 휠체어 사용자로 고르는 WeHelp(arXiv 2409.12159); 조사 84 A1(크기를 감안한 높이), "
                      "tools/calibrate_scene.py")


def _p(default, source: str, unit: str = ""):
    return field(default=default, metadata={"source": source, "unit": unit})


@dataclass(frozen=True)
class PilotParams:
    """Chain values with their sources (the `source` metadata of each field; PilotParams.sources())."""

    # --- head detector (app/inference/head.py) ---------------------------------------------------------------
    head_score_min: float = _p(
        0.65, "데이터(E3b): H1 README 결과 절, Open Images 검증 전부(h1_val_all) 입력 416에서 F1이 가장 큰 점수 기준 "
              "0.65(정밀도 0.682 · 재현율 0.676). 키오스크 시점 값 아님", "score 0~1")
    head_nms_iou: float = _p(
        0.65, "관행값: YOLOX 6ddff48 yolox/exp/yolox_base.py nmsthre 기본값(H1 평가 설정과 같음)", "IoU 0~1")

    # --- optional columns (columns.py) ------------------------------------------------------------------------
    primary_rule: str = _p(
        "face_then_largest", f"{PILOT} 규칙: Face Landmarker 얼굴 중심을 품은 머리 상자 가운데 가장 큰 것, 없으면 가장 "
                             "큰 머리 상자(같으면 화면 가운데에 가까운 것). 'largest' = 늘 가장 큰 상자")
    mouth_dials: tuple = _p(
        MOUTH_AND_JAW_DIALS, "Apple ARKit ARFaceAnchor.BlendShapeLocation의 'Mouth and Jaw' 묶음(jaw · mouth로 "
                             "시작하는 이름 27개); 결정 §3 '입 움직임(jawOpen 등 입 다이얼)'")
    mouth_baseline_s: float = _p(
        2.0, f"{PILOT} 시작값: 입 다이얼의 사람별 기준선 = 직전 이만큼(초)의 얼굴 프레임 중앙값(결정 목록 2026-10-10 "
             "§16: 기준선을 뺀 창 안 변동). 뒤돌아봄 사건의 사라지기 전 고개 방향(pre_loss_yaw_deg · pre_loss_pitch_deg)도 "
             "같은 창의 화면 보는 프레임 중앙값(관측만)", "s")

    # --- head tracks and the roles of the other heads (columns.py HeadTracker, HeadPeople; 2026-11-04) -----------
    track_iou_min: float = _p(
        0.3, "관행값: SORT 공개 구현(github.com/abewley/sort, sort.py)의 iou_threshold 기본값 0.3. 논문(Bewley 외, "
             "'Simple Online and Realtime Tracking', ICIP 2016) §3.3은 최소 IoU(IOU_min)를 두지만 값은 적지 않음. 이 "
             "코드는 SORT의 연결 단계만 줄여 씀: 칼만 예측 없이 트랙의 직전 상자와 견주고, 헝가리안 대신 IoU 큰 순으로 "
             "배정", "IoU 0~1")
    track_max_gap_s: float = _p(
        1.0, f"{PILOT} 시작값: segment_s(창 결과 한 줄의 간격, {PILOT} 1.0초)와 같은 값. 이만큼 넘게 안 보인 머리 "
             "트랙은 끝나고, 주 사용자 트랙이 끝나야 새 주 사용자를 고름", "s")
    role_window_s: float = _p(
        2.0, f"{PILOT} 시작값: mouth_baseline_s(같은 사람의 직전 이만큼(초)의 중앙값, {PILOT} 2.0초)와 같은 값. 트랙마다 "
             "직전 이만큼의 상대 거리 · 옆 거리 중앙값으로 역할을 정함(조사 56 §6 '사람마다 몇 초 모아 판정')", "s")
    companion_rel_dist_max: float | None = _p(
        None, f"{UNDECIDED}. 동행자 = 상대 거리(주 사용자 머리 높이 ÷ 그 머리 높이, 주 사용자 = 1) 중앙값이 이 값 "
              "이하(결정 §3 '비슷한 크기'). 값이 없으면 동행자인지 모름", "primary head height / head height")
    companion_lateral_min: float | None = _p(
        None, f"{UNDECIDED}. 동행자 = 옆 거리(머리 중심의 가로 차 ÷ 주 사용자 머리 높이, 픽셀) 중앙값의 크기가 이 값 "
              "이상(결정 §3 '옆'). 값이 없으면 동행자인지 모름", "primary head heights")
    behind_rel_dist_min: float | None = _p(
        None, f"{UNDECIDED}. 뒤 사람 = 상대 거리 중앙값이 이 값 이상(결정 §3 '뒤쪽')이고 1보다 크며(결정 §3 '주 사용자보다 "
              "작은 상자', 값과 상관없이 늘 봄) 동행자가 아님. 값이 없으면 주 사용자보다 작은 머리가 뒤 사람인지 모름",
        "primary head height / head height")

    # --- scene tags of situation.py (seated height 1-2, face approach 2-1; 2026-11-22) ------------------------
    seated_face_cy_min: float | None = _p(
        None, f"{UNDECIDED}. 카메라마다 다름: 앉은 높이(seated_height) = 창 안 주 사용자 얼굴 중심의 세로 위치(face_cy) "
              f"중앙값이 이 값보다 큼(트리 표 3-가 1-2 '얼굴 높이 낮음'). {SCENE_METHOD}. 값이 없으면 얼굴 높이로는 "
              f"판정하지 않음(머리 탐지기를 켜고 seated_head_cy_min이 있으면 머리 상자로 판정, 그 밖에는 앉은 높이는 모름)",
        "face_cy (0 = top, 1 = bottom)")
    seated_head_cy_min: float | None = _p(
        None, f"{UNDECIDED}. 카메라마다 다름: 앉은 높이(seated_height) = 창 안 주 사용자 머리 상자(H1)의 세로 가운데 "
              f"중앙값이 이 값보다 큼(트리 표 3-가 1-2, 얼굴을 못 봐도 읽음). 얼굴 높이(seated_face_cy_min)가 먼저 판정하고, "
              f"얼굴 높이로 판정하지 못한 창(seated_face_cy_min이 없음, 주 사용자 얼굴 줄이 없음, 얼굴 줄이 모두 가까움으로 "
              f"빠짐, 줄이 적음)만 머리 탐지기를 켜고 이 값이 있으면 머리 상자로 판정. {SCENE_METHOD}. 값이 없거나 머리 "
              f"탐지기가 없으면 얼굴 높이로만 판정",
        "head-box centre y (0 = top, 1 = bottom)")
    seated_head_size_k: float | None = _p(
        None, f"{UNDECIDED}. 카메라마다 다름: 앉은 높이의 머리 상자 길을 크기를 감안한 높이로 읽는 기울기. 창 안 자리 잡은 주 "
              f"사용자(main_user_settled)의 머리 상자 세로 가운데 중앙값 - 이 값 × ln(머리 상자 높이) 중앙값을 "
              f"seated_head_adj_min과 견줌. 값 = 서서 쓰는 녹화의 창 중앙값 SD 비(세로 가운데 SD ÷ ln 높이 SD: 두 값을 "
              f"같은 무게의 표준점수로 더한 것)이고, 서서 쓰는 녹화 안(녹화마다 평균을 뺀 줄)에서 ln 높이에 대한 세로 "
              f"가운데의 기울기가 0 이하이면 0(큰 머리가 더 낮게 찍히지 않는 카메라: 높이만 읽음). {SEATED_SIZE_METHOD}. "
              f"seated_head_adj_min과 함께 있을 때만 켜지고, 켜지면 seated_head_cy_min 대신 씀. 값이 없으면 꺼짐",
        "head-box centre y per ln(head height)")
    seated_head_adj_min: float | None = _p(
        None, f"{UNDECIDED}. 카메라마다 다름: 앉은 높이의 크기 감안 머리 상자 길의 경계(seated_head_size_k 참고). 자리 잡은 "
              f"줄의 창 중앙값 점수가 이 값보다 크면 참. {SCENE_METHOD}(자리 잡은 줄의 창 점수에서). 값이 없으면 꺼짐",
        "head-box centre y - k ln(height)")
    head_down_pitch_min: float | None = _p(
        None, f"{UNDECIDED}. 카메라마다 다름: 얼굴 접근(face_approach)에서 고개 숙임을 빼는 경계. 창 안 주 사용자 "
              f"dpitch_user_deg(같은 주 사용자의 첫 얼굴 대비 고개 숙임, + = 아래: 부호는 features.head_angles_deg의 pitch, "
              f"비전 README 'CSV 열'의 고개 방향 줄; columns.PitchRef, iod_ratio_user와 같은 기준점) "
              f"중앙값(창 프레임의 face_visible_min 이상의 줄에서 낸 것)이 "
              f"이 값보다 크면 그 창은 얼굴 접근으로 세지 "
              f"않음(휴대폰 · 카운터를 보려고 숙인 것은 화면을 읽으려고 다가간 것이 아님). {SCENE_METHOD}. 값이 없으면 거르지 않음",
        "deg (+ = down)")
    head_approach_ratio_min: float | None = _p(
        None, f"{UNDECIDED}. 카메라마다 다름: 앉은 높이의 머리 상자 대신 판정에서 다가간 줄을 빼는 경계. 주 사용자 머리 상자 높이 ÷ "
              f"같은 사용자의 기준(head_ratio_user, iod_ratio_user와 같은 기준점)이 이 값보다 큰 줄은 머리 상자 세로 가운데 "
              f"중앙값에 넣지 않음(다가가면 머리가 커지고, 조작 거리에 앉은 사용자는 커지지 않음). {SCENE_METHOD}. 값이 없으면 빼지 않음",
        "head height / reference head height")
    approach_ratio_min: float | None = _p(
        None, f"{UNDECIDED}. 얼굴 접근(face_approach) = 창 안 iod_ratio_user(주 사용자의 눈 사이 거리 ÷ 기준점부터의 "
              f"중앙값) 중앙값이 이 값보다 큼(트리 표 3-가 2-1 '시작 대비 눈 사이 거리 비 커짐'). {SCENE_METHOD}. 값이 "
              "없으면 얼굴 접근은 모름", "iod_px / reference iod_px")
    stitch_shift_max: float | None = _p(
        None, f"{UNDECIDED}. 카메라마다 다름: 사용자 교체(user_changed)에서 끊긴 주 사용자 트랙을 같은 사람으로 잇는 경계 "
              "1(위치). 새 주 사용자 트랙이 앞 트랙의 마지막 머리 상자 뒤 track_max_gap_s 안에 처음 잡혔고, 그 첫 상자의 "
              "중심이 앞 트랙 마지막 상자 중심에서 떨어진 거리(가로 차 ÷ 앞 상자 폭과 세로 차 ÷ 앞 상자 높이의 유클리드 "
              "거리: R-CNN 상자 변화량 tx, ty, Girshick 외 CVPR 2014 부록 C)가 이 값 이하이고 크기(stitch_size_max)도 "
              "경계 안이면 같은 사람으로 이음(모양 없이 위치와 시간만으로 트랙을 잇는 StrongSORT AFLink, Du 외 IEEE TMM "
              f"2023과 같은 생각). {STITCH_METHOD}. 값이 없으면 잇지 않음", "box widths / heights")
    stitch_size_max: float | None = _p(
        None, f"{UNDECIDED}. 카메라마다 다름: 끊긴 주 사용자 트랙을 같은 사람으로 잇는 경계 2(크기). 새 트랙 첫 상자 "
              "높이 ÷ 앞 트랙 마지막 상자 높이의 자연로그 절댓값(R-CNN 상자 변화량 th, Girshick 외 CVPR 2014 부록 C)이 "
              f"이 값 이하. {STITCH_METHOD}. 값이 없으면 잇지 않음", "|ln(height / height)|")

    # --- walking-aid detector (app/inference/aid.py; optional input, off unless its ONNX file is given) ----------
    aid_score_min: float = _p(
        0.01, "관행값: 보조기구 탐지기 평가 설정의 점수 하한(YOLOX 평가 conf 0.01, ONNX 메타데이터 postprocess). 상자와 "
              "클래스 점수를 기록하려는 하한이고, 쓴다 · 안 쓴다를 가르는 값이 아님. aid_rule head_centre에서는 클래스마다 "
              "그 클래스 점수에 같은 하한을 씀", "score 0~1")
    aid_nms_iou: float = _p(
        0.65, "관행값: YOLOX 6ddff48 yolox/exp/yolox_base.py nmsthre 기본값(보조기구 탐지기 평가와 같은 IoU). 사람 하나에 "
              "상자 하나를 남기려고 클래스를 가리지 않고 적용. aid_rule head_centre에서는 클래스마다 그 클래스 안에서 적용"
              "(ONNX 메타데이터 postprocess의 평가 설정 'class-aware 0.65'와 같은 방식)", "IoU 0~1")
    aid_use_min: float | None = _p(
        0.350, f"{PILOT} 시작값, 공개 자료에서 잰 값: 보조기구 사용(aid_use) = 창 안 주 사용자 사람 상자의 보조기구 "
               "점수(aid_any_score: 목발 · 지팡이 · 보행기 · 휠체어의 objectness x 클래스 점수 가운데 가장 큰 값, "
               "'보조기구를 쓰는 사람') 중앙값이 이 값 초과(트리 표 3-가 1-1, 휠체어는 aid_kind로 1-2). 값 = TU Graz "
               "Crossroad Camera Dataset - Mobility Aid Users v1.0 검증 분할에서 F1이 가장 큰 점수 기준 0.3501(같은 점수 "
               "규칙 '보조기구 전체, 최댓값'; 모델 aid_det joint_416, 입력 416). 시험 분할에 그대로 적용하면 정밀도 "
               "0.698 · 재현율 0.736(사람 상자 3,966개). 그 공개 자료의 보조기구 사용자 비율에 맞춘 값이고(PMMA 검증 "
               "분할은 0.480), 키오스크 시점 값이 아님", "score 0~1")
    aid_person_min: float | None = _p(
        0.390, f"{PILOT} 시작값, 공개 자료에서 잰 값: 보조기구 탐지기의 사람 상자를 사람으로 세는 점수(objectness x "
               "가장 큰 클래스 점수)의 하한. 이 값을 넘는 상자만 '사람이 보임'(none_seen)과 주 사용자 상자 고르기에 "
               "쓰고, 그 아래 상자(aid_score_min까지)는 기록만 함. 값 = TU Graz Crossroad Camera Dataset - Mobility Aid "
               "Users v1.0 검증 분할의 '사람 아무나' 과제에서 F1이 가장 큰 점수 기준 0.38998(F1 0.813, 정밀도 0.841, "
               "재현율 0.786; 모델 aid_det joint_416, 입력 416). PMMA 검증 분할은 0.479, 키오스크 시점 값이 아님",
        "score 0~1")
    aid_rule: str = _p(
        OWNER_BOX, "규칙 스위치: 보조기구 탐지기 출력을 읽는 방법(탐지기 파일의 라벨 방식에 맞춤). owner_box(기본값, "
                   "2026-11-22부터의 규칙) = 주 사용자의 사람 상자(주 사용자 머리 상자 가운데를 품고 aid_person_min을 넘는 "
                   "사람 상자 가운데 위 끝이 머리 상자 위 끝에 가장 가까운 것)의 보조기구 점수 aid_any_score를 aid_use_min과 "
                   "견줌: 사람마다 사람 상자가 있고 클래스가 그 사람의 이동 방법인 파일(aid_det joint_416). head_centre = "
                   "pedestrian을 뺀 클래스마다 모든 anchor의 그 클래스 점수(objectness x 클래스 점수)를 aid_score_min으로 "
                   "거르고 그 클래스 안에서 aid_nms_iou로 NMS를 한 뒤 주 사용자 머리 상자 가운데를 품은 상자의 가장 큰 점수를 "
                   "내고, 클래스들 가운데 가장 큰 값(aid_head_score)을 aid_head_min과 견줌: 보조기구 사용자를 사용자와 보조기구를 "
                   "함께 두른 보조기구 클래스 상자 하나로 표시하고 그 사람에게는 pedestrian 상자가 없는 파일(키오스크 시점 "
                   "탐지기 파일; 그 파일들의 재생 도구와 같은 읽기). head_centre_carry = 머리 상자가 있는 프레임은 "
                   "head_centre와 같고, 그 값을 낸 보조기구 상자를 머리 상자가 없는 프레임에서 머리 트랙과 같은 규칙"
                   "(IoU가 가장 큰 상자, track_iou_min 이상; track_max_gap_s보다 오래 맞는 상자가 없으면 끝)으로 따라가 "
                   "그 상자의 점수를 내고, 주 사용자 머리 상자와 몸(누구의 몸이든)이 모두 track_max_gap_s보다 오래 "
                   "보이지 않으면 끝냄(주 사용자 교체가 '자리가 비지 않음'을 보는 규칙, columns.MainUserChange; "
                   "columns.AidCarry). 새 값 없이 track_iou_min · track_max_gap_s를 그대로 씀")
    aid_head_min: float | None = _p(
        None, f"{UNDECIDED}. 탐지기 파일마다 다름: aid_rule이 head_centre · head_centre_carry일 때 보조기구 사용"
              "(aid_use) = 창 안 aid_head_score 중앙값이 이 값 초과(트리 표 3-가 1-1). 키오스크 시점 탐지기 파일의 값은 "
              "아직 정하지 않음. 값이 없으면 두 읽기의 aid_use는 모름(no_value_for_model)", "score 0~1")

    # --- phone detector (app/inference/phone.py; optional input, off unless its ONNX file is given) -------------
    phone_score_min: float = _p(
        0.3, "관행값: YOLOX ONNX Runtime 데모(commit 6ddff48, demo/ONNXRuntime/onnx_inference.py)의 --score_thr 기본값 "
             "0.3(점수가 이 값 이상인 상자만 그림, yolox/utils/visualize.py). 키오스크 시점 값 아님", "score 0~1")
    phone_nms_iou: float = _p(
        0.45, "관행값: 같은 데모의 multiclass_nms(nms_thr=0.45, 클래스를 가리지 않는 판)", "IoU 0~1")
    phone_every: int = _p(
        1, "규칙: 머리 탐지기처럼 처리하는 프레임마다 돎(1). 휴대폰 길은 segment_s(1초) 구간마다 탐지가 한 번만 있어도 "
           "그 구간을 세므로, 처리 속도가 초당 f장이면 이 값은 f x segment_s 이하여야 구간마다 한 번 이상 돎(초당 "
           "10장이면 10 이하). 값 묶음으로 올리면 탐지기 비용이 그만큼 줄지만, 팀 휴대폰 테이크(초당 10장, 합성 터치 조건 C0)에서 "
           "5로 올리면 기다림이 열린 테이크가 5편 가운데 4편에서 3편으로, phone_use가 참인 창이 34개에서 14개로 "
           "줄었음(2026-11-22). 휴대폰이 있어야 하는 구간 수는 새 "
           "값을 두지 않고 같은 값 묶음의 상황 값 min_events를 다시 씀: 세 상황 태그가 근거 사건 수로 쓰는 값과 같은 "
           "규칙이고, 그 값의 출처 표시는 값 묶음 파일에, 이 읽기의 표시는 비전 README '휴대폰 입력'에 있음", "frames")
    hand_vis_min: float | None = _p(
        None, f"{UNDECIDED}. 휴대폰 손 길의 손 점 하한: 주 사용자 몸 점(Pose Landmarker)의 손 점은 visibility(그 점이 "
              "가려지지 않고 화면 안에 보일 가능성, MediaPipe landmark.py)가 이 값 이상일 때만 손 상자에 넣음. 이 값이 "
              "있으면 visibility가 없는 점(NaN)도 넣지 않음. 값이 없으면 손 점의 위치를 확인할 수 없어 손 상자를 만들지 "
              "않음: 손 길은 판정하지 않고(머리에 걸치지 않은 휴대폰은 unknown) 머리 길은 그대로 돎", "visibility 0~1")

    # --- runners (replay.py, live.py) -------------------------------------------------------------------------
    segment_s: float = _p(
        1.0, f"계약 sendFeatureWindow의 '1~3초 구간' 안에서 고른 {PILOT} 값: 창 결과 한 줄의 간격이자 터치 횟수 · "
             "measurable을 세는 구간", "s")

    # --- rule table v0 (judgment/rule_table_v0.py) -------------------------------------------------------------
    touch_span_s: float = _p(
        5.0, f"{PILOT} 시작값: 터치 단서(4-1 빗나감 · 바로 고침, 4-2 되돌아감)를 세는 최근 구간 길이", "s")
    tremor_miss_min: int = _p(
        2, f"{PILOT} 읽기: 트리 표 3-가 4-1 '빗나감 · 바로 고침 반복'의 '반복'을 2번 이상으로 읽음(최근 구간 안에서 "
           "버튼 밖 누름 뒤 그 옆 버튼을 바로 누른 횟수)", "count")
    tremor_miss_min_no_gaze: int = _p(
        3, f"{PILOT} 시작값: 고개 방향을 못 재는 창의 올린 기준(JP §0-2 '기준을 올린 확인 팝업', 트리 §4 ⑦) = 같은 "
           "횟수(버튼 밖 누름 뒤 그 옆 버튼을 바로 누른 횟수)로 tremor_miss_min보다 한 번 더", "count")
    lost_back_min: int = _p(
        1, "정의: 트리 표 3-가 4-2 '되돌아감'이 한 번이라도 있음(최근 구간 안)", "count")
    lost_pause_s: float = _p(
        8.0, f"{PILOT} 시작값: 4-2 '고른 뒤 멈춤' = 마지막 터치 뒤 이만큼 지남(남은 단계가 있는 화면)", "s")
    lost_pause_s_vision: float = _p(
        4.0, f"{PILOT} 시작값: 두리번(looking_around) 태그나 화면을 보는 고개가 있을 때 낮춘 멈춤 기준(JP §0-2 "
             "'확신을 올림' = 터치 근거 기준을 낮춤; 조정량은 기준 없음 → 값 묶음)", "s")
    no_response_s: float = _p(
        10.0, f"{PILOT} 시작값: 띄운 묻기에 반응이 없으면 무응답으로 거둠(JP §0-6 '무응답은 policy의 시간 [파일럿]')",
        "s")
    delay_notice_on: bool = _p(
        False, "평가 조건표 스위치(결정 목록 2026-10-10 §14, JP §0-2): 켜면 3-1의 허용 후보는 격려 메시지(`delay_responsibility_notice`) 하나. "
        "그 결정의 지연 책임 안내를 2026-11-17에 격려 메시지로 변경(#91)")
    defer_option_on: bool = _p(
        True, "평가 조건표 스위치(JP §0-2): 3-1의 허용 후보에 '큰 버튼 질문 미룸'을 넣음(안내가 꺼진 조건)")

    def __post_init__(self):
        for f in fields(self):
            value = getattr(self, f.name)
            if f.name == "primary_rule":
                if value not in PRIMARY_RULES:
                    raise ValueError(f"PilotParams.primary_rule must be one of {PRIMARY_RULES}, got {value!r}")
            elif f.name == "aid_rule":
                if value not in AID_RULES:
                    raise ValueError(f"PilotParams.aid_rule must be one of {AID_RULES}, got {value!r}")
            elif f.name in SEATED_SIZE:
                if value is not None and (isinstance(value, bool) or not isinstance(value, numbers.Real)
                                          or not math.isfinite(value)):
                    raise ValueError(f"PilotParams.{f.name} must be None (off) or a finite number, got {value!r}")
                if f.name == "seated_head_size_k" and value is not None and value < 0:
                    raise ValueError(f"PilotParams.seated_head_size_k is 0 or a positive weight of the head size, "
                                     f"got {value!r}")
            elif f.name in (ROLE_BOUNDARIES + SCENE_BOUNDARIES + AID_BOUNDARIES + AID_HEAD_BOUNDARIES
                            + STITCH_BOUNDARIES + HAND_BOUNDARIES):
                if value is not None and (isinstance(value, bool) or not isinstance(value, numbers.Real)
                                          or not math.isfinite(value) or value <= 0):
                    raise ValueError(f"PilotParams.{f.name} must be None (no value yet) or a finite number > 0, "
                                     f"got {value!r}")
                if f.name in AID_BOUNDARIES + AID_HEAD_BOUNDARIES + HAND_BOUNDARIES and value is not None and value > 1:
                    raise ValueError(f"PilotParams.{f.name} is a score and must be at most 1, got {value!r}")
                if f.name in ("approach_ratio_min", "head_approach_ratio_min") and value is not None and value <= 1:
                    raise ValueError(f"PilotParams.{f.name} is a size ratio to the user's own reference (1 = "
                                     f"the same size) and must be above 1, got {value!r}")
            elif f.name == "mouth_dials":
                if not value or not all(isinstance(v, str) and v for v in value):
                    raise ValueError(f"PilotParams.mouth_dials must be a non-empty list of blendshape names, got {value!r}")
            elif isinstance(f.default, bool):
                if not isinstance(value, bool):
                    raise ValueError(f"PilotParams.{f.name} must be true or false, got {value!r}")
            elif isinstance(f.default, int):
                if isinstance(value, bool) or not isinstance(value, numbers.Integral) or value < 1:
                    raise ValueError(f"PilotParams.{f.name} is a count and must be a whole number >= 1, got {value!r}")
            else:
                if isinstance(value, bool) or not isinstance(value, numbers.Real) or not math.isfinite(value) \
                        or value <= 0:
                    raise ValueError(f"PilotParams.{f.name} must be a finite number > 0, got {value!r}")
                if f.name in ("head_score_min", "head_nms_iou", "track_iou_min", "aid_score_min",
                              "aid_nms_iou", "aid_use_min", "phone_score_min", "phone_nms_iou") and value > 1:
                    raise ValueError(f"PilotParams.{f.name} is a score / IoU and must be at most 1, got {value!r}")

    @staticmethod
    def sources() -> dict:
        """{field: source text} of every field."""
        return {f.name: f.metadata["source"] for f in fields(PilotParams)}

    @staticmethod
    def pilot_fields() -> list:
        """The fields whose default value has no standard and no measured data ([파일럿] in the source)."""
        return [f.name for f in fields(PilotParams) if _is_pilot(f.metadata["source"])]

    def to_dict(self) -> dict:
        """{field: {"value", "source", "unit"}} with each field's default source (the code's view; the runners record
        Bundle.to_dict(), which names where each value came from)."""
        out = {}
        for f in fields(self):
            value = getattr(self, f.name)
            out[f.name] = {"value": list(value) if isinstance(value, tuple) else value,
                           "source": f.metadata["source"], "unit": f.metadata["unit"]}
        return out

    @classmethod
    def from_dict(cls, values: dict) -> "PilotParams":
        """Defaults overridden by plain values {field: value}; unknown names are errors. A bundle file goes through
        load_bundle, which also requires a source for every value."""
        names = {f.name for f in fields(cls)}
        unknown = sorted(set(values) - names)
        if unknown:
            raise ValueError(f"unknown chain parameter(s) {unknown}; known: {sorted(names)}")
        clean = dict(values)
        if "mouth_dials" in clean:
            clean["mouth_dials"] = tuple(clean["mouth_dials"])
        return cls(**clean)


def _is_pilot(source: str | None) -> bool:
    return isinstance(source, str) and (source.startswith(PILOT) or f" {PILOT}" in source)


SOURCED_FORM = '{"value": <value>, "source": "<where the value comes from>"}'
OPTION_SOURCE = "실행 옵션 --{}"   # the recorded source of a chain value a runner option set (Bundle.options)


def _split(section: str, entries: dict, names: list) -> tuple:
    """({field: value}, {field: source}) of one bundle section. Every entry must be {"value": v, "source": text}
    with a non-empty text; anything else raises ValueError naming the field and the required form."""
    if not isinstance(entries, dict):
        raise ValueError(f"value bundle section {section!r} must be an object {{field: {SOURCED_FORM}}}")
    unknown = sorted(set(entries) - set(names))
    if unknown:
        raise ValueError(f"value bundle section {section!r}: unknown name(s) {unknown}; known: {sorted(names)}")
    values, sources = {}, {}
    for name, entry in entries.items():
        if not isinstance(entry, dict) or "value" not in entry:
            raise ValueError(f"value bundle {section}.{name}: write it as {SOURCED_FORM}, got {entry!r}")
        extra = sorted(set(entry) - {"value", "source"})
        if extra:
            raise ValueError(f"value bundle {section}.{name}: unknown key(s) {extra}; write it as {SOURCED_FORM}")
        source = entry.get("source")
        if not isinstance(source, str) or not source.strip():
            raise ValueError(f"value bundle {section}.{name}: the source is missing or empty; write it as "
                             f"{SOURCED_FORM}")
        values[name], sources[name] = entry["value"], source
    return values, sources


@dataclass(frozen=True)
class Bundle:
    """One value bundle: the chain values and, when the file has them, the 13 situation values. sources = {field:
    source text given in the bundle file} (empty for a Bundle built in code); the chain and situation fields share no
    name, so one dict holds both. options = the chain fields a runner option set (with_options)."""
    chain: PilotParams
    situation: SituationParams | None
    bundle_id: str = ""
    note: str = ""
    path: str = ""
    sources: dict = field(default_factory=dict)
    options: tuple = ()

    def _chain_entry(self, f) -> tuple:
        """(source, origin) of one chain field: the option that set it, else the file's text, else the default's
        source when the value is the default, else None (set in code without a source). A boundary value (BOUNDARIES)
        given as an option has no standard or measured data behind it, so its source carries [파일럿] and
        pilot_fields lists it; a rule switch (aid_rule) is no value and keeps the plain option text."""
        if f.name in self.options:
            source = OPTION_SOURCE.format(f.name.replace("_", "-"))
            return (f"{source} {PILOT}" if f.name in BOUNDARIES else source), "option"
        if f.name in self.sources:
            return self.sources[f.name], "bundle"
        if getattr(self.chain, f.name) == f.default:
            return f.metadata["source"], "default"
        return None, "code"

    def pilot_fields(self) -> list:
        """The chain fields whose recorded source carries [파일럿] (an override keeps its own source)."""
        return [f.name for f in fields(self.chain) if _is_pilot(self._chain_entry(f)[0])]

    def to_dict(self) -> dict:
        """The bundle as the runners record it: chain {field: {"value", "unit", "source", "origin"}} with origin
        'bundle' | 'default' | 'option' | 'code', situation {field: {"value", "source", "origin"}} with origin
        'bundle' | 'code' (source None when the Bundle was built in code), or None without situation values."""
        chain = {}
        for f in fields(self.chain):
            value = getattr(self.chain, f.name)
            source, origin = self._chain_entry(f)
            chain[f.name] = {"value": list(value) if isinstance(value, tuple) else value, "unit": f.metadata["unit"],
                             "source": source, "origin": origin}
        situation = None
        if self.situation is not None:
            situation = {f.name: {"value": getattr(self.situation, f.name), "source": self.sources.get(f.name),
                                  "origin": "bundle" if f.name in self.sources else "code"}
                         for f in fields(self.situation)}
        return {"bundle_id": self.bundle_id, "note": self.note, "path": self.path, "chain": chain,
                "situation": situation}


def situation_from_dict(values: dict) -> SituationParams:
    """All 13 situation values as plain values, no defaults (events.PilotParams checks the ranges)."""
    names = [f.name for f in fields(SituationParams)]
    missing = [n for n in names if n not in values]
    unknown = sorted(set(values) - set(names))
    if missing or unknown:
        raise ValueError(f"situation section: missing {missing}, unknown {unknown} (all 13 events.PilotParams "
                         f"fields are needed, none has a default)")
    return SituationParams(**{n: values[n] for n in names})


def load_bundle(path: str | None) -> Bundle:
    """The value bundle at path, or the chain defaults and no situation values when path is None. Every value in the
    file must be {"value": v, "source": "..."} (module docstring)."""
    if path is None:
        return Bundle(PilotParams(), None)
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    unknown = sorted(set(data) - {"bundle_id", "note", "situation", "chain"})
    if unknown:
        raise ValueError(f"{path}: unknown top-level key(s) {unknown}")
    chain_values, sources = _split("chain", data.get("chain") or {}, [f.name for f in fields(PilotParams)])
    situation = None
    if data.get("situation") is not None:
        situation_values, situation_sources = _split("situation", data["situation"],
                                                     [f.name for f in fields(SituationParams)])
        situation = situation_from_dict(situation_values)
        sources = {**sources, **situation_sources}
    return Bundle(PilotParams.from_dict(chain_values), situation, str(data.get("bundle_id", "")),
                  str(data.get("note", "")), path, sources)


def with_options(bundle: Bundle, values: dict) -> Bundle:
    """The bundle with chain values given as runner options ({field: value}; replay.py / live.py --aid-rule,
    --aid-head-min): each replaces the file's or the default value (PilotParams checks it; an unknown name is a
    ValueError) and is recorded with origin 'option' and the option as its source, a boundary value with [파일럿]
    (Bundle.to_dict). No values: the bundle itself."""
    if not values:
        return bundle
    unknown = sorted(set(values) - {f.name for f in fields(PilotParams)})
    if unknown:
        raise ValueError(f"unknown chain parameter(s) {unknown}")
    return replace(bundle, chain=replace(bundle.chain, **values),
                   options=tuple(sorted(set(bundle.options) | set(values))))
