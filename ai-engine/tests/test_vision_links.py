"""The window output in the shape the backend's decision layer reads (contract_view.decision_situation and
observations) and the local touch entry of the live runner (touch_entry.py).

Inputs are made here (synthetic rows, fake perception, fake frames with a fake wall clock), as in
test_vision_chain.py, whose helpers are reused. No camera, no picture, no window. The backend cross-check runs the
backend's own rule table in a separate interpreter, so its `app` package does not mix with ai-engine's.
Every number below is made for these synthetic inputs and is not a proposal for a pilot value.
"""

import io
import json
import os
import subprocess
import sys
import threading
import time
import unittest
import urllib.error
import urllib.request
from contextlib import redirect_stderr
from types import SimpleNamespace

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))   # the helpers also load as tests.test_vision_links
from test_vision_chain import (AI_ENGINE_DIR, DT, FULL, HAS_CV2, HAS_NUMPY, NAN, NOT_SEEN, SKIP,  # noqa: E402
                               FakeDirection, FakeHeads, FakeModels, bundle, facing, fake_inference, rows_of, sweep,
                               yaw_schedule)

EPOCH0 = 1_800_000_000.0          # the fake wall clock of the fake camera: frame k is captured at EPOCH0 + t_s
LIVE = {**FULL, "tap_count": None, "miss_tap_count": None}   # live rows: no touch columns at frame time
ORIGIN = "http://127.0.0.1:8080"  # an order screen origin for the CORS tests (the Compose frontend's address)

BACKEND_DIR = os.path.join(os.path.dirname(AI_ENGINE_DIR), "backend")
BACKEND_RULE_TABLE = os.path.join(BACKEND_DIR, "app", "modules", "decision", "rule_table.py")

# Runs one window through backend/app/modules/decision (rule_table.decide on a fresh session state) and prints what
# the decision layer read: whether the situation is known, the evidence counts and the decision's transition.
BACKEND_SCRIPT = r"""
import json, sys
sys.path.insert(0, sys.argv[1])
from app.modules.decision.rule_table import decide, evidence_counts, situation_known
from app.modules.decision.schemas import PILOT_PARAMS, SessionState, WindowInput
inp = WindowInput(**json.load(sys.stdin))
d = decide(inp, SessionState(), PILOT_PARAMS)
print(json.dumps({"known": situation_known(inp.situation), "evidence": evidence_counts(inp.situation),
                  "transition": d.transition}))
"""
# Prints the backend's own 4-2 pause values (its PILOT_PARAMS), so the test builds its pause from them.
BACKEND_PAUSES = r"""
import json, sys
sys.path.insert(0, sys.argv[1])
from app.modules.decision.schemas import PILOT_PARAMS
print(json.dumps({"lost_pause_s": PILOT_PARAMS.lost_pause_s,
                  "lost_pause_s_vision": PILOT_PARAMS.lost_pause_s_vision}))
"""


def backend_run(script: str, fields: dict) -> dict:
    run = subprocess.run([sys.executable, "-I", "-c", script, BACKEND_DIR], input=json.dumps(fields),
                         capture_output=True, text=True, encoding="utf-8", timeout=60)
    if run.returncode != 0:
        raise AssertionError(f"backend script failed: {run.stderr}")
    return json.loads(run.stdout)


def backend_window(**fields) -> dict:
    return backend_run(BACKEND_SCRIPT, fields)


def looking_around_rows():
    """Two off-screen sweeps, no touch on any row, body still, nobody behind: looking_around at 2.7 s."""
    return rows_of(facing(5), sweep(+1), facing(5), sweep(-1), facing(10))


@unittest.skipUnless(HAS_NUMPY, SKIP)
class DecisionViewTests(unittest.TestCase):
    def test_the_contract_view_adds_the_backend_shape_and_keeps_its_own_keys(self):
        from app.modules.vision.chain import WindowJudge
        from app.modules.vision.situation import SCENE_TAGS
        rows = looking_around_rows()
        rec = WindowJudge(bundle()).evaluate(rows, rows[-1]["t_s"])
        ext = rec["contract"]["extension"]
        sit = rec["situation"]
        self.assertEqual(ext["decision_situation"], {"name": sit["name"], "evidence": sit["evidence"],
                                                     "confidence": sit["confidence"]})
        self.assertEqual(ext["decision_situation"]["name"], "looking_around")
        self.assertEqual(ext["situation"]["tag"], "looking_around")               # the replay tools' keys stay
        self.assertEqual(ext["situation"]["evidence_ids"], sit["evidence_ids"])
        self.assertEqual(ext["observations"]["gaze"], rec["vision"]["facing_screen"])
        self.assertIs(ext["observations"]["face_seen"], True)
        self.assertEqual([t["name"] for t in ext["observations"]["scene_tags"]], list(SCENE_TAGS))
        self.assertEqual([(t["status"], t["unknown_reason"]) for t in ext["observations"]["scene_tags"]],
                         [(t["status"], t["unknown_reason"]) for t in sit["tags"]])

    def test_without_a_value_bundle_the_view_says_unknown_and_has_no_scene_tags(self):
        from app.modules.vision.chain import WindowJudge
        rows = looking_around_rows()
        ext = WindowJudge(bundle(situation=False)).evaluate(rows, rows[-1]["t_s"])["contract"]["extension"]
        self.assertEqual(ext["decision_situation"], {"name": "unknown", "evidence": [], "confidence": "unknown"})
        self.assertEqual(ext["observations"]["scene_tags"], [])
        self.assertIsNone(ext["observations"]["gaze"])                            # no values: gaze cannot be told

    def test_face_seen_is_false_on_a_segment_without_a_face(self):
        from app.modules.vision.chain import WindowJudge
        rows = rows_of([(30, {"face_state": "못 봄", "yaw_deg": float("nan"), "face_cx": float("nan")})])
        ext = WindowJudge(bundle()).evaluate(rows, rows[-1]["t_s"])["contract"]["extension"]
        self.assertIs(ext["observations"]["face_seen"], False)


@unittest.skipUnless(HAS_NUMPY and os.path.isfile(BACKEND_RULE_TABLE), "numpy or the backend's rule table missing")
class BackendReadsTheViewTests(unittest.TestCase):
    """The backend's rule table in this tree reads the new view as a known situation with its evidence counts; the
    old keys (tag, evidence_ids) it reads as no situation. The pause after choosing lies between the backend's two
    4-2 pause values (read from its PILOT_PARAMS, so the test follows them): with the new view a decision opens (the
    looking_around tag lowers the pause; gaze left unknown so that only the tag can), with the old keys none does.
    Which support opens is the backend's own tests' matter (backend/app/modules/decision/tests)."""

    @classmethod
    def setUpClass(cls):
        cls.pauses = backend_run(BACKEND_PAUSES, {})

    def setUp(self):
        from app.modules.vision.chain import WindowJudge
        rows = looking_around_rows()
        self.ext = WindowJudge(bundle()).evaluate(rows, rows[-1]["t_s"])["contract"]["extension"]
        low, high = self.pauses["lost_pause_s_vision"], self.pauses["lost_pause_s"]
        self.assertLess(low, high)                          # the lowered pause is below the plain one
        self.window = {"t": 10.0, "measurable": True, "screen": "menu", "steps_left": 2, "gaze": None,
                       "pause_s": (low + high) / 2.0, "backs_recent": 0}   # between the two: no value of its own

    def test_the_new_view_is_a_known_situation_and_opens_a_decision(self):
        out = backend_window(**self.window, situation=self.ext["decision_situation"])
        self.assertTrue(out["known"])
        self.assertEqual(out["evidence"], {"dwell_no_touch": 1, "yaw_sweep_offscreen": 2})
        self.assertNotEqual(out["transition"], "none")

    def test_the_old_keys_read_as_no_situation(self):
        out = backend_window(**self.window, situation=self.ext["situation"])
        self.assertFalse(out["known"])
        self.assertEqual(out["evidence"], {})
        self.assertEqual(out["transition"], "none")                       # below the unlowered pause


# --- the touch entry ----------------------------------------------------------------------------------------------
# Keys of a vision value: none of them may appear in any answer of the touch entry (the order screen gets no vision).
VISION_KEYS = frozenset({"situation", "decision_situation", "tags", "scene_tags", "observations", "gaze",
                         "facing_screen", "face_seen", "vision", "measurable", "unknown_reason", "evidence"})


def vision_keys(value) -> set:
    """The vision keys anywhere in a JSON value."""
    if isinstance(value, dict):
        return (set(value) & VISION_KEYS).union(*(vision_keys(v) for v in value.values()))
    if isinstance(value, list):
        return set().union(*(vision_keys(v) for v in value))
    return set()


def iso_at(t: float) -> str:
    from app.modules.vision.touch_entry import iso
    return iso(EPOCH0 + t)


def window_body(t0, t1, tap=0, miss=0, back=0, **extra):
    """A touch window (t0, t1] of the fake clock, as the order screen sends it."""
    return {"window_start": iso_at(t0), "window_end": iso_at(t1), "screen_id": "menu",
            "touch": {"tap_count": tap, "miss_tap_count": miss, "repeat_tap_count": 0, "back_count": back,
                      "dwell_ms": 0}, **extra}


def camera_frame(row):
    """The frame behind a synthetic row: its camera time and its wall time on the fake clock."""
    return SimpleNamespace(t_s=row["t_s"], epoch_s=EPOCH0 + row["t_s"])


def timed_frames(n, size=(120, 160)):
    """Fake camera frames with a wall time (sources.Frame.epoch_s) on the fake clock."""
    import numpy as np
    from app.modules.vision.sources import Frame
    img = np.full((size[0], size[1], 3), 127, np.uint8)
    return [Frame(i, round(i * DT, 6), img, str(i), 0.0, EPOCH0 + i * DT) for i in range(n)]


def entry(rows=(), b=None):
    """A touch entry fed with the rows of a fake camera; its log lines in .lines."""
    from app.modules.vision.touch_entry import TouchEntry
    lines = []
    svc = TouchEntry(b or bundle(), log=lines.append)
    for row in rows:
        svc.add_row(row, camera_frame(row))
    svc.lines = lines
    return svc


def reporting(frames_, svc, at):
    """The frames, with the touch windows at[i] (a list of bodies) sent to the entry just before frame i is
    processed, as the order screen sends a window when it ends."""
    for frame in frames_:
        for body in at.get(frame.index, ()):
            code, _ = svc.receive(body)
            assert code == 202, (code, body)
        yield frame


def wait_until(check, seconds=10.0) -> bool:
    """Polls check() until it holds or `seconds` pass (the 10 s the tests' HTTP calls allow); whether it held."""
    deadline = time.monotonic() + seconds
    while not check() and time.monotonic() < deadline:
        time.sleep(0.01)
    return bool(check())


LONG_WAIT = 30.0   # test value: an answer bound (TouchEntry.settle_s) longer than the 10 s the tests' HTTP calls wait,
                   # so an answer that waited for the bound shows up as a timeout, however loaded the machine is


@unittest.skipUnless(HAS_NUMPY, SKIP)
class ParseRequestTests(unittest.TestCase):
    def test_a_touch_window_is_read_and_checked(self):
        from app.modules.vision.touch_entry import parse_request
        req = parse_request(window_body(0.7, 2.7, tap=2, session_id="s1", wait_ms=150))   # other keys are ignored
        self.assertAlmostEqual(req.start, EPOCH0 + 0.7)
        self.assertAlmostEqual(req.end, EPOCH0 + 2.7)
        self.assertEqual(req.touch, {"tap_count": 2, "miss_tap_count": 0, "back_count": 0})
        self.assertEqual((req.session, req.screen), ("s1", "menu"))
        no_screen = {k: v for k, v in window_body(0.7, 2.7).items() if k != "screen_id"}
        self.assertEqual((parse_request(no_screen).session, parse_request(no_screen).screen), (None, None))
        bad = [[], {**window_body(0, 2), "window_end": "2027-01-15T08:00:02"},     # no zone
               window_body(2, 2), window_body(2, 1), {**window_body(0, 2), "touch": None},
               window_body(0, 2, tap=True), window_body(0, 2, tap=1.0), window_body(0, 2, miss=-1),
               {**window_body(0, 2), "touch": {"tap_count": 0, "miss_tap_count": 0}},   # no back_count
               window_body(0, 2, session_id=""), window_body(0, 2, session_id=3),
               {**window_body(0, 2), "screen_id": ""}, {**window_body(0, 2), "screen_id": 3}]
        for body in bad:
            with self.assertRaises(ValueError, msg=repr(body)):
                parse_request(body)


@unittest.skipUnless(HAS_NUMPY, SKIP)
class LiveTouchTests(unittest.TestCase):
    def test_sessions_presses_and_pruning(self):
        from app.modules.vision.touch_entry import LiveTouch
        tl = LiveTouch()
        zero = {"tap_count": 0, "miss_tap_count": 0, "back_count": 0}
        self.assertEqual((tl.session_at(5.0), tl.session_since(5.0), tl.last_press(5.0)), (None, None, None))
        self.assertIsNone(tl.counts(0.0, 1.0))                     # never known at frame time
        tl.report(0.0, 2.0, zero, "a")
        tl.report(2.0, 4.0, {**zero, "tap_count": 1}, "a")
        self.assertEqual((tl.session_at(1.0), tl.session_since(1.0)), ("a", 0.0))   # the first session is cut too
        self.assertEqual((tl.last_press(3.9), tl.last_press(4.0)), (None, 4.0))      # the window's end
        tl.report(2.0, 4.0, zero, "a")                             # a repeated window replaces its report
        self.assertEqual((len(tl.snapshot()), tl.presses, tl.last_press(5.0)), (2, {}, None))   # and its press
        tl.report(6.0, 8.0, zero, "b")
        self.assertEqual((tl.session_at(6.0), tl.session_at(6.1), tl.session_since(7.0)), ("a", "b", 6.0))
        self.assertEqual(tl.session_since(6.0), 0.0)               # (6, 8] holds the times after 6.0: still a's
        tl.report(8.0, 10.0, {**zero, "tap_count": 2}, "b")
        tl.prune(9.0)
        self.assertEqual([(r.t0, r.t1) for r in tl.snapshot()], [(8.0, 10.0)])
        self.assertEqual((tl.presses, tl.sessions), ({"b": [10.0]}, [("b", 6.0)]))   # a ended before the kept rows
        tl.prune(11.0)
        self.assertEqual((tl.snapshot(), tl.presses), ([], {"b": [10.0]}))   # the last press stays as b's anchor

    def test_a_replaced_report_takes_its_press_with_it(self):
        from app.modules.vision.touch_entry import LiveTouch
        tl = LiveTouch()
        one, zero = {"tap_count": 1, "miss_tap_count": 0, "back_count": 0}, {"tap_count": 0, "miss_tap_count": 0,
                                                                             "back_count": 0}
        tl.report(0.0, 2.0, one, "a")
        tl.report(0.0, 2.0, one, "a")                              # the same window again: no second anchor
        self.assertEqual(tl.presses, {"a": [2.0]})
        tl.report(0.0, 2.0, zero, "a")                             # corrected to no press: no stale anchor
        self.assertEqual((tl.presses, tl.last_press(9.0)), ({}, None))
        tl.report(2.0, 4.0, one, "a")
        tl.prune(5.0)                                              # its rows left: the press stays as the anchor
        self.assertEqual((tl.presses, tl.last_press(9.0), tl.snapshot()), ({"a": [4.0]}, 4.0, []))
        tl.report(6.0, 8.0, one, "a")
        self.assertEqual(tl.presses, {"a": [4.0, 8.0]})

    def test_a_day_of_orders_keeps_the_session_lists_bounded(self):
        """One session per 10 s, two 2 s windows each (a press in the second), the kept rows 7.5 s back (the test
        bundle's keep_s): the lists keep the session at the earliest kept time and the later ones with their anchors,
        and the lookups stay right."""
        from app.modules.vision.touch_entry import LiveTouch
        tl = LiveTouch()
        zero = {"tap_count": 0, "miss_tap_count": 0, "back_count": 0}
        sizes = []
        for i in range(200):
            tl.report(10.0 * i, 10.0 * i + 2.0, zero, f"s{i}")
            tl.report(10.0 * i + 2.0, 10.0 * i + 4.0, {**zero, "tap_count": 1}, f"s{i}")
            tl.prune(10.0 * i + 4.0 - 7.5)
            sizes.append((len(tl.sessions), len(tl.anchors), len(tl.presses)))
            self.assertEqual((tl.session_at(10.0 * i + 3.0), tl.session_since(10.0 * i + 3.0),
                              tl.touch_until(f"s{i}", 10.0 * i), tl.last_press(10.0 * i + 3.0), tl.last_press(10.0 * i + 4.0)),
                             (f"s{i}", 10.0 * i, 10.0 * i + 4.0, None, 10.0 * i + 4.0))
        self.assertEqual([max(s[k] for s in sizes) for k in range(3)], [2, 1, 2])
        tl.report(1993.0, 1995.0, zero, "s198")                    # a late window of the previous order
        tl.prune(1990.0)
        self.assertIn("s198", dict(tl.sessions))                   # kept while a kept report names it
        tl.prune(2000.0)
        self.assertEqual([s for s, _ in tl.sessions], ["s199"])

    def test_a_late_first_window_of_a_new_session_moves_its_start(self):
        """Session a's windows end at 2.0; b's first two 1 s windows arrive in reverse order. Once both are in, b holds
        the times after 2.0 (the start of its earliest window), so the end of b's first window is b's."""
        from app.modules.vision.touch_entry import LiveTouch
        tl = LiveTouch()
        zero = {"tap_count": 0, "miss_tap_count": 0, "back_count": 0}
        for t0 in (-1.0, 0.0, 1.0):
            tl.report(t0, t0 + 1.0, zero, "a")
        tl.report(3.0, 4.0, zero, "b")
        self.assertEqual((tl.session_at(3.0), tl.session_since(3.5)), ("a", 3.0))   # b's first window not in yet
        tl.report(2.0, 3.0, {**zero, "tap_count": 1}, "b")
        self.assertEqual([tl.session_at(t) for t in (2.0, 2.1, 3.0, 3.5)], ["a", "b", "b", "b"])
        self.assertEqual((tl.session_since(3.0), tl.session_since(2.0)), (2.0, -1.0))
        self.assertEqual(tl.last_press(3.0), 3.0)                  # b's own press

    def test_the_touch_a_segment_waits_for_has_no_gap(self):
        """touch_until(session, t): the end of the session's touch received without a gap from t on. The windows of a
        run follow one another on the order screen's clock as sent, so a shared boundary that the camera-axis mapping
        moves slightly is no gap; a window not received is one, and another session's windows do not count."""
        from app.modules.vision.touch_entry import LiveTouch
        tl = LiveTouch()
        zero = {"tap_count": 0, "miss_tap_count": 0, "back_count": 0}
        tl.report(0.0, 1.0, zero, "a", wall=(100.0, 101.0))
        tl.report(1.0001, 2.0, zero, "a", wall=(101.0, 102.0))      # mapped with a later frame's offset
        tl.report(3.0, 4.0, zero, "a", wall=(103.0, 104.0))         # (2, 3] not received
        tl.report(2.0, 3.0, zero, "b", wall=(102.0, 103.0))         # another session's window
        st = tl.state()
        self.assertEqual([st.touch_until("a", t) for t in (0.0, 0.5, 1.0, 1.5, 2.0, 3.0, 3.5, 4.0)],
                         [2.0, 2.0, 2.0, 2.0, None, 4.0, 4.0, None])
        self.assertIsNone(st.touch_until("c", 0.0))
        tl.report(2.0, 3.0, zero, "a", wall=(102.0, 103.0))         # the missing window arrives late
        self.assertEqual(tl.state().touch_until("a", 0.0), 4.0)

    def test_a_press_counts_for_its_own_session_also_after_pruning(self):
        """Session a's window (0, 1] has a press and ends where b's first window (1, 2], with none, starts: b has had
        no press, also once a's report has left with its rows. A pruned press stays with its own session."""
        from app.modules.vision.touch_entry import LiveTouch
        one, zero = {"tap_count": 1, "miss_tap_count": 0, "back_count": 0}, {"tap_count": 0, "miss_tap_count": 0,
                                                                             "back_count": 0}
        tl = LiveTouch()
        tl.report(0.0, 1.0, one, "a")
        tl.report(1.0, 2.0, zero, "b")
        self.assertEqual([(tl.session_at(t), tl.last_press(t)) for t in (1.0, 1.5, 2.0)],
                         [("a", 1.0), ("b", None), ("b", None)])
        tl.prune(1.5)                                               # a's report and session leave
        self.assertEqual(([r.session for r in tl.snapshot()], tl.last_press(1.5), tl.last_press(9.0)), (["b"], None, None))
        tl.report(2.0, 3.0, one, "b")
        self.assertEqual(tl.last_press(3.0), 3.0)
        tl = LiveTouch()                                            # a's session still kept when its report leaves
        tl.report(0.0, 1.0, one, "a")
        tl.report(1.0, 2.0, zero, "a")
        tl.report(2.0, 3.0, zero, "b")
        tl.prune(1.5)
        self.assertEqual((tl.last_press(1.8), tl.last_press(2.5)), (1.0, None))   # a's frames keep a's anchor


@unittest.skipUnless(HAS_NUMPY, SKIP)
class PlaceTouchTests(unittest.TestCase):
    def setUp(self):
        from app.modules.vision.touch_entry import Report
        self.R = Report
        self.rows = rows_of(facing(60), extra=LIVE)               # 0.0 .. 5.9 s

    def place(self, reports, w0=1.0, w1=4.0):
        from app.modules.vision.touch_entry import place_touch
        out = place_touch(self.rows, reports, w0, w1)
        return {round(r["t_s"], 1): (r["tap_count"], r["miss_tap_count"]) for r in out}

    def test_zero_windows_give_zero_and_rows_outside_stay_blank(self):
        got = self.place([self.R(-2.0, 0.0, 0, 0, 0, None), self.R(0.0, 2.0, 0, 0, 0, None),
                          self.R(2.0, 4.0, 0, 0, 0, None)])
        self.assertTrue(all(got[t] == (0, 0) for t in got if 1.0 <= t <= 4.0))
        self.assertTrue(all(got[t] == (None, None) for t in got if t < 1.0 or t > 4.0))
        self.assertIsNone(self.rows[20]["tap_count"])              # rows are copied, not changed in place

    def test_a_window_with_presses_inside_puts_them_on_its_last_row(self):
        got = self.place([self.R(0.0, 2.0, 0, 0, 0, None), self.R(2.0, 4.0, 2, 1, 0, None)])
        self.assertEqual(got[4.0], (2, 1))
        self.assertTrue(all(got[t] == (None, None) for t in got if 2.0 < t < 4.0))
        self.assertTrue(all(got[t] == (0, 0) for t in got if 1.0 <= t <= 2.0))
        got = self.place([self.R(2.0, 4.0, 2, 0, 0, None)])
        self.assertEqual((got[4.0], got[3.0]), ((2, 0), (None, 0)))   # no miss anywhere: misses are 0

    def test_one_second_reports_put_each_count_on_their_last_row(self):
        """Reports of 1 s (the order screen's window: 2 s on main, 1 s with #107): each count sits on the last row of
        its own report, the other rows of a report with a press stay blank."""
        got = self.place([self.R(0.0, 1.0, 0, 0, 0, None), self.R(1.0, 2.0, 1, 0, 0, None),
                          self.R(2.0, 3.0, 2, 1, 0, None), self.R(3.0, 4.0, 0, 0, 0, None)])
        self.assertEqual((got[2.0], got[3.0]), ((1, 0), (2, 1)))
        self.assertTrue(all(got[t] == (None, 0) for t in got if 1.0 < t < 2.0))    # where in (1, 2] was the press?
        self.assertTrue(all(got[t] == (None, None) for t in got if 2.0 < t < 3.0))
        self.assertTrue(all(got[t] == (0, 0) for t in got if t == 1.0 or 3.0 < t <= 4.0))

    def test_a_window_across_the_start_gaps_and_overlaps_stay_blank(self):
        got = self.place([self.R(0.0, 2.0, 1, 0, 0, None), self.R(2.0, 4.0, 0, 0, 0, None)])
        self.assertTrue(all(got[t] == (None, 0) for t in got if 1.0 <= t <= 2.0))   # where was the press?
        got = self.place([self.R(2.5, 4.0, 0, 0, 0, None)])
        self.assertTrue(all(got[t] == (None, None) for t in got if 1.0 <= t <= 2.5))   # no report: not measured
        got = self.place([self.R(1.0, 3.0, 0, 0, 0, None), self.R(2.0, 4.0, 0, 0, 0, None)])
        self.assertEqual((got[2.5], got[1.5], got[3.5]), ((None, None), (0, 0), (0, 0)))

    def test_the_no_touch_tags_need_reported_windows(self):
        from app.modules.vision.chain import unknown_reasons
        from app.modules.vision.situation import assess
        from app.modules.vision.touch_entry import place_touch
        sp = bundle().situation
        rows = rows_of(facing(5), sweep(+1), facing(5), sweep(-1), facing(10), extra=LIVE)
        t = rows[-1]["t_s"]
        zero = [self.R(-3.5, -1.3, 0, 0, 0, None), self.R(-1.3, 0.7, 0, 0, 0, None), self.R(0.7, t, 0, 0, 0, None)]
        name = (lambda rs: assess(rs, t, sp, landmarker_num_faces=1)[0]["name"])
        self.assertEqual(name(place_touch(rows, zero, t - sp.window_s, t)), "looking_around")
        self.assertEqual(name(rows), "unknown")
        reasons = unknown_reasons(rows, t, sp)
        self.assertIn("column:tap_count", {m for r in reasons for m in r.get("missing", [])})
        pressed = zero[:2] + [self.R(0.7, t, 1, 0, 0, None)]
        self.assertNotEqual(name(place_touch(rows, pressed, t - sp.window_s, t)), "looking_around")

    def test_the_entry_places_the_windows_it_receives(self):
        """The bodies the order screen sends become the same reports the tests above place (fake clock: camera
        time = wall time - EPOCH0), with their times as sent."""
        rows = rows_of(facing(60), extra=LIVE)
        svc = entry(rows)
        for body in (window_body(0.0, 2.0), window_body(2.0, 4.0, tap=2, miss=1, session_id="s1")):
            self.assertEqual(svc.receive(body), (202, {"status": "accepted"}))
        self.assertEqual(svc.touch.snapshot(), [self.R(0.0, 2.0, 0, 0, 0, None, "menu", EPOCH0, EPOCH0 + 2.0),
                                                self.R(2.0, 4.0, 2, 1, 0, "s1", "menu", EPOCH0 + 2.0, EPOCH0 + 4.0)])
        got = self.place(svc.touch.snapshot())
        self.assertEqual(got[4.0], (2, 1))
        self.assertTrue(all(got[t] == (0, 0) for t in got if 1.0 <= t <= 2.0))

    def test_a_press_in_a_window_without_camera_frames_stays_in_the_judgment(self):
        """(1, 2] has one press and no camera frame: its count goes on the first row after it, the row whose time
        since the previous row holds the window (as FrameChain counts a touch log per row), so the window still sees
        the press; with no row after it in the situation window, on the last row before it."""
        from app.modules.vision.events import window_any_tap
        from app.modules.vision.touch_entry import place_touch
        reports = [self.R(0.0, 1.0, 0, 0, 0, None), self.R(1.0, 2.0, 1, 1, 0, None), self.R(2.0, 3.0, 0, 0, 0, None)]
        full = rows_of(facing(31), extra=LIVE)                     # 0.0 .. 3.0 s
        gap = [r for r in full if not 1.0 < r["t_s"] <= 2.0]       # no camera frame in (1, 2]
        for rows in (full, gap):
            self.assertIs(window_any_tap(place_touch(rows, reports, 0.0, 3.0), (0.0, 3.0)), True)
        got = {round(r["t_s"], 1): (r["tap_count"], r["miss_tap_count"]) for r in place_touch(gap, reports, 0.0, 3.0)}
        self.assertEqual((got[1.0], got[2.1], got[2.2]), ((0, 0), (1, 1), (0, 0)))
        end = [r for r in gap if r["t_s"] <= 2.0]                   # the window ends with (1, 2]: no row after it
        got = {round(r["t_s"], 1): r["tap_count"] for r in place_touch(end, reports[:2], 0.0, 2.0)}
        self.assertEqual((got[0.9], got[1.0]), (0, 1))


@unittest.skipUnless(HAS_NUMPY, SKIP)
class TouchEntryTests(unittest.TestCase):
    def test_neighbouring_windows_share_their_boundary_with_a_jittered_clock(self):
        """The frame's wall time and camera time are two clock reads, so their difference jitters by up to the wall
        clock's tick (here a synthetic jitter of up to 16 ms). The 1 s windows of 60 s, each sent at the first frame
        after its end, are placed with one offset for the run, so every row inside them has exactly one window and a
        count (0 here); with the offset of each request's latest frame the rows at the seams were blank. The placement
        is absolute: window (k, k + 1] of the wall clock lies at (k - j, k + 1 - j] on the camera axis, j = the first
        frame's jitter (the run's offset is EPOCH0 + j), and wall() maps it back to EPOCH0 + k."""
        import random
        from app.modules.vision.touch_entry import place_touch
        rng = random.Random(7)
        rows = rows_of(facing(604), extra=LIVE)
        for k, row in enumerate(rows):
            row["t_s"] = round(0.0993 * k, 4)          # about 10 frames/s, sliding against the window boundaries
        svc = entry()
        sent, kept, first = 0, {}, None
        for row in rows:
            jitter = rng.uniform(0.0, 0.016)           # synthetic test input, not a measurement
            first = jitter if first is None else first
            svc.add_row(row, SimpleNamespace(t_s=row["t_s"], epoch_s=EPOCH0 + row["t_s"] + jitter))
            while sent + 1 <= row["t_s"]:              # a window has ended: the order screen sends it
                self.assertEqual(svc.receive(window_body(sent, sent + 1.0))[0], 202)
                kept.update({(r.t0, r.t1): r for r in svc.touch.snapshot()})   # the entry prunes old reports
                sent += 1
        reports = sorted(kept.values(), key=lambda r: r.t0)
        w0, w1 = reports[0].t1, reports[-1].t0        # the rows between the first and the last window's inner bounds
        placed = place_touch(rows, reports, w0, w1)
        blank = [r["t_s"] for r in placed if w0 <= r["t_s"] <= w1 and r["tap_count"] is None]
        self.assertGreater(sent, 55)
        self.assertEqual(blank, [])
        self.assertEqual(len(reports), sent)
        for k, r in enumerate(reports):                # within the 4-decimal rounding of camera times and float error
            self.assertAlmostEqual(r.t0, k - first, delta=1e-4)
            self.assertAlmostEqual(r.t1, k + 1.0 - first, delta=1e-4)
            self.assertAlmostEqual(svc.wall(r.t0), EPOCH0 + k, delta=1e-4)

    def test_a_touch_window_is_accepted_and_kept(self):
        svc = entry(rows_of(facing(30), extra=LIVE))
        self.assertEqual(svc.receive(window_body(0.7, 2.7, tap=1, session_id="s1")), (202, {"status": "accepted"}))
        self.assertEqual([(r.t0, r.t1, r.tap, r.session, r.screen) for r in svc.touch.snapshot()],
                         [(0.7, 2.7, 1, "s1", "menu")])
        status = svc.status()
        self.assertEqual(status["touch"], {"windows": 1, "last": {"window_start": iso_at(0.7),
                                                                   "window_end": iso_at(2.7),
                                                                   "session_id": "s1", "screen_id": "menu"}})
        self.assertEqual((status["status"], status["frames"]), ("running", 30))
        self.assertEqual(len(svc.lines), 1)

    def test_before_the_first_frame_and_after_the_stop_a_window_is_refused(self):
        svc = entry()
        code, out = svc.receive(window_body(0.0, 2.0))
        self.assertEqual((code, out["status"]), (503, "refused"))
        self.assertIn("no camera frame yet", out["reason"])
        for row in rows_of(facing(30), extra=LIVE):
            svc.add_row(row, camera_frame(row))
        svc.stop("--seconds reached")
        code, out = svc.receive(window_body(1.0, 2.9))
        self.assertEqual((code, out["status"]), (503, "refused"))
        self.assertIn("--seconds reached", out["reason"])
        self.assertEqual((svc.touch.snapshot(), svc.status()["status"]), ([], "stopped"))

    def test_a_malformed_body_is_refused_with_its_reason(self):
        svc = entry(rows_of(facing(30), extra=LIVE))
        code, out = svc.receive({"window_start": "now"})
        self.assertEqual((code, out["status"]), (400, "refused"))
        self.assertIn("window_start", out["reason"])
        with self.assertRaises(ValueError):
            svc.add_row({"t_s": 0.0}, SimpleNamespace(t_s=0.0, epoch_s=None))

    def test_the_reports_are_kept_as_long_as_the_rows(self):
        rows = rows_of(facing(200), extra=LIVE)                     # to 19.9 s; keep_s = 6 + 0.5 + 1 = 7.5 s here
        svc = entry(rows[:50])
        svc.receive(window_body(3.0, 5.0))
        for row in rows[50:]:
            svc.add_row(row, camera_frame(row))
        self.assertEqual(svc.keep_s, 7.5)
        self.assertEqual(svc.touch.snapshot(), [])                  # ended before the kept rows
        self.assertEqual(svc.status()["camera"]["kept_from_at"], iso_at(12.4))

    def test_the_runners_window_reads_the_reported_touch_as_a_replay_reads_its_log(self):
        """The rows of the runner's window with the touch the entry received give the situation a replay gives on
        the same rows with zero touch on every row; without a reported window it cannot tell."""
        from app.modules.vision.chain import WindowJudge
        rows = rows_of(facing(5), sweep(+1), facing(5), sweep(-1), facing(10), extra=LIVE)
        t = rows[-1]["t_s"]
        svc = entry(rows)
        unknown = WindowJudge(bundle()).evaluate(svc.window_rows(rows, t), t)["situation"]
        self.assertEqual(unknown["name"], "unknown")
        self.assertIn("column:tap_count", {m for r in unknown["unknown_reason"] for m in r.get("missing", [])})
        for t0, t1 in ((-3.5, -1.3), (-1.3, 0.7), (0.7, t)):
            svc.receive(window_body(t0, t1))
        live = WindowJudge(bundle()).evaluate(svc.window_rows(rows, t), t)
        replay = WindowJudge(bundle()).evaluate(rows_of(facing(5), sweep(+1), facing(5), sweep(-1), facing(10)), t)
        self.assertEqual(live["situation"], replay["situation"])
        self.assertEqual(live["situation"]["name"], "looking_around")
        self.assertEqual(live["contract"]["extension"]["decision_situation"],
                         replay["contract"]["extension"]["decision_situation"])

    def test_a_new_session_reads_only_its_own_rows(self):
        """Two sweeps before 3.0 s, facing after: the window at 5.0 is looking_around in the first session and not in
        a session that starts at 3.0 s, whose window does not read the sweeps."""
        from app.modules.vision.chain import WindowJudge
        rows = rows_of(facing(5), sweep(+1), facing(5), sweep(-1), facing(36), extra=LIVE)   # to 5.3 s
        names = {}
        for second in ("a", "b"):
            svc = entry(rows)
            for t0, t1 in ((-3.0, -1.0), (-1.0, 1.0), (1.0, 3.0)):
                svc.receive(window_body(t0, t1, session_id="a"))
            svc.receive(window_body(3.0, 5.0, session_id=second))
            read = svc.window_rows(rows, 5.0)
            names[second] = WindowJudge(bundle()).evaluate(read, 5.0)["situation"]["name"]
            self.assertEqual(min(r["t_s"] for r in read), 0.0 if second == "a" else 3.1)
        self.assertEqual((svc.touch.session_since(5.0), svc.touch.session_at(5.0)), (3.0, "b"))
        self.assertEqual(names["a"], "looking_around")
        self.assertNotEqual(names["b"], "looking_around")

    def test_the_first_session_after_the_start_is_cut_too(self):
        """The runner saw the two sweeps before any session; the first session starts at 3.0 s, so its window at 5.0
        reads only its own rows, and every one of them has its touch (no rows from before the session)."""
        from app.modules.vision.chain import WindowJudge
        from app.modules.vision.events import window_any_tap
        rows = rows_of(facing(5), sweep(+1), facing(5), sweep(-1), facing(36), extra=LIVE)   # to 5.3 s
        svc = entry(rows)
        svc.receive(window_body(3.0, 5.0, session_id="s1"))           # the first touch window after the start
        read = svc.window_rows(rows, 5.0)
        self.assertEqual((svc.touch.session_since(5.0), min(r["t_s"] for r in read)), (3.0, 3.1))
        self.assertIs(window_any_tap(read, (5.0 - bundle().situation.window_s, 5.0)), False)   # touch known
        self.assertNotEqual(WindowJudge(bundle()).evaluate(read, 5.0)["situation"]["name"], "looking_around")
        self.assertIsNone(svc.touch.session_since(3.0))              # (3, 5] holds the times after 3.0

    def test_a_new_sessions_window_reads_its_own_rows_and_touch_when_its_first_windows_come_reversed(self):
        """Session a's 1 s windows end at 2.0; b's (3, 4] comes before (2, 3], which has b's press, and a late window
        of a overlaps b's first second with a press of a's. The window at 3.0 is b's and reads b's rows (after 2.0)
        and b's reports only: b's press, and nothing of a's."""
        rows = rows_of(facing(40), extra=LIVE)                       # 0.0 .. 3.9 s
        svc = entry(rows)
        for t0 in (-1.0, 0.0, 1.0):
            svc.receive(window_body(t0, t0 + 1.0, session_id="a"))
        svc.receive(window_body(3.0, 4.0, session_id="b"))
        svc.receive(window_body(2.0, 3.0, tap=1, session_id="b"))
        svc.receive(window_body(1.5, 2.5, tap=1, session_id="a"))   # a's late window, across b's start
        state = svc.touch.state()
        self.assertEqual((state.session_at(3.0), state.session_since(3.0)), ("b", 2.0))
        read = svc.window_rows(rows, 3.0, state)
        self.assertEqual(min(r["t_s"] for r in read), 2.1)
        taps = {round(r["t_s"], 1): r["tap_count"] for r in read}
        self.assertEqual(taps[3.0], 1)                                # b's press, on the last row of (2, 3]
        self.assertTrue(all(taps[t] is None for t in taps if t < 3.0))   # where in (2, 3] it was is not known
        self.assertEqual({round(r["t_s"], 1): r["miss_tap_count"] for r in read}, {t: 0 for t in taps})

    def test_a_press_in_a_second_without_camera_frames_reaches_the_window(self):
        """0 to 3 s with one press, only in (1, 2], and the windows around it zero, all accepted: the window at 3.0
        sees the press with the camera frames of (1, 2] and without them."""
        from app.modules.vision.events import window_any_tap
        w = bundle().situation.window_s
        for drop in (False, True):
            rows = [r for r in rows_of(facing(31), extra=LIVE) if not (drop and 1.0 < r["t_s"] <= 2.0)]
            svc = entry(rows)
            for t0, tap in ((0.0, 0), (1.0, 1), (2.0, 0)):
                self.assertEqual(svc.receive(window_body(t0, t0 + 1.0, tap=tap, session_id="s1"))[0], 202)
            self.assertIs(window_any_tap(svc.window_rows(rows, 3.0), (3.0 - w, 3.0)), True, drop)

    def test_no_answer_carries_a_vision_value(self):
        svc = entry()
        answers = [svc.receive(window_body(0.0, 2.0))[1], svc.status()]          # before the first frame
        for row in rows_of(facing(5), sweep(+1), facing(5), sweep(-1), facing(10), extra=LIVE):
            svc.add_row(row, camera_frame(row))
        answers += [svc.receive(window_body(0.7, 2.7, tap=1, session_id="s1"))[1], svc.receive([])[1],
                    svc.status()]
        svc.stop("input ended")
        answers += [svc.receive(window_body(2.7, 4.7))[1], svc.status()]
        for out in answers:
            self.assertEqual(vision_keys(out), set(), out)

    def test_settling_is_monotonic_and_each_number_goes_to_one_flush(self):
        """The numbers follow the order of acceptance; a flush takes the windows of its copy that have ended by its
        frame, each once. Window 1 ends after the latest frame: it keeps waiting when 2 is taken, and `settled` (every
        window up to it settled) stays below it until it is settled too; `settled` never goes down."""
        from app.modules.vision.touch_entry import TouchState
        svc = entry(rows_of(facing(30), extra=LIVE))                    # frames to 2.9 s
        self.assertEqual([svc.accept(window_body(t0, t1))[2] for t0, t1 in ((2.0, 5.0), (0.0, 1.0), (1.0, 2.0))],
                         [1, 2, 3])
        self.assertIsNone(svc.accept(window_body(2.0, 1.0))[2])         # a refusal has no number
        state = svc.touch.state()
        self.assertEqual(state.accepted, 3)
        self.assertEqual(svc.due(0.9, state), ())                       # none has ended by 0.9 s
        before = TouchState(state.reports, state.sessions, 2)          # a copy taken before window 3
        self.assertEqual(svc.due(2.9, before), (2,))
        self.assertEqual(svc.waiting, {1: 5.0, 3: 2.0})                 # 1 has not ended: it does not go with 2
        self.assertEqual(svc.due(2.9, state), (3,))
        self.assertEqual(svc.due(2.9, state), ())                       # each number is given once
        self.assertEqual(svc.settled, 0)                                # given is not settled: the flush settles
        svc.settle((2, 3))
        self.assertEqual([svc.wait_settled(n) for n in (2, 3)], [True, True])   # at once
        self.assertEqual((svc.settled, svc.finished), (0, {2, 3}))     # 1 is not settled
        self.assertEqual(svc.due(5.0, state), (1,))
        svc.settle((1,))
        self.assertEqual([svc.wait_settled(n) for n in (1, 2, 3)], [True, True, True])   # at once
        svc.settle((2,))
        self.assertEqual((svc.settled, svc.finished, svc.status()["settling"]),
                         (3, set(), {"accepted": 3, "settled": 3}))


@unittest.skipUnless(HAS_CV2, SKIP)
class LiveEntryTests(unittest.TestCase):
    def test_the_press_anchor_and_a_new_session_reach_the_face_size_reference(self):
        from app.modules.vision.chain import FrameChain
        frames_ = timed_frames(30)
        svc = entry()
        chain = FrameChain(FakeModels([fake_inference() for _ in frames_]), bundle().chain, timeline=svc.touch)
        ratios = []
        for frame in frames_:
            if frame.index == 10:                    # the screen reports a press in (-1.0, 0.9]
                svc.receive(window_body(-1.0, 0.9, tap=1, session_id="s1"))
            if frame.index == 20:                    # a new session, no press yet
                svc.receive(window_body(1.5, 1.9, session_id="s2"))
            row = chain.process(frame)
            svc.add_row(row, frame)
            ratios.append(row["iod_ratio_user"])
        self.assertTrue(all(r is None for r in ratios[:10]))        # no press reported: nothing collected
        self.assertTrue(all(r is not None for r in ratios[11:20]))  # the first collected row only starts it
        self.assertTrue(all(r is None for r in ratios[20:]))        # the new session waits for its own press
        plain = FrameChain(FakeModels([fake_inference() for _ in frames_]), bundle().chain)
        self.assertIsNotNone([plain.process(f)["iod_ratio_user"] for f in frames_[:2]][1])   # without it: as before

    def test_the_previous_sessions_press_does_not_start_the_new_sessions_reference(self):
        """Session a has a press in (0, 1]; session b's first window (1, 2] has none, in the normal order, so a's
        window ends where b's starts. b's face-size reference waits for b's own press, also after a's report has been
        pruned, and its frames read as when a had no press at all."""
        from app.modules.vision.chain import FrameChain
        frames_ = timed_frames(40)

        def ratios(tap_a):
            svc = entry()
            chain = FrameChain(FakeModels([fake_inference() for _ in frames_]), bundle().chain, timeline=svc.touch)
            out = []
            for frame in frames_:
                if frame.index == 10:
                    svc.receive(window_body(0.0, 1.0, tap=tap_a, session_id="a"))
                if frame.index == 20:
                    svc.receive(window_body(1.0, 2.0, session_id="b"))
                if frame.index == 30:
                    svc.touch.prune(1.5)                              # a's report leaves
                row = chain.process(frame)
                svc.add_row(row, frame)
                out.append(row["iod_ratio_user"])
            return out
        pressed, plain = ratios(1), ratios(0)
        self.assertTrue(all(r is not None for r in pressed[11:20]))    # a's frames after a's press
        self.assertTrue(all(r is None for r in pressed[20:]))           # b: no press of its own
        self.assertEqual(pressed[20:], plain[20:])

    def test_the_first_session_resets_the_tracking_from_before_it(self):
        """The head tracker chose a main user before any order session; when the first session arrives the live
        runner's chain starts its per-session state again (a new main-user track), as at every later change. A
        timeline without the FIRST_SESSION_RESETS mark (a replay's touch log) keeps the state at its first session."""
        from app.modules.vision.chain import FrameChain
        from app.modules.vision.touch_entry import LiveTouch

        class LogLike(LiveTouch):            # the same lookups, without the live entry's mark
            FIRST_SESSION_RESETS = False
        zero = {"tap_count": 0, "miss_tap_count": 0, "back_count": 0}
        frames_ = timed_frames(40)

        def tracks(timeline):
            chain = FrameChain(FakeModels([fake_inference() for _ in frames_]), bundle().chain, FakeHeads(),
                               FakeDirection(), timeline=timeline)
            out = []
            for frame in frames_:
                if frame.index == 10:
                    timeline.report(-1.0, 0.9, zero, "s1")           # the first order session
                if frame.index == 25:
                    timeline.report(2.0, 2.4, zero, "s2")            # the next one
                out.append(chain.process(frame)["primary_track"])
            return out
        live, log = tracks(LiveTouch()), tracks(LogLike())
        self.assertEqual((set(live[:10]), set(live[10:25]), set(live[25:])), ({1}, {2}, {3}))
        self.assertEqual((set(log[:25]), set(log[25:])), ({1}, {2}))   # as before: only the change resets
        plain = FrameChain(FakeModels([fake_inference() for _ in frames_]), bundle().chain, FakeHeads(), FakeDirection())
        self.assertEqual({plain.process(f)["primary_track"] for f in frames_}, {1})   # no timeline: as before

    def test_run_live_reads_the_touch_windows_and_stops_the_entry(self):
        from app.modules.vision.live import run_live
        sched = [fake_inference(y) for y in yaw_schedule()]

        def run(service, at):
            lines = []
            src = timed_frames(len(sched)) if service is None else reporting(timed_frames(len(sched)), service, at)
            meta = run_live(src, bundle(), models=FakeModels(sched), detector=FakeHeads(), direction=FakeDirection(),
                            print_fn=lines.append, entry=service)
            return meta, {line.split("초]")[0].strip("[ "): line for line in lines}

        _, plain = run(None, {})
        svc = entry()                    # the screen sends each 2 s window when it ends (frame 20 = 2.0 s, ...)
        meta, lines = run(svc, {1: [window_body(-2.0, 0.0)], 20: [window_body(0.0, 2.0)], 40: [window_body(2.0, 4.0)]})
        self.assertEqual((svc.frames, svc.stopped), (meta["frames"], "input ended"))
        self.assertIn("column:tap_count", plain["4.0"])            # no touch input: the no-touch cue is unknown
        self.assertIn("상황 looking_around", lines["4.0"])          # every row of the window covered by a report
        self.assertIn("column:tap_count", lines["3.0"])            # (2, 3] not reported yet at 3.0: blank
        self.assertIn("column:tap_count", lines["5.0"])            # nor (4, 5] at 5.0 (no later window came)
        self.assertEqual(svc.receive(window_body(6.0, 8.0))[0], 503)
        with self.assertRaises(ValueError):                         # frames without a wall time
            from test_vision_chain import frames
            run_live(frames(3), bundle(), models=FakeModels(sched), entry=entry(), print_fn=[].append)

    def test_an_unbounded_run_keeps_no_per_frame_or_per_window_rows(self):
        from app.modules.vision.live import RunTiming, UnloggedJev, keeps_timing, parse_args, run_live
        n = 300                                                     # 30 s of the fake camera
        runs = {}
        for keep in (False, True):
            timing = RunTiming(keep)
            meta = run_live(timed_frames(n), bundle(), models=FakeModels([fake_inference()] * n), detector=FakeHeads(),
                            direction=FakeDirection(), print_fn=[].append, entry=entry(), timing=timing)
            runs[keep] = (len(timing.rows), len(timing.windows), meta["frames"], meta["windows"], meta["timing_ms"])
        self.assertEqual(runs[False], (0, 0, n, 30, None))          # counted, nothing kept
        self.assertEqual(runs[True][:4], (n, 30, n, 30))            # bounded or --out: kept for the summary
        self.assertIsNotNone(runs[True][4]["ms_chain"])
        jev = UnloggedJev()
        self.assertEqual((jev.ask("fit", {"q": 1})["kind"], jev.log), ("fit", []))   # the record keeps the question
        base = ["--camera", "0", "--no-window"]
        with redirect_stderr(io.StringIO()):
            self.assertEqual([keeps_timing(parse_args(base + extra)) for extra in ([], ["--seconds", "5"], ["--out", "o"])],
                             [False, True, True])

    def test_the_unbounded_run_line_is_printed_only_with_serve(self):
        from app.modules.vision.live import parse_args, unbounded_note
        base = ["--camera", "0", "--no-window"]
        with redirect_stderr(io.StringIO()):
            notes = {tuple(extra): unbounded_note(parse_args(base + extra))
                     for extra in ([], ["--serve", "0"], ["--serve", "0", "--seconds", "5"], ["--serve", "0", "--out", "o"])}
        self.assertIsNone(notes[()])                                 # every new option unset: no new console line
        self.assertIn("--seconds", notes[("--serve", "0")])
        self.assertEqual([notes[("--serve", "0", "--seconds", "5")], notes[("--serve", "0", "--out", "o")]], [None, None])

    def test_the_command_line_switches(self):
        from app.modules.vision.live import parse_args
        a = parse_args(["--camera", "0", "--no-window", "--seconds", "1", "--serve", "0", "--allow-origin", ORIGIN])
        self.assertEqual((a.serve, a.allow_origin), (0, [ORIGIN]))
        self.assertIsNone(parse_args(["--camera", "0", "--no-window", "--seconds", "1"]).serve)
        for argv in (["--allow-origin", ORIGIN], ["--serve", "70000"], ["--serve", "-1"]):
            with self.assertRaises(SystemExit), redirect_stderr(io.StringIO()):
                parse_args(["--camera", "0", "--no-window", "--seconds", "1", *argv])


@unittest.skipUnless(HAS_NUMPY, SKIP)
class HttpTests(unittest.TestCase):
    def setUp(self):
        from app.modules.vision.touch_entry import start_server
        self.svc = entry(rows_of(facing(30), extra=LIVE))
        self.server = start_server(self.svc, 0, [ORIGIN])
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}"

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def call(self, method, path, body=None, headers=None):
        data = None if body is None else (body if isinstance(body, bytes) else json.dumps(body).encode("utf-8"))
        req = urllib.request.Request(self.base + path, data=data, method=method,
                                     headers={"Content-Type": "application/json", **(headers or {})})
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))   # 127.0.0.1 directly, no proxy
        try:
            with opener.open(req, timeout=10) as resp:
                return resp.status, dict(resp.headers), resp.read()
        except urllib.error.HTTPError as e:
            return e.code, dict(e.headers), e.read()

    def test_a_touch_window_over_http_with_cors_for_the_order_screen(self):
        code, headers, data = self.call("POST", "/touch-windows", window_body(0.9, 2.9), {"Origin": ORIGIN})
        self.assertEqual((code, json.loads(data)), (202, {"status": "accepted"}))
        self.assertEqual(headers.get("Access-Control-Allow-Origin"), ORIGIN)
        self.assertTrue(headers.get("Content-Type", "").startswith("application/json"))
        code, headers, data = self.refused("POST", "/touch-windows", {"Origin": "http://elsewhere.test"})
        self.assertEqual((code, json.loads(data)["status"]), (403, "refused"))   # another page may not post
        self.assertNotIn("Access-Control-Allow-Origin", headers)
        self.assertEqual(self.call("POST", "/touch-windows", window_body(2.9, 4.9))[0], 202)   # a local tool
        self.assertEqual([r.t0 for r in self.svc.touch.snapshot()], [0.9, 2.9])

    def test_preflight_status_and_errors(self):
        code, headers, _ = self.call("OPTIONS", "/touch-windows", headers={
            "Origin": ORIGIN, "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Private-Network": "true"})
        self.assertEqual(code, 204)
        self.assertIn("POST", headers.get("Access-Control-Allow-Methods", ""))
        self.assertEqual(headers.get("Access-Control-Allow-Private-Network"), "true")
        code, _, data = self.call("GET", "/status")
        status = json.loads(data)
        self.assertEqual((code, status["status"], status["frames"]), (200, "running", 30))
        self.assertEqual(status["camera"]["latest_frame_at"], iso_at(2.9))
        self.assertEqual(self.call("GET", "/other")[0], 404)
        self.assertEqual(self.refused("POST", "/window")[0], 404)                    # one path, no alias
        self.assertEqual(self.call("POST", "/touch-windows", b"{not json")[0], 400)
        code, _, data = self.call("POST", "/touch-windows", {"window_start": 1})
        self.assertEqual((code, json.loads(data)["status"]), (400, "refused"))

    def refused(self, method, path, headers=None):
        """A request its headers alone get refused: this entry's Host and a Content-Length are sent, the body never is
        (the entry answers without reading it; were it to read, the answer would not come before the timeout)."""
        port = self.server.server_address[1]
        return self.raw(method, path, {"Host": f"127.0.0.1:{port}", "Content-Type": "application/json",
                                       "Content-Length": "1000", **(headers or {})})

    def raw(self, method, path, headers, body=None):
        """A request with exactly these headers (http.client, no Host or length added): the cases urllib does not
        send."""
        import http.client
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_address[1], timeout=10)
        try:
            conn.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
            for key, value in headers.items():
                conn.putheader(key, value)
            conn.endheaders(body)
            resp = conn.getresponse()
            return resp.status, dict(resp.getheaders()), resp.read()
        finally:
            conn.close()

    def test_only_this_entrys_host_is_served(self):
        port = self.server.server_address[1]
        data = json.dumps(window_body(0.9, 2.9)).encode("utf-8")
        for host, code in ((f"127.0.0.1:{port}", 200), (f"localhost:{port}", 200), (f"LOCALHOST:{port}", 200),
                           (f"rebind.example:{port}", 403), (f"127.0.0.1:{port + 1}", 403), ("127.0.0.1", 403)):
            self.assertEqual(self.raw("GET", "/status", {"Host": host})[0], code, host)
        self.assertEqual(self.raw("GET", "/status", {})[0], 403)                       # no Host at all
        code, _, out = self.raw("POST", "/touch-windows", {"Host": f"192.168.0.5:{port}",
                                                           "Content-Length": str(len(data))})   # body never sent
        self.assertEqual((code, json.loads(out)["status"]), (403, "refused"))
        self.assertEqual(self.raw("OPTIONS", "/touch-windows", {"Host": f"rebind.example:{port}", "Origin": ORIGIN})[0],
                         403)
        self.assertEqual(self.svc.touch.snapshot(), [])                                 # nothing was taken
        refused = [line for line in self.svc.lines if line.startswith("[터치 입구] Host")]
        self.assertEqual(len(refused), 5)                            # once per Host value: rebind.example twice

    def test_status_has_no_cors_header_and_a_bad_length_is_refused(self):
        port = self.server.server_address[1]
        code, headers, _ = self.call("GET", "/status", headers={"Origin": ORIGIN})
        self.assertEqual(code, 200)
        self.assertNotIn("Access-Control-Allow-Origin", headers)       # pages cannot read it
        code, headers, _ = self.call("OPTIONS", "/status", headers={"Origin": ORIGIN,
                                                                     "Access-Control-Request-Method": "GET"})
        self.assertEqual(code, 204)
        self.assertNotIn("Access-Control-Allow-Origin", headers)
        host = {"Host": f"127.0.0.1:{port}"}
        for length in ("-1", "abc", "+5", "1_0"):
            code, _, out = self.raw("POST", "/touch-windows", {**host, "Content-Length": length})
            self.assertEqual((code, json.loads(out)["status"]), (400, "refused"), length)
        self.assertEqual(self.raw("POST", "/touch-windows", host)[0], 411)

    def test_a_refused_origin_is_logged_once_with_the_hint(self):
        from app.modules.vision.touch_entry import ORIGIN_HINT_KO
        other = "http://localhost:5173"                               # the same screen under the other name
        for _ in range(2):
            self.assertEqual(self.refused("POST", "/touch-windows", {"Origin": other})[0], 403)
        code, headers, _ = self.call("OPTIONS", "/touch-windows", headers={"Origin": "http://elsewhere.test",
                                                                            "Access-Control-Request-Method": "POST"})
        self.assertEqual(code, 204)
        self.assertNotIn("Access-Control-Allow-Origin", headers)
        refused = [line for line in self.svc.lines if line.startswith("[터치 입구] 허용하지 않은 출처")]
        self.assertEqual(len(refused), 2)                            # one per origin, not one per request
        self.assertIn(other, refused[0])
        self.assertTrue(all(ORIGIN_HINT_KO in line for line in refused))
        self.assertIn("--allow-origin", json.loads(self.refused("POST", "/touch-windows", {"Origin": other})[2])["reason"])

    def test_the_start_lines_name_the_order_screens_variable(self):
        from app.modules.vision.live import entry_lines
        lines = entry_lines(8765, [ORIGIN])
        self.assertIn("VITE_AI_ENGINE_URL=http://127.0.0.1:8765", lines)   # the exact line, alone
        self.assertTrue(any("AI_ENGINE_URL" in line and "ai-engine" in line and line.startswith("↑") for line in lines))
        self.assertIn("http://127.0.0.1:8765/touch-windows", lines[0])

    def test_a_fault_in_taking_the_window_is_a_500_answer(self):
        lines = []
        self.svc.log = lines.append

        def broken(body):
            raise KeyError("t_s")
        self.svc.accept = broken                  # the method the handler calls (receive = accept without the number)
        code, _, data = self.call("POST", "/touch-windows", window_body(0.9, 2.9))
        self.assertEqual((code, json.loads(data)), (500, {"status": "error", "reason": "KeyError: 't_s'"}))
        self.assertEqual(len(lines), 1)

    def test_no_http_answer_carries_a_vision_value(self):
        calls = [("POST", "/touch-windows", window_body(0.9, 2.9, tap=1, session_id="s1"), {"Origin": ORIGIN}),
                 ("POST", "/touch-windows", b"{not json", None), ("POST", "/touch-windows", {"touch": {}}, None),
                 ("GET", "/status", None, None), ("GET", "/other", None, None)]
        answers = [(m, p, self.call(m, p, b, h)) for m, p, b, h in calls]
        answers += [(m, p, self.refused(m, p, h)) for m, p, h in (("POST", "/touch-windows",
                                                                    {"Origin": "http://elsewhere.test"}),
                                                                   ("POST", "/other", None))]
        for method, path, (code, _, data) in answers:
            self.assertEqual(vision_keys(json.loads(data)), set(), (method, path, code))

    def test_a_refused_request_is_answered_without_reading_its_body_and_closed(self):
        import socket
        port = self.server.server_address[1]
        heads = (f"POST /touch-windows HTTP/1.1\r\nHost: rebind.example:{port}\r\n",                     # Host
                 f"POST /other HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n",                                    # path
                 f"POST /touch-windows HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://elsewhere.test\r\n")
        for head, code in zip(heads, (b"403", b"404", b"403")):
            with socket.create_connection(("127.0.0.1", port), timeout=10) as s:
                s.sendall((head + "Content-Type: application/json\r\nContent-Length: 1000\r\n\r\n").encode("ascii"))
                got = b""
                while chunk := s.recv(4096):                # ends only when the entry closes the connection
                    got += chunk
            self.assertEqual(got.split(b"\r\n", 1)[0].split()[1], code, head)   # answered with no body sent
            self.assertIn(b"Connection: close", got)
        self.assertEqual(self.svc.touch.snapshot(), [])

    # --- the acknowledgement: an accepted window is answered once settled (touch_entry 'Acknowledgement') ----------
    def timed(self, *args) -> tuple:
        """self.call with the seconds it took: (code, body, seconds)."""
        t0 = time.monotonic()
        code, _, data = self.call(*args)
        return code, data, time.monotonic() - t0

    def posting(self, body):
        """POSTs a touch window from another thread, as the order screen does: (thread, [(code, body, seconds)])."""
        answers = []
        thread = threading.Thread(target=lambda: answers.append(self.timed("POST", "/touch-windows", body)))
        thread.start()
        return thread, answers

    def test_without_a_flush_an_accepted_window_is_answered_after_segment_s(self):
        """No camera loop runs here, so nothing settles the window: the answer comes at the bound, the same 202."""
        code, data, seconds = self.timed("POST", "/touch-windows", window_body(1.9, 2.9, session_id="s1"))
        self.assertEqual((code, json.loads(data)), (202, {"status": "accepted"}))
        self.assertGreaterEqual(seconds, self.svc.settle_s)
        self.assertEqual(self.svc.settle_s, bundle().chain.segment_s)   # the bound is the bundle's segment_s
        self.assertEqual(self.svc.status()["settling"], {"accepted": 1, "settled": 0})

    def test_once_the_camera_loop_stops_a_waiting_answer_is_written_at_once(self):
        """With the bound raised past the calls' timeout (LONG_WAIT), only the stop can let the answer through."""
        self.svc.settle_s = LONG_WAIT
        thread, answers = self.posting(window_body(1.9, 2.9))
        self.assertTrue(wait_until(lambda: self.svc.touch.state().accepted == 1))
        self.svc.stop("input ended")
        thread.join(10)
        self.assertEqual([a[0] for a in answers], [202])
        self.assertEqual(self.timed("POST", "/touch-windows", window_body(2.9, 3.9))[0], 503)

    def test_refusals_are_answered_at_once(self):
        """No refusal waits: with the bound raised past the calls' timeout (LONG_WAIT), a waiting answer would end in
        the call's timeout instead of its code. The 503 of a stopped camera loop too; nothing is kept."""
        self.svc.settle_s = LONG_WAIT
        port = self.server.server_address[1]
        host = {"Host": f"127.0.0.1:{port}"}
        cases = [(400, lambda: self.call("POST", "/touch-windows", b"{not json")[0]),
                 (400, lambda: self.call("POST", "/touch-windows", {"window_start": 1})[0]),
                 (403, lambda: self.refused("POST", "/touch-windows", {"Origin": "http://elsewhere.test"})[0]),
                 (404, lambda: self.refused("POST", "/other")[0]),
                 (411, lambda: self.raw("POST", "/touch-windows", host)[0]),
                 (400, lambda: self.raw("POST", "/touch-windows", {**host, "Content-Length": "-1"})[0])]
        for code, send in cases:
            self.assertEqual(send(), code)
        self.svc.stop("input ended")
        self.assertEqual(self.timed("POST", "/touch-windows", window_body(1.9, 2.9))[0], 503)
        self.assertEqual(self.svc.touch.snapshot(), [])

    def test_a_server_shutdown_with_an_answer_waiting_does_not_hang(self):
        """shutdown and server_close return while an answer still waits (LONG_WAIT); the answer is then written on
        its own connection when the camera loop stops."""
        self.svc.settle_s = LONG_WAIT
        thread, answers = self.posting(window_body(1.9, 2.9))
        self.assertTrue(wait_until(lambda: self.svc.touch.state().accepted == 1))
        self.server.shutdown()
        self.server.server_close()
        self.assertTrue(thread.is_alive())                                # returned without the waiting answer
        self.svc.stop("input ended")
        thread.join(10)
        self.assertEqual([a[0] for a in answers], [202])


# --- the tag sender -----------------------------------------------------------------------------------------------
PAYLOAD_KEYS = {"session_id", "window_start", "window_end", "situation", "observations", "model_version"}
# the backend's answers that end a session's sending (contract/ai-backend.openapi.json, vision-windows 404 and 410)
CONTRACT_ENDED = {404: {"detail": "session not found"}, 410: {"detail": "session_expired"}}


class StubBackend:
    """A backend stand-in on 127.0.0.1 that records every POST as (path, JSON body). code = the status it answers and
    body = its answer, a JSON value or raw bytes (both read at each request, so a test can change them between requests);
    hold = an Event the first request waits on before it is answered (a slow backend); delay = seconds every request
    takes before its answer (a slow backend that still answers within the sender's timeout)."""

    def __init__(self, code=201, hold=None, delay=0.0, body=None):
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        self.received, self.arrived = [], threading.Event()
        self.code, self.body = code, {} if body is None else body
        stub = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])).decode("utf-8"))
                stub.received.append((self.path, body))
                stub.arrived.set()
                if hold is not None and len(stub.received) == 1:
                    hold.wait(10)
                time.sleep(delay)
                data = stub.body if isinstance(stub.body, bytes) else json.dumps(stub.body).encode("utf-8")
                try:
                    self.send_response(stub.code)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                except OSError:                 # the sender gave up waiting (its timeout) and closed
                    pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def closed_port_url() -> str:
    """A base address where nothing listens (a port the OS gave and that was released)."""
    import socket
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    return f"http://127.0.0.1:{port}"


def payload(end, session="s1"):
    """A small window to send (the sender does not look inside)."""
    return {"session_id": session, "window_start": iso_at(end - 1.0), "window_end": iso_at(end),
            "situation": {"name": "unknown", "evidence": [], "confidence": "unknown"},
            "observations": {"gaze": None, "face_seen": False, "scene_tags": []}, "model_version": "test"}


@unittest.skipUnless(HAS_NUMPY, SKIP)
class TagSenderTests(unittest.TestCase):
    def setUp(self):
        self.stubs = []

    def tearDown(self):
        for stub in self.stubs:
            stub.close()

    def stub(self, **kw):
        self.stubs.append(StubBackend(**kw))
        return self.stubs[-1]

    def test_the_payload_of_a_window_and_its_target(self):
        from app.modules.vision.chain import WindowJudge
        from app.modules.vision.contract_view import MODEL_VERSION
        from app.modules.vision.tag_sender import TagSender, target, vision_window
        rows = looking_around_rows()
        t = rows[-1]["t_s"]
        rec = WindowJudge(bundle()).evaluate(rows, t)
        ext = rec["contract"]["extension"]
        body = vision_window(rec, "s1", lambda s: EPOCH0 + s)
        self.assertEqual(set(body), PAYLOAD_KEYS)
        self.assertEqual((body["session_id"], body["window_start"], body["window_end"]),
                         ("s1", iso_at(rec["segment_s"][0]), iso_at(t)))
        self.assertEqual(body["situation"], ext["decision_situation"])       # the decision layer's keys
        self.assertEqual(body["situation"]["name"], "looking_around")
        self.assertEqual(body["observations"], ext["observations"])
        self.assertEqual(body["model_version"], MODEL_VERSION)
        self.assertEqual(target("http://kiosk.test/", "a/b c"), "http://kiosk.test/api/v1/sessions/a%2Fb%20c/vision-windows")
        stub = self.stub()
        sender = TagSender(stub.url, 1.0)
        sender.offer(body)
        stats = sender.close()
        self.assertEqual((stats["sent"], stats["failed"], stats["offered"]), (1, 0, 1))
        self.assertEqual(stub.received, [("/api/v1/sessions/s1/vision-windows", json.loads(json.dumps(body)))])

    def test_a_newer_release_replaces_an_unsent_release_as_a_whole(self):
        """The mailbox item is a release (the windows one evaluation released together): a newer release replaces an
        unsent one with all its windows, and a release under way is posted to its end, in order."""
        from app.modules.vision.tag_sender import TagSender
        hold = threading.Event()
        stub = self.stub(hold=hold)
        sender = TagSender(stub.url, 10.0)
        sender.offer_release([payload(1.0), payload(2.0)])
        self.assertTrue(stub.arrived.wait(10))                     # the first send is under way, held
        sender.offer_release([payload(3.0), payload(4.0)])          # returns at once: the backend is still busy
        sender.offer_release([payload(5.0), payload(6.0)])          # replaces the unsent release, both windows
        self.assertEqual(sender.stats()["replaced"], 2)
        hold.set()
        stats = sender.close()
        self.assertEqual([b["window_end"] for _, b in stub.received], [iso_at(t) for t in (1.0, 2.0, 5.0, 6.0)])
        self.assertEqual({k: stats[k] for k in ("offered", "sent", "failed", "replaced", "unsent_at_close")},
                         {"offered": 6, "sent": 4, "failed": 0, "replaced": 2, "unsent_at_close": 0})

    def test_done_follows_the_release_and_every_release_before_it(self):
        """A release's done comes once it and every earlier release are finished: a replaced release waits for the one
        under way, an empty release replaces nothing, an idle or closing sender calls done at once. The counts stay
        as without done."""
        from app.modules.vision.tag_sender import TagSender
        hold = threading.Event()
        stub = self.stub(hold=hold)
        sender = TagSender(stub.url, 10.0)                  # test value: the held answer decides, not the timeout
        calls, last = [], threading.Event()
        sender.offer_release([payload(1.0)], done=lambda: calls.append(1))
        self.assertTrue(stub.arrived.wait(10))                     # release 1 is under way, its answer held
        sender.offer_release([payload(2.0)], done=lambda: calls.append(2))
        sender.offer_release([payload(3.0)], done=lambda: calls.append(3))   # replaces release 2 unsent
        sender.offer_release([], done=lambda: (calls.append(4), last.set()))
        self.assertEqual((calls, sender.stats()["replaced"]), ([], 1))       # 2 is replaced, 1 still under way
        hold.set()
        self.assertTrue(last.wait(10))
        self.assertEqual(calls, [1, 2, 3, 4])
        self.assertEqual([b["window_end"] for _, b in stub.received], [iso_at(1.0), iso_at(3.0)])
        sender.offer_release([], done=lambda: calls.append(5))
        self.assertEqual(calls[-1], 5)                             # nothing under way: at once
        stats = sender.close()
        self.assertEqual({k: stats[k] for k in ("offered", "sent", "failed", "replaced", "unsent_at_close")},
                         {"offered": 3, "sent": 2, "failed": 0, "replaced": 1, "unsent_at_close": 0})
        sender.offer_release([payload(4.0)], done=lambda: calls.append(6))
        self.assertEqual((calls[-1], len(stub.received)), (6, 2))   # closing: at once, nothing sent

    def test_close_calls_the_done_of_every_release_left(self):
        """close gives up while a send is under way: the release in the mailbox and the rest of the one under way are
        unsent_at_close, and every done is called by the time close returns, once."""
        from app.modules.vision.tag_sender import TagSender
        stub = self.stub(delay=5.0)                    # test values: every answer comes after the sender's timeout
        sender = TagSender(stub.url, 2.0)
        calls = []
        sender.offer_release([payload(1.0)], done=lambda: calls.append(1))
        self.assertTrue(stub.arrived.wait(10))                     # release 1 is under way
        sender.offer_release([payload(t) for t in (2.0, 3.0, 4.0)], done=lambda: calls.append(2))
        self.assertEqual(calls, [])
        stats = sender.close()
        self.assertEqual(sorted(calls), [1, 2])
        self.assertGreaterEqual(stats["unsent_at_close"], 2)
        sender.thread.join(10)                                     # the send under way ends: no second call
        self.assertEqual(sorted(calls), [1, 2])

    def test_a_failed_send_is_counted_and_dropped(self):
        from app.modules.vision.tag_sender import TagSender
        stub = self.stub(code=500)
        lines = []
        sender = TagSender(stub.url, 1.0, log=lines.append)
        sender.offer(payload(1.0))
        stats = sender.close()
        self.assertEqual((stats["sent"], stats["failed"], len(stub.received)), (0, 1, 1))   # sent once, no retry
        self.assertIn("500", stats["last_error"])
        self.assertEqual(len(lines), 1)
        dead = TagSender(closed_port_url(), 1.0)
        dead.offer(payload(1.0))
        self.assertEqual(dead.close()["sent"], 0)

    def test_an_ended_session_is_not_offered_again_until_a_new_session_comes(self):
        from app.modules.vision.tag_sender import TagSender

        def wait_for(check):                     # the sends run on the sender's thread
            deadline = time.monotonic() + 10
            while not check() and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertTrue(check())
        for code in (410, 404):
            stub = self.stub(code=code, body=CONTRACT_ENDED[code])
            lines = []
            sender = TagSender(stub.url, 1.0, log=lines.append)
            sender.offer(payload(1.0, "s1"))
            wait_for(lambda: sender.stats()[f"ended_{code}"] == 1)
            sender.offer(payload(2.0, "s1"))                         # the same session: not sent
            sender.offer(payload(3.0, "s2"))                         # a new session id: sent
            wait_for(lambda: sender.stats()[f"ended_{code}"] == 2)
            stats = sender.close()
            self.assertEqual([p.split("/")[4] for p, _ in stub.received], ["s1", "s2"])
            self.assertEqual({k: stats[k] for k in ("offered", "sent", "failed", "skipped_ended", f"ended_{code}")},
                             {"offered": 3, "sent": 0, "failed": 0, "skipped_ended": 1, f"ended_{code}": 2})
            self.assertEqual(len(lines), 1)                          # the first answer of its kind, printed once
            self.assertIn(f"({code})", lines[0])

    def test_a_plain_404_is_a_failed_send_and_the_open_session_is_sent_again(self):
        """A backend without the vision-windows route answers a plain 404 (FastAPI's {"detail": "Not Found"}), or one
        that is not JSON: that window is a failed send, not an ended session. Once the route is there, the open
        session's next window goes out; only the contract's 404 (session not found) stops the session's sending."""
        from app.modules.vision.tag_sender import TagSender
        for body in ({"detail": "Not Found"}, b"<html>not found</html>"):
            stub = self.stub(code=404, body=body)
            lines = []
            sender = TagSender(stub.url, 1.0, log=lines.append)
            sender.offer(payload(1.0, "s1"))
            self.assertTrue(wait_until(lambda: sender.stats()["failed"] == 1), body)
            stub.code, stub.body = 202, {"status": "accepted"}          # the route is deployed
            sender.offer(payload(2.0, "s1"))
            self.assertTrue(wait_until(lambda: sender.stats()["sent"] == 1), body)
            stats = sender.close()
            self.assertEqual({k: stats[k] for k in ("offered", "sent", "failed", "ended_404", "skipped_ended")},
                             {"offered": 2, "sent": 1, "failed": 1, "ended_404": 0, "skipped_ended": 0})
            self.assertIn("404", stats["last_error"])
            self.assertEqual([p.split("/")[4] for p, _ in stub.received], ["s1", "s1"])
            self.assertEqual(len(lines), 1)                              # the first failure, printed once

    def test_the_base_address_is_checked(self):
        from app.modules.vision.tag_sender import check_base_url
        self.assertEqual(check_base_url("http://127.0.0.1:8000"), "http://127.0.0.1:8000")
        for bad in ("127.0.0.1:8000", "ftp://host", "http://", "http://host/?a=1"):
            with self.assertRaises(ValueError, msg=bad):
                check_base_url(bad)


@unittest.skipUnless(HAS_CV2, SKIP)
class LiveSenderTests(unittest.TestCase):
    def setUp(self):
        self.stubs = []

    def tearDown(self):
        for stub in self.stubs:
            stub.close()

    def run_with(self, url, at):
        """run_live on the fake camera with the touch entry and a sender to url; at = touch windows by frame."""
        from app.modules.vision.live import run_live
        from app.modules.vision.tag_sender import TagSender
        sched = [fake_inference(y) for y in yaw_schedule()]
        svc = entry()
        sender = TagSender(url, bundle().chain.segment_s)
        meta = run_live(reporting(timed_frames(len(sched)), svc, at), bundle(), models=FakeModels(sched),
                        detector=FakeHeads(), direction=FakeDirection(), print_fn=[].append, entry=svc,
                        sender=sender)
        return meta, len(sched)

    def test_windows_are_sent_only_in_a_session_the_touch_windows_named(self):
        stub = StubBackend()
        self.stubs.append(stub)
        meta, _ = self.run_with(stub.url, {})
        self.assertEqual((meta["tag_sender"]["offered"], stub.received), (0, []))   # no touch window: nothing sent
        meta, _ = self.run_with(stub.url, {20: [window_body(0.0, 2.0, session_id="s1")],
                                           40: [window_body(2.0, 4.0, session_id="s1")]})
        s = meta["tag_sender"]
        self.assertEqual(s["offered"], 5)                          # 2.0, 3.0, 4.0, 5.0 and the last 5.9; not 1.0
        self.assertEqual(len(stub.received) + s["replaced"] + s["unsent_at_close"], s["offered"])   # each offer once
        self.assertFalse(s["open_at_close"])
        self.assertTrue(stub.received)
        for path, body in stub.received:
            self.assertEqual((path, set(body), body["session_id"]), ("/api/v1/sessions/s1/vision-windows",
                                                                     PAYLOAD_KEYS, "s1"))
        self.assertEqual(stub.received[-1][1]["window_end"], iso_at(5.9))   # the last window is sent at the close
        ends = [b["window_end"] for _, b in stub.received]
        self.assertEqual(ends, sorted(ends))

    def test_a_dead_or_slow_backend_does_not_stop_the_loop(self):
        windows = {20: [window_body(0.0, 2.0, session_id="s1")], 40: [window_body(2.0, 4.0, session_id="s1")]}
        meta, n = self.run_with(closed_port_url(), windows)
        self.assertEqual((meta["frames"], meta["windows"], meta["tag_sender"]["sent"]), (n, 6, 0))
        self.assertGreaterEqual(meta["tag_sender"]["failed"], 1)
        hold = threading.Event()
        stub = StubBackend(hold=hold)
        self.stubs.append(stub)
        try:
            meta, n = self.run_with(stub.url, windows)              # the first send is never answered in time
        finally:
            hold.set()
        self.assertEqual((meta["frames"], meta["windows"], meta["tag_sender"]["offered"]), (n, 6, 5))

    def test_with_a_backend_the_console_labels_the_local_rule_table(self):
        from app.modules.vision.live import run_live
        from app.modules.vision.tag_sender import TagSender
        sched = [fake_inference(y) for y in yaw_schedule()]
        for sender in (None, TagSender(closed_port_url(), bundle().chain.segment_s)):
            lines = []
            run_live(timed_frames(len(sched)), bundle(), models=FakeModels(sched), detector=FakeHeads(),
                     direction=FakeDirection(), print_fn=lines.append, entry=entry(), sender=sender)
            windows = [line for line in lines if "초] 상황 " in line]
            self.assertEqual(len(windows), 6)
            label = " | 판단 " if sender is None else " | 로컬 규칙표 "
            self.assertTrue(all(label in line for line in windows), (label, windows[0]))

    def test_the_sender_needs_the_entry_and_its_switch_needs_serve(self):
        from app.modules.vision.live import parse_args, run_live
        from app.modules.vision.tag_sender import TagSender
        sender = TagSender(closed_port_url(), 1.0)
        with self.assertRaises(ValueError):
            run_live(timed_frames(3), bundle(), models=FakeModels([]), sender=sender, print_fn=[].append)
        sender.close()
        base = ["--camera", "0", "--no-window", "--seconds", "1"]
        a = parse_args(base + ["--serve", "0", "--backend-url", "http://127.0.0.1:8000"])
        self.assertEqual(a.backend_url, "http://127.0.0.1:8000")
        self.assertIsNone(parse_args(base).backend_url)
        for argv in (["--backend-url", "http://127.0.0.1:8000"], ["--serve", "0", "--backend-url", "127.0.0.1"]):
            with self.assertRaises(SystemExit), redirect_stderr(io.StringIO()):
                parse_args(base + argv)


# --- when a window is evaluated: after the touch for its stretch has arrived ---------------------------------------
RIGHT_BOX = (0.75, 0.25, 0.95, 0.95)   # a companion box right of the user's face (face_cx 0.5), as test_situation


def paced_run(at, sched=None, sender=None, watch=None):
    """run_live on the fake camera with the touch entry; at = touch windows by frame index (reporting). Returns
    (meta, entry, {t: record}, [(record, body)]). watch(svc) is called before each frame is processed."""
    from app.modules.vision.live import run_live
    sched = sched or [fake_inference(y) for y in yaw_schedule()]
    svc = entry()
    seen = []

    def frames_():
        for frame in reporting(timed_frames(len(sched)), svc, at):
            if watch is not None:
                watch(svc)
            yield frame
    meta = run_live(frames_(), bundle(), models=FakeModels(sched), detector=FakeHeads(), direction=FakeDirection(),
                    print_fn=[].append, entry=svc, sender=sender, on_window=lambda rec, body: seen.append((rec, body)))
    return meta, svc, {rec["t"]: rec for rec, _ in seen}, seen


def missing(rec) -> set:
    return {m for r in rec["situation"]["unknown_reason"] for m in r.get("missing", [r["code"]])}


@unittest.skipUnless(HAS_CV2, SKIP)
class TouchPacedEvaluationTests(unittest.TestCase):
    S1 = {1: [window_body(-2.0, 0.0, session_id="s1")], 20: [window_body(0.0, 2.0, session_id="s1")],
          40: [window_body(2.0, 4.0, session_id="s1")]}     # 2 s windows, each sent when it ends

    def test_with_a_session_each_segment_waits_for_its_touch_and_reads_it_complete(self):
        meta, _, recs, seen = paced_run(self.S1)
        ev = {t: (r["evaluated"]["how"], r["evaluated"]["at"], r["evaluated"]["touch_complete"]) for t, r in recs.items()}
        self.assertEqual({t: ev[t] for t in (1.0, 2.0, 3.0, 4.0)},
                         {1.0: ("touch", 2.0, True), 2.0: ("touch", 2.0, True),      # two segments per touch window,
                          3.0: ("touch", 4.0, True), 4.0: ("touch", 4.0, True)})     # at the frame after it came
        for t in (1.0, 2.0, 3.0, 4.0):
            self.assertNotIn("column:tap_count", missing(recs[t]))
        self.assertEqual((recs[3.0]["situation"]["name"], recs[4.0]["situation"]["name"]),
                         ("looking_around", "looking_around"))
        self.assertEqual([ev[5.0][0], ev[5.9][0], ev[5.0][2]], ["input_end", "input_end", False])   # no touch came
        self.assertEqual(list(recs), sorted(recs))                  # in time order
        self.assertEqual(meta["windows"], 6)
        self.assertTrue(all(body is None for _, body in seen))      # no sender: nothing offered

    def test_a_window_with_a_press_is_settled_by_the_press(self):
        """A press is placed on its report's last row and the report's other rows stay blank (touch_entry.place_touch);
        the rules then know the touch from the press (events.window_any_tap True), so the window counts as judged."""
        from app.modules.vision.events import window_any_tap
        pressed = {**self.S1, 20: [window_body(0.0, 2.0, tap=1, session_id="s1")]}
        _, _, recs, _ = paced_run(pressed)
        ev = {t: r["evaluated"]["touch_complete"] for t, r in recs.items()}
        self.assertEqual((ev[1.0], ev[2.0], ev[3.0], ev[4.0]), (False, True, True, True))   # 1.0: the press may lie
        self.assertNotIn("column:tap_count", missing(recs[2.0]))                             # in (0, 1]: not known
        rows = rows_of(facing(20), extra=LIVE)                       # 0.0 .. 1.9 s, no counts
        rows[5]["tap_count"] = 1
        self.assertIs(window_any_tap(rows, (0.0, 1.9)), True)        # one press settles it, blanks around it
        self.assertIsNone(window_any_tap(rows_of(facing(20), extra=LIVE), (0.0, 1.9)))
        self.assertIs(window_any_tap(rows_of(facing(20)), (0.0, 1.9)), False)   # a zero on every row

    def test_the_sent_windows_follow_each_touch_window(self):
        from app.modules.vision.tag_sender import TagSender
        stub = StubBackend()
        try:
            meta, _, recs, seen = paced_run(self.S1, sender=TagSender(stub.url, bundle().chain.segment_s))
        finally:
            stub.close()
        offered = [(rec["t"], rec["evaluated"]["at"]) for rec, body in seen if body is not None]
        self.assertEqual(offered, [(1.0, 2.0), (2.0, 2.0), (3.0, 4.0), (4.0, 4.0), (5.0, 5.9), (5.9, 5.9)])
        releases = {}                                               # one release per evaluation call (its frame)
        for t, at in offered:
            releases.setdefault(at, []).append(iso_at(t))
        ends = [b["window_end"] for _, b in stub.received]
        self.assertIn(iso_at(5.9), ends)                            # the last one is sent at the close
        sent = [r for r in releases.values() if any(e in ends for e in r)]
        self.assertEqual(sorted(ends), sorted(e for r in sent for e in r))   # every window of a sent release came
        self.assertEqual(ends, sorted(ends))                        # in time order
        self.assertEqual(len(ends) + meta["tag_sender"]["replaced"], len(offered))   # the rest: whole releases
        self.assertEqual({k for _, b in stub.received for k in b}, PAYLOAD_KEYS)   # no key added

    def test_a_window_arriving_during_a_release_does_not_change_it(self):
        """Session s2's first window (3.5, 4.0] is added, as an HTTP thread would, right after the release of frame 40
        took its copy of the touch state: segments 3.0 and 4.0 still read s1's rows and go out under s1's id, the same
        as without the new window; the next release reads s2."""
        from app.modules.vision.tag_sender import TagSender, target

        def run(inject):
            def watch(svc):
                if inject and not hasattr(svc, "real_state"):
                    svc.real_state = svc.touch.state

                    def state():
                        copy = svc.real_state()
                        if (svc.latest_t or 0.0) >= 4.0 and not hasattr(svc, "injected"):   # frame 40's flush
                            svc.injected = svc.receive(window_body(3.5, 4.0, session_id="s2"))
                        return copy
                    svc.touch.state = state
            _, svc, recs, seen = paced_run(self.S1, sender=TagSender(closed_port_url(), 1.0), watch=watch)
            return svc, recs, {rec["t"]: body for rec, body in seen}             # the bodies the releases offered
        _, plain, plain_bodies = run(False)
        svc, recs, bodies = run(True)
        self.assertEqual(svc.injected, (202, {"status": "accepted"}))
        for t in (3.0, 4.0):
            self.assertEqual((recs[t]["situation"], recs[t]["vision"], recs[t]["evaluated"]["session_id"]),
                             (plain[t]["situation"], plain[t]["vision"], "s1"))
            self.assertEqual(bodies[t], plain_bodies[t])                    # the same body, posted to s1's path
            self.assertEqual(target("http://b", bodies[t]["session_id"]), "http://b/api/v1/sessions/s1/vision-windows")
        self.assertEqual(recs[5.0]["evaluated"]["session_id"], "s2")          # the window was taken, later

    def test_the_segments_of_one_release_all_reach_a_slow_backend_in_order(self):
        """The touch window of frame 20 releases 1.0 and 2.0 together: both are posted, in order, although each answer
        takes longer than the rest of the fake run. The release of frame 40 (3.0, 4.0) waits unsent behind them and the
        input end's release (5.0, 5.9) replaces it as a whole."""
        from app.modules.vision.tag_sender import TagSender
        stub = StubBackend(delay=0.3)                     # test values: a slow answer, within the sender's timeout
        try:
            meta, _, _, _ = paced_run(self.S1, sender=TagSender(stub.url, 5.0))
        finally:
            stub.close()
        ends = [b["window_end"] for _, b in stub.received]
        self.assertEqual(ends, [iso_at(t) for t in (1.0, 2.0, 5.0, 5.9)])
        s = meta["tag_sender"]
        self.assertEqual((s["offered"], s["sent"], s["replaced"], s["unsent_at_close"], s["failed"]), (6, 4, 2, 0, 0))

    def test_a_zero_touch_window_lets_consulting_companion_be_judged(self):
        from app.modules.vision.chain import WindowJudge
        rows = rows_of(facing(5), sweep(+1), facing(10), extra={**LIVE, "companion_box": RIGHT_BOX})
        for r in rows[-8:-2]:
            r["mouth_motion"] = 0.3                                 # talking toward the companion at the end
        t = rows[-1]["t_s"]
        svc = entry(rows)
        before = WindowJudge(bundle()).evaluate(svc.window_rows(rows, t), t)["situation"]
        self.assertEqual((before["name"], missing({"situation": before})), ("unknown", {"column:tap_count"}))
        for t0, t1 in ((-6.0, -4.0), (-4.0, -2.0), (-2.0, 0.0), (0.0, t)):
            svc.receive(window_body(t0, t1, session_id="s1"))
        after = WindowJudge(bundle()).evaluate(svc.window_rows(rows, t), t)["situation"]
        self.assertEqual(after["name"], "consulting_companion")
        self.assertIn("dwell_no_touch@0", after["evidence_ids"])

    def test_touch_windows_that_stop_arriving_release_at_the_kept_history_and_the_runner_state_stays_bounded(self):
        """The waiting segments, the kept rows and the touch reports kept with them stay within the kept-history bound
        while no touch comes (the timing rows of an unbounded run: test_an_unbounded_run_keeps_no_..._rows)."""
        from app.modules.vision.chain import history_s
        keep_s, seg = history_s(bundle()) + bundle().chain.segment_s, bundle().chain.segment_s
        spans, reports = [], []

        def watch(svc):
            if svc.times:
                spans.append(svc.latest_t - svc.times[0])
                reports.append((svc.times[0], [r.t1 for r in svc.touch.snapshot()]))
        n = 150                                                     # 15 s; touch stops after 2.0 s
        meta, svc, recs, _ = paced_run({1: self.S1[1], 20: self.S1[20]}, sched=[fake_inference()] * n, watch=watch)
        self.assertEqual((meta["frames"], meta["windows"]), (n, 15))   # every frame, every segment and the last part
        held = {t: r["evaluated"] for t, r in recs.items() if r["evaluated"]["how"] == "kept_history"}
        self.assertEqual(sorted(held), [3.0, 4.0, 5.0, 6.0, 7.0, 8.0])
        for t, e in held.items():                                   # at the first frame past keep_s - segment_s
            self.assertAlmostEqual(e["at"], t + keep_s - seg)
            self.assertFalse(e["touch_complete"])                   # evaluated as it is: touch missing
        self.assertEqual({recs[t]["evaluated"]["how"] for t in recs if t > 8.0}, {"input_end"})
        self.assertLessEqual(max(spans), keep_s + keep_s - seg + 1e-9)   # the kept rows stay bounded
        self.assertGreater(max(spans), keep_s)                       # (longer than keep_s while a segment waits)
        frame_times = [round(i * DT, 6) for i in range(n)]           # segments due and not yet evaluated, per frame
        waiting = [sum(1 for t, r in recs.items() if t <= x < r["evaluated"]["at"]) for x in frame_times]
        self.assertLessEqual(max(waiting), (keep_s - seg) / seg + 1)    # at most keep_s - segment_s of segments wait
        self.assertGreaterEqual(max(waiting), 6)
        self.assertTrue(all(t1 >= kept_from for kept_from, ends in reports for t1 in ends))   # reports go with
        self.assertEqual(reports[-1][1], [2.0])                      # their rows: only the one whose rows are still kept

    def test_without_a_session_the_runner_keeps_its_own_cadence(self):
        no_session = {k: [{kk: vv for kk, vv in b.items() if kk != "session_id"} for b in v] for k, v in self.S1.items()}
        _, _, recs, seen = paced_run(no_session)
        self.assertEqual({t: (r["evaluated"]["how"], r["evaluated"]["at"]) for t, r in recs.items()},
                         {1.0: ("cadence", 1.0), 2.0: ("cadence", 2.0), 3.0: ("cadence", 3.0),
                          4.0: ("cadence", 4.0), 5.0: ("cadence", 5.0), 5.9: ("cadence", 5.9)})
        self.assertIn("column:tap_count", missing(recs[3.0]))       # (2, 3] not reported yet at 3.0, as before
        self.assertEqual(recs[4.0]["situation"]["name"], "looking_around")

    def test_an_older_sessions_windows_do_not_release_a_newer_sessions_segment(self):
        at = {1: [window_body(-2.0, 0.0, session_id="a")], 20: [window_body(0.0, 2.0, session_id="a")],
              30: [window_body(2.5, 3.0, session_id="b")],           # a new session from 2.5 s
              40: [window_body(2.0, 4.0, session_id="a")],           # a late window of the old one
              50: [window_body(3.0, 5.0, session_id="b")]}
        _, _, recs, _ = paced_run(at)
        e = {t: (r["evaluated"]["how"], r["evaluated"]["at"], r["evaluated"]["session_id"]) for t, r in recs.items()}
        self.assertEqual(e[3.0], ("touch", 3.0, "b"))
        self.assertEqual(e[4.0], ("touch", 5.0, "b"))               # a's window to 4.0 did not release it
        self.assertEqual(e[5.0], ("touch", 5.0, "b"))

    def test_one_second_touch_windows_release_one_segment_each(self):
        """The order screen's window of 1 s (with #107; 2 s on main), one per second, each sent when it ends:
        each releases the one segment that ends inside it, at the frame after it came, and is settled at that frame."""
        at = {1: [window_body(-1.0, 0.0, session_id="s1")]}
        at.update({10 * k: [window_body(k - 1.0, float(k), session_id="s1")] for k in range(1, 6)})
        seen = []
        _, svc, recs, _ = paced_run(at, watch=lambda s: seen.append((s.latest_t, s.settled)))
        ev = {t: (r["evaluated"]["how"], r["evaluated"]["at"], r["evaluated"]["touch_complete"])
              for t, r in recs.items()}
        self.assertEqual({t: ev[t] for t in (1.0, 2.0, 3.0, 4.0, 5.0)},
                         {float(k): ("touch", float(k), True) for k in range(1, 6)})
        releases = {}
        for t, (_, at_frame, _) in ev.items():
            releases.setdefault(at_frame, []).append(t)
        self.assertEqual([releases[float(k)] for k in range(1, 6)], [[float(k)] for k in range(1, 6)])   # one each
        self.assertEqual((recs[3.0]["situation"]["name"], recs[4.0]["situation"]["name"]),
                         ("looking_around", "looking_around"))      # as with the 2 s windows (S1)
        settled = dict(seen[1:])                                    # latest frame time -> settled before the next
        self.assertEqual([settled[float(k)] for k in range(1, 6)], [2, 3, 4, 5, 6])   # window (k-1, k] is number k+1
        self.assertEqual(svc.settled, 6)

    ONE_S = {1: [window_body(-1.0, 0.0, session_id="s1")],
             **{10 * k: [window_body(k - 1.0, float(k), session_id="s1")] for k in range(1, 6)}}   # 1 s windows

    def test_a_later_window_arriving_first_waits_for_the_earlier_one(self):
        """1 s windows with no press; (3, 4] comes before (2, 3], which comes 0.1 s later: segments 3.0 and 4.0 wait
        for it and read complete touch, the same situation as in the normal order (looking_around), instead of going
        out at 4.0 with (2, 3] blank (unknown, column:tap_count)."""
        late = {**self.ONE_S, 30: [], 40: [window_body(3.0, 4.0, session_id="s1")],
                41: [window_body(2.0, 3.0, session_id="s1")]}
        _, _, plain, _ = paced_run(self.ONE_S)
        _, _, recs, _ = paced_run(late)
        for t in (3.0, 4.0):
            self.assertEqual(plain[t]["situation"]["name"], "looking_around")
            self.assertEqual(recs[t]["situation"], plain[t]["situation"])
            self.assertEqual((recs[t]["evaluated"]["how"], recs[t]["evaluated"]["at"],
                              recs[t]["evaluated"]["touch_until"]), ("touch", 4.1, 4.0))
            self.assertNotIn("column:tap_count", missing(recs[t]))
        self.assertEqual(recs[5.0]["evaluated"]["at"], 5.0)

    def test_a_window_that_never_comes_holds_its_segment_to_the_kept_history_bound(self):
        """(2, 3] is never sent: segment 3.0 waits to the existing bound (its start about to leave the kept history:
        keep_s - segment_s after its end) and goes out as it is; the segments behind it, whose touch has come, go out
        with it, and the next ones on their touch again."""
        from app.modules.vision.chain import history_s
        keep_s, seg = history_s(bundle()) + bundle().chain.segment_s, bundle().chain.segment_s
        at = {1: [window_body(-1.0, 0.0, session_id="s1")]}
        at.update({10 * k: [window_body(k - 1.0, float(k), session_id="s1")] for k in range(1, 15) if k != 3})
        _, _, recs, _ = paced_run(at, sched=[fake_inference()] * 150)
        e = {t: (r["evaluated"]["how"], r["evaluated"]["at"]) for t, r in recs.items()}
        bound = round(3.0 - seg + keep_s, 4)
        self.assertEqual(e[3.0], ("kept_history", bound))
        self.assertFalse(recs[3.0]["evaluated"]["touch_complete"])   # (2, 3] blank
        self.assertEqual({t: e[t] for t in (4.0, 5.0, 9.0)}, {t: ("touch", bound) for t in (4.0, 5.0, 9.0)})
        self.assertEqual(e[10.0], ("touch", 10.0))

    def test_a_new_sessions_first_two_windows_in_reverse_order_are_judged_under_it(self):
        """Session a's 1 s windows end at 2.0; b's (3, 4] comes before (2, 3] (0.1 s later), which has b's press: the
        segment of (2, 3] waits, and goes out under b with b's touch (the press), as does 4.0."""
        at = {1: [window_body(-1.0, 0.0, session_id="a")], 10: [window_body(0.0, 1.0, session_id="a")],
              20: [window_body(1.0, 2.0, session_id="a")], 40: [window_body(3.0, 4.0, session_id="b")],
              41: [window_body(2.0, 3.0, tap=1, session_id="b")], 50: [window_body(4.0, 5.0, session_id="b")]}
        _, _, recs, _ = paced_run(at)
        e = {t: (r["evaluated"]["how"], r["evaluated"]["at"], r["evaluated"]["session_id"]) for t, r in recs.items()}
        self.assertEqual({t: e[t] for t in (2.0, 3.0, 4.0, 5.0)},
                         {2.0: ("touch", 2.0, "a"), 3.0: ("touch", 4.1, "b"), 4.0: ("touch", 4.1, "b"),
                          5.0: ("touch", 5.0, "b")})
        self.assertIs(recs[3.0]["evaluated"]["touch_complete"], True)   # b's press read on b's window

    def test_an_old_sessions_unsent_last_stretch_holds_the_new_session_for_one_segment_only(self):
        """Session a's last full window ends at 2.0 and its partial last window (2, 3.5] is never sent (the order
        screen drops it at a session change); b starts at 3.5. Segment 3.0 stays a's and is released as it is
        (later_ready) one segment_s after b's first window came, and b's first segment 4.0 goes with it, not
        keep_s - segment_s after 3.0 (the kept-history bound)."""
        from app.modules.vision.chain import history_s
        keep_s, seg = history_s(bundle()) + bundle().chain.segment_s, bundle().chain.segment_s
        at = {1: [window_body(-1.0, 0.0, session_id="a")], 10: [window_body(0.0, 1.0, session_id="a")],
              20: [window_body(1.0, 2.0, session_id="a")]}
        at.update({10 * k + 5: [window_body(k - 0.5, k + 0.5, session_id="b")] for k in range(4, 10)})   # (3.5, 4.5] ...
        _, svc, recs, _ = paced_run(at, sched=[fake_inference()] * 100)
        e = {t: (r["evaluated"]["how"], r["evaluated"]["at"], r["evaluated"]["session_id"]) for t, r in recs.items()}
        arrived = dict(svc.touch.state().arrived)["b"]                # the latest frame when (3.5, 4.5] came
        self.assertEqual(arrived, 4.4)
        self.assertEqual({t: e[t] for t in (2.0, 3.0, 4.0, 5.0)},
                         {2.0: ("touch", 2.0, "a"), 3.0: ("later_ready", round(arrived + seg, 4), "a"),
                          4.0: ("touch", round(arrived + seg, 4), "b"), 5.0: ("touch", 5.5, "b")})
        self.assertLess(e[4.0][1], 3.0 - seg + keep_s)
        self.assertFalse(recs[3.0]["evaluated"]["touch_complete"])   # (2, 3] blank: the touch-missing path


@unittest.skipUnless(HAS_CV2, SKIP)
class SettlingTests(unittest.TestCase):
    """When an accepted touch window is settled (touch_entry 'Acknowledgement'): a flush at or after its end has read
    it, and the sender has finished that flush's release and the ones before it."""

    def setUp(self):
        self.stubs = []

    def tearDown(self):
        for stub in self.stubs:
            stub.close()

    def stub(self, **kw):
        self.stubs.append(StubBackend(**kw))
        return self.stubs[-1]

    def test_a_window_settles_at_the_first_flush_at_or_after_its_end_with_no_segment_pending(self):
        """(0.0, 1.5] comes while the latest frame is 1.1 s: it releases segment 1.0 at 1.2 s, before its own end, and
        is settled only by the flush of the frame at 1.5 s, where no segment is pending. Without a sender at once."""
        at = {1: [window_body(-1.0, 0.0, session_id="s1")], 12: [window_body(0.0, 1.5, session_id="s1")]}
        seen = []
        _, svc, recs, _ = paced_run(at, watch=lambda s: seen.append((s.latest_t, s.settled)))
        settled = dict(seen[1:])
        self.assertEqual([settled[t] for t in (0.0, 0.1, 1.1, 1.2, 1.4, 1.5, 1.6)], [0, 1, 1, 1, 1, 2, 2])
        self.assertEqual(recs[1.0]["evaluated"]["how"], "touch")
        self.assertEqual(recs[1.0]["evaluated"]["at"], 1.2)
        self.assertTrue(all(t > 1.5 or r["evaluated"]["at"] < 1.5 for t, r in recs.items()))   # none pending at 1.5
        self.assertEqual(svc.settled, svc.touch.state().accepted)

    def test_a_flush_that_releases_nothing_settles_at_once(self):
        """Touch windows without a session release nothing to send: with the sender idle, the flush of the frame at
        the window's end settles it itself."""
        from app.modules.vision.tag_sender import TagSender
        stub = self.stub()
        seen = []
        meta, _, _, _ = paced_run({12: [window_body(1.0, 1.5)], 30: [window_body(1.5, 3.0)]},
                                  sender=TagSender(stub.url, bundle().chain.segment_s),
                                  watch=lambda s: seen.append((s.latest_t, s.settled)))
        settled = dict(seen[1:])
        self.assertEqual([settled[t] for t in (1.4, 1.5, 2.9, 3.0)], [0, 1, 1, 2])
        self.assertEqual((meta["tag_sender"]["offered"], stub.received), (0, []))

    def test_a_window_settles_only_after_the_sender_finished_its_release(self):
        """The backend holds its answer to the window that touch window (0, 1] released: the window stays unsettled
        while it holds (frames go on), and is settled once the answer came."""
        from app.modules.vision.tag_sender import TagSender
        hold = threading.Event()
        stub = self.stub(hold=hold)
        checks = {}

        def watch(svc):
            if svc.latest_t == 2.0 and not checks:                  # ten frames after the release of frame 10
                checks["arrived"] = stub.arrived.wait(10)
                checks["held"] = svc.settled
                hold.set()
                checks["after"] = wait_until(lambda: svc.settled >= 2)
        at = {1: [window_body(-1.0, 0.0, session_id="s1")], 10: [window_body(0.0, 1.0, session_id="s1")]}
        try:
            _, svc, recs, _ = paced_run(at, sender=TagSender(stub.url, 10.0), watch=watch)   # test value: the hold
        finally:                                                                            # decides, not the timeout
            hold.set()
        self.assertEqual(checks, {"arrived": True, "held": 1, "after": True})
        self.assertEqual(recs[1.0]["evaluated"]["at"], 1.0)
        self.assertEqual(stub.received[0][1]["window_end"], iso_at(1.0))
        self.assertEqual(svc.settled, 2)

    def test_a_window_whose_segment_went_out_before_its_end_settles_after_that_release(self):
        """(0.0, 1.5] comes while the latest frame is 1.1 s (a camera behind the order screen's clock): segment 1.0
        goes out at 1.2 s, before the window's end, and the backend holds its answer. The flush at 1.5 s releases
        nothing, so it settles once the release before it is finished, not at once."""
        from app.modules.vision.tag_sender import TagSender
        hold = threading.Event()
        stub = self.stub(hold=hold)
        checks = {}

        def watch(svc):
            if svc.latest_t == 1.5 and not checks:                  # the frame at the window's end is processed
                checks["arrived"] = stub.arrived.wait(10)
                checks["held"] = svc.settled
                hold.set()
                checks["after"] = wait_until(lambda: svc.settled >= 2)
        at = {1: [window_body(-1.0, 0.0, session_id="s1")], 12: [window_body(0.0, 1.5, session_id="s1")]}
        try:
            _, _, recs, _ = paced_run(at, sender=TagSender(stub.url, 10.0), watch=watch)   # test value: the hold
        finally:                                                                         # decides, not the timeout
            hold.set()
        self.assertEqual(checks, {"arrived": True, "held": 1, "after": True})
        self.assertEqual(recs[1.0]["evaluated"]["at"], 1.2)
        self.assertEqual(stub.received[0][1]["window_end"], iso_at(1.0))

    def test_a_replaced_release_settles_once_the_release_under_way_has_ended(self):
        """Release 1.0 (touch window 2) is held at the backend; release 2.0 (window 3) waits in the mailbox and release
        3.0 (window 4) replaces it. Window 3 is not settled while 1.0 is under way, although its release is finished
        (replaced); once 1.0 is answered, 3 and then 4 are settled, and 2.0 is never sent."""
        from app.modules.vision.tag_sender import TagSender
        hold = threading.Event()
        stub = self.stub(hold=hold)
        sender = TagSender(stub.url, 10.0)                          # test value: the hold decides, not the timeout
        checks = {}

        def watch(svc):
            if svc.latest_t == 3.0 and not checks:
                checks["arrived"] = stub.arrived.wait(10)
                checks["held"] = (svc.settled, sender.stats()["replaced"])
                hold.set()
                checks["after"] = (wait_until(lambda: svc.settled >= 3), wait_until(lambda: svc.settled >= 4))
        at = {1: [window_body(-1.0, 0.0, session_id="s1")]}
        at.update({10 * k: [window_body(k - 1.0, float(k), session_id="s1")] for k in range(1, 4)})
        try:
            paced_run(at, sender=sender, watch=watch)
        finally:
            hold.set()
        self.assertEqual(checks, {"arrived": True, "held": (1, 1), "after": (True, True)})
        self.assertEqual([b["window_end"] for _, b in stub.received[:2]], [iso_at(1.0), iso_at(3.0)])
        self.assertNotIn(iso_at(2.0), [b["window_end"] for _, b in stub.received])

    def test_windows_accepted_out_of_order_settle_each_at_its_own_end(self):
        """Two requests in flight at once: (9, 10] is accepted first (number 1), (8, 9] second (number 2). The flush
        of the frame at 9.5 s settles window 2 and its answer is let through; window 1 is not settled (no frame at or
        after 10.0 s yet), its answer still waits, and `settled` (every window up to it settled) stays 0. The frame at
        10.0 s settles window 1, and `settled` becomes 2. Each answer thread waits as the HTTP handler does."""
        threads, answers, checks = {}, {}, {}

        def answer(svc, number):
            answers[number] = svc.wait_settled(number)

        def watch(svc):
            if svc.latest_t == 9.4 and not threads:         # both accepted just before the frame at 9.5 s
                svc.settle_s = LONG_WAIT
                for number in (1, 2):
                    threads[number] = threading.Thread(target=answer, args=(svc, number))
                    threads[number].start()
            elif svc.latest_t == 9.5:                       # the flush of the frame at 9.5 s has run
                threads[2].join(10)
                checks[9.5] = (dict(answers), threads[1].is_alive(), svc.settled, svc.status()["settling"])
            elif svc.latest_t == 10.0:
                threads[1].join(10)
                checks[10.0] = (dict(answers), svc.settled)
        n = 102                                                     # frames to 10.1 s
        _, svc, _, _ = paced_run({95: [window_body(9.0, 10.0), window_body(8.0, 9.0)]}, sched=[fake_inference()] * n,
                                 watch=watch)
        self.assertEqual(checks, {9.5: ({2: True}, True, 0, {"accepted": 2, "settled": 0}),
                                  10.0: ({1: True, 2: True}, 2)})
        self.assertEqual((svc.waiting, svc.finished), ({}, set()))

    def test_the_answer_comes_after_the_backend_received_the_window_it_released(self):
        """Over HTTP: the order screen posts (0, 1] once the frame at 1.0 s is processed; the next frame releases
        segment 1.0 and the backend gets it (holding its answer). The touch window has no answer while the backend
        holds; it is answered once the backend has answered, while the camera loop is still paused (not stopped) and
        long before the wait bound (raised to LONG_WAIT here, so the bound cannot be what lets it through)."""
        from app.modules.vision.live import run_live
        from app.modules.vision.tag_sender import TagSender
        from app.modules.vision.touch_entry import start_server
        hold, looked = threading.Event(), threading.Event()
        stub = self.stub(hold=hold)
        svc = entry()
        svc.settle_s = LONG_WAIT
        server = start_server(svc, 0)
        base = f"http://127.0.0.1:{server.server_address[1]}"
        sender = TagSender(stub.url, 10.0)                          # test value: the hold decides, not the timeout
        events, faults = [], []
        sched = [fake_inference(y) for y in yaw_schedule()]

        def order_screen():
            req = urllib.request.Request(base + "/touch-windows", method="POST",
                                         data=json.dumps(window_body(0.0, 1.0, session_id="s1")).encode("utf-8"),
                                         headers={"Content-Type": "application/json"})
            with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req, timeout=10) as resp:
                events.append(("answer", resp.status))
        client = threading.Thread(target=order_screen)

        def frames_():
            for frame in timed_frames(len(sched)):
                if frame.index == 1:
                    svc.receive(window_body(-1.0, 0.0, session_id="s1"))      # names the session
                if frame.index == 11:                       # the frame at 1.0 s is processed: (0, 1] has ended
                    client.start()
                    wait_until(lambda: svc.touch.state().accepted == 2)
                if frame.index == 12:                       # the camera loop goes on once the test has looked
                    looked.wait(10)
                yield frame

        def run():
            try:
                run_live(frames_(), bundle(), models=FakeModels(sched), detector=FakeHeads(), direction=FakeDirection(),
                         print_fn=[].append, entry=svc, sender=sender)
            except Exception as e:                          # reported below
                faults.append(e)
        loop = threading.Thread(target=run)
        loop.start()
        paused = {}
        try:
            self.assertTrue(stub.arrived.wait(10))
            events.append(("backend", stub.received[0][1]["window_end"]))
            self.assertTrue(client.is_alive())              # no answer while the backend holds its own
        finally:
            hold.set()
            client.join(10)
            paused = {"answered": not client.is_alive(), "stopped": svc.stopped, "settled": svc.settled}
            looked.set()
            loop.join(30)
            server.shutdown()
            server.server_close()
        self.assertEqual(faults, [])
        self.assertEqual(events, [("backend", iso_at(1.0)), ("answer", 202)])
        self.assertEqual(paused, {"answered": True, "stopped": None, "settled": 2})   # settled: not the stop or bound


CONTRACT_DIR = os.path.join(os.path.dirname(AI_ENGINE_DIR), "contract")


def contract_example(test, name: str, path: str, method: str = "post") -> dict:
    """The request example of one path in contract/<name>; skips the test when the file is absent (the engine side
    can be merged before the contract files)."""
    file = os.path.join(CONTRACT_DIR, name)
    if not os.path.isfile(file):
        test.skipTest(f"contract/{name} is absent (the engine side checked out without the contract files)")
    with open(file, encoding="utf-8") as f:
        spec = json.load(f)
    return spec["paths"][path][method]["requestBody"]["content"]["application/json"]["example"]


def key_tree(value):
    """The keys of a JSON value, nested: dict -> {key: tree}, list -> [the merged trees of its items], else None."""
    if isinstance(value, dict):
        return {k: key_tree(v) for k, v in value.items()}
    if isinstance(value, list):
        merged = {}
        for item in value:
            tree = key_tree(item)
            if isinstance(tree, dict):
                merged.update(tree)
        return [merged] if merged else []
    return None


@unittest.skipUnless(HAS_NUMPY, SKIP)
class ContractExampleTests(unittest.TestCase):
    def test_the_touch_entry_takes_the_order_screens_example(self):
        from app.modules.vision.touch_entry import parse_request
        example = contract_example(self, "frontend-ai.openapi.json", "/touch-windows")
        req = parse_request(example)
        self.assertEqual(req.touch, {k: example["touch"][k] for k in ("tap_count", "miss_tap_count", "back_count")})
        self.assertEqual((req.session, req.screen, req.start_text, req.end_text),
                         (example["session_id"], example["screen_id"], example["window_start"], example["window_end"]))

    def test_the_sent_window_has_the_keys_of_the_backends_example(self):
        from app.modules.vision.chain import WindowJudge
        from app.modules.vision.tag_sender import vision_window
        example = contract_example(self, "ai-backend.openapi.json", "/api/v1/sessions/{session_id}/vision-windows")
        rows = looking_around_rows()
        body = vision_window(WindowJudge(bundle()).evaluate(rows, rows[-1]["t_s"]), "s1", lambda s: EPOCH0 + s)
        self.assertEqual(key_tree(json.loads(json.dumps(body))), key_tree(example))


VITE_DEFAULT = ("localhost", "5173")    # Vite's default server.host and server.port (Vite documentation)


class DocsTests(unittest.TestCase):   # plain Python: the documented command against this project's order screen
    def test_the_documented_origin_is_the_order_screens_dev_origin(self):
        import re
        pkg = os.path.join(os.path.dirname(AI_ENGINE_DIR), "frontend", "package.json")
        if not os.path.isfile(pkg):
            self.skipTest("frontend/package.json is absent (the engine side checked out without the order screen)")
        with open(pkg, encoding="utf-8") as f:
            dev = json.load(f)["scripts"]["dev"]
        host = re.search(r"--host[ =](\S+)", dev)
        port = re.search(r"--port[ =](\d+)", dev)
        origin = f"http://{host.group(1) if host else VITE_DEFAULT[0]}:{port.group(1) if port else VITE_DEFAULT[1]}"
        with open(os.path.join(AI_ENGINE_DIR, "app", "modules", "vision", "README.md"), encoding="utf-8") as f:
            readme = f.read()
        self.assertIn(f"--allow-origin {origin} ", readme)          # the two-links command
        from app.modules.vision import live
        self.assertIn(f"example {origin},", " ".join(live.__doc__.split()))


class SmokeToolTests(unittest.TestCase):   # the tool's helpers in plain Python, and one short run on fake perception
    def test_helpers_and_arguments(self):
        from app.modules.vision.tools import integration_smoke as smoke
        self.assertEqual(smoke.percentiles([4.0, 1.0, 3.0, 2.0, None]), {"p50": 2.5, "p95": 3.85, "max": 4.0, "n": 4})
        self.assertIsNone(smoke.percentiles([None]))
        self.assertEqual(smoke.epoch_of("2027-01-15T08:00:01.500Z"), EPOCH0 + 1.5)
        a = smoke.parse_args(["--seconds", "5"])
        self.assertEqual((a.threads, a.width, a.height, a.no_heads, a.params, a.out), (1, 640, 480, False, None, None))
        self.assertEqual((smoke.FEATURE_WINDOW_MS, smoke.SCREEN), (2000, "menu"))
        body = {"session_id": "s1", "window_start": "2027-01-15T08:00:01.000Z", "window_end": "2027-01-15T08:00:02.000Z",
                "situation": {"name": "none"}, "observations": {"gaze": True, "face_seen": True, "scene_tags": []},
                "model_version": "test"}
        self.assertIn("터치 단서 판정함(터치 창이 온 뒤)",
                      smoke.window_line(body, 10.0, {"how": "touch", "touch_complete": True}))
        self.assertIn("못 판정함", smoke.window_line(body, 10.0, {"how": "kept_history", "touch_complete": False}))

    @unittest.skipUnless(HAS_CV2, SKIP)
    def test_a_short_run_sends_the_named_sessions_windows_to_the_stub(self):
        import tempfile
        from app.modules.vision.tools import integration_smoke as smoke

        class PacedModels:                           # one fake inference per frame, at the tests' 10 frames a second
            inf = fake_inference()

            def infer(self, frame):
                time.sleep(DT)
                return self.inf

        cam = smoke.FakeCamera(6.5, 160, 120)
        self.assertEqual(cam.size_wh, (160, 120))
        lines = []
        with tempfile.TemporaryDirectory() as out:
            summary = smoke.run_smoke(cam, bundle(), models=PacedModels(), detector=FakeHeads(),
                                      direction=FakeDirection(), out_dir=out, print_fn=lines.append)
            self.assertEqual(sorted(os.listdir(os.path.join(out, "live"))), ["meta.json", "windows.jsonl"])
        r = summary["received"]
        self.assertGreaterEqual(summary["touch_windows"]["accepted"], 1)
        self.assertGreaterEqual(r["count"], 1)
        self.assertEqual(r["paths"], ["/api/v1/sessions/smoke/vision-windows"])
        self.assertTrue(all(set(item["body"]) == PAYLOAD_KEYS for item in summary["per_window"]))
        self.assertEqual(r["count"], summary["sender"]["sent"])
        self.assertEqual(summary["live"]["stop_reason"], "--seconds reached")
        self.assertTrue(any(line.startswith("[터치 창") for line in lines))
        got = [line for line in lines if line.startswith("[backend 받음]")]
        self.assertEqual(len(got), r["count"])
        self.assertTrue(all(" | 구간 " in line and " | 상황 " in line and "터치 단서 " in line for line in got))
        self.assertTrue(all(item["evaluated"] is not None for item in summary["per_window"]))   # each one found
        touch = [item for item in summary["per_window"] if item["evaluated"]["how"] == "touch"]
        self.assertTrue(touch)                                      # released by the stand-in's touch windows,
        self.assertTrue(all(item["evaluated"]["touch_complete"] for item in touch))   # reading only the session's rows
        self.assertIn("터치 단서 판정함(터치 창이 온 뒤)", "\n".join(got))
        self.assertGreaterEqual(r["touch_conditions"]["judged"], 1)


if __name__ == "__main__":
    unittest.main()
