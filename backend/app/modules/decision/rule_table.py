"""Rule table for the scenes 3-1 뒤에 줄, 3-2 일행 상의, 4-1 손 떨림, 4-2 헤맴, run in the backend, and the rows of
the scenes that read the vision scene tags (1-1 보조기구, 1-2 앉은 높이, 2-1 저시력, 2-2 새 손님).

A port of ai-engine/app/modules/vision/judgment/rule_table_v0.py (vision owner, 2026-10-22): the table and its names
are the spec. It differs from that table in three places. (1) The scene rows (1-1, 1-2, 2-1, 2-2) are not in it: they
take their names and ranks from its draft rows of 2026-11-22 (branch local/vision-scenes-v2-merged), and 1-1 and 1-2
are asks here (propose, held, withdrawn after no_response_s), not supports applied in a start window. (2) A row may
carry its own scope (Row.scope: the session for 1-1 and 1-2, the event for 2-2); the vision table derives every scope
from the tag or the screen visit. (3) 4-2 points at the next button and opens where there is one: on the menu with
the options dialog known closed only with a cart known not empty and a pause, pointing at [주문 확인] (with an empty
or unknown cart nothing is chosen yet, nothing to point at: no row); on the review screen at [주문하기] on a pause
only; a back opens it neither on the menu with the dialog known closed nor on the review screen (on the menu it
points at [담기] with the dialog open, at nothing with the dialog's state not known). The vision table opens it on a
back or a pause on every screen with steps left. The dialog's state and the cart are read only under the
demonstration switch, so the menu's conditions are a difference of the switch; the review screen's exclusion of a
back reads neither and acts in both modes (with the switch off a back on the review screen opens no 4-2, where the
vision table and rule_table_v0 open it). Both await the owners' word. The other rows are kept row for row.
decide() is a pure function of (window input, session state, params) and returns one decision per window; apply() /
tick() / react() change the session state the way JP 0-1 describes; react() takes the order screen's answer to an ask
(accept, refuse, revert, answered), which it sends under DECISION_SEND_SUPPORT (POST /sessions/{id}/support-reactions).
Thresholds come from DecisionParams only; this file holds none.

  scene  support                 output   rank  opens when                                              Jev
  2-2    continue_or_new_order   propose  0     a press in this window, the session's cart holds an     none
                                                item, and a user_changed event (an engine event id first
                                                received in an engine window whose previous received
                                                engine window ended at or after the end of the touch
                                                window with the first press) that no press has used
                                                (SessionState.user_changed_pending); the first press
                                                after the event uses it, row or not, unless a held ask
                                                keeps the row shut; asked once per event. A voice input
                                                (WindowInput.voice_inputs: voice ordering has no press)
                                                counts as that press in a measurable window; a window
                                                that uses one reads the cart of when the earliest voice
                                                request it uses was accepted (voice_cart_items), also
                                                with a press in it; this window's cart when that is
                                                not known. A request
                                                accepted before the event reached the backend is the
                                                previous customer's and never counts (the session
                                                service leaves it out of voice_inputs), as a press made
                                                before the event does not use it
  1-2    lower_screen            propose  1     scene tag seated_height, or aid_use with the class       none
                                                wheelchair; the session has had a press, the options
                                                dialog not open, the screen's ask gate not false
                                                (WindowInput.can_offer); asked once per session
  1-1    voice_order             propose  1     scene tag aid_use with a class other than wheelchair     none
                                                (crutch, cane, walker, or no class named), the options
                                                dialog not open, the ask gate not false, on the menu
                                                screen; with no press in the session yet only when the
                                                ask gate is true (not known: it waits for the press) and
                                                the latest engine window itself reads the aid and a face;
                                                asked once per session, and while nobody has used it once
                                                per person (a change of user, DecisionRepository.
                                                note_user_changed); 1-2 first when both (seated height
                                                with a stick class: 1-1 then also waits for the
                                                session's press); a session in which a wheelchair was read
                                                (in any engine window of a bound, this window's
                                                included; SessionState.wheelchair_seen) gets 1-2 only
  3-2    wait_hold_timer         wait     2     tag consulting_companion, or the scene tag phone_use     none
                                                (the phone path; alone it opens or keeps the wait in a
                                                window that is not measurable, where no other row runs)
  3-1    remaining_steps_notice  apply    3     tag looking_back_with_people_behind, steps left/unknown  fit, or choice
         (delay_responsibility_notice with the switch on:                                               with DEFER
          an encouragement line since the vision table's change of 2026-11-17, the code name kept)
         (with JEV_CHOICE_APPLY, params.jev_choice_on: notice, encouragement and the gated DEFER are the choice;    choice
          DecisionService holds the decision one window for Jev's answer and opens it with choose())
  4-1    large_button            propose  4     near misses fixed at once >= tremor_miss_min (facing),  fit (facing)
                                                >= tremor_miss_min_no_gaze (gaze unknown); steps left;
                                                크게 보기 free (below)
  2-1    large_text              propose  6     a zoom attempt in the recent span, or scene tag          fit
                                                face_approach with a press in the session (no options
                                                dialog gate: the order screen shows this ask in the
                                                dialog); steps left; 크게 보기 free (below); the cues
                                                name the cues that held (held_by)
  4-2    highlight_next_action   apply    7     a back, or a pause after choosing >= lost_pause_s      fit
                                                (lost_pause_s_vision with looking_around only, not
                                                with a gaze at the screen); target the next button:
                                                cart-add (options dialog open: back or pause),
                                                review-open (menu, dialog known closed, cart known not
                                                empty: pause only), order-submit (review: pause only);
                                                not on the menu with the dialog known closed and the
                                                cart empty or unknown; once a 4-2 a back opened was
                                                withdrawn for a changed target, the back does not open
                                                it again in that screen visit (back_highlight_scope)
  2-1    highlight_large_view_   apply    8     scene tag face_approach, the session has had a press,   fit
         help                    (quiet)        steps left, the options dialog not open, 크게 보기 not
                                                on, active or refused; ranked after the ask and kept
                                                out by a held ask, it opens only once a 크게 보기 ask
                                                was withdrawn in the screen visit
The three supports that change the screen's mode, voice ordering (1-1), the low screen (1-2) and 크게 보기, are not on
together: while one of them is on (WindowInput.supports_on, or active), the asks of the other two stay shut (MODES; the
2-1 ring follows the 크게 보기 asks), and a held ask of the other two (or the ring) is withdrawn in its scope at the
first window that shows the mode on, measurable or not (reason "withdraw condition other_mode_on"); turned off again,
they open under their own rules and scopes; settings not known: as before. A support accepted through react() is
active from the answer on, before the screen's settings show it, and stays active until the order screen reports a
revert (a setting it turns off without one stays active here). 2-2 and the quiet supports (4-2, 3-1, 3-2) are not part
of it.
크게 보기 is one support (text and buttons big together) with two code names, large_text (2-1) and large_button
(4-1): each of the two asks stays closed while the other is held, active, refused or withdrawn in the same screen
visit. A setting the customer already has on (WindowInput.supports_on: large text, large buttons, the low screen,
voice ordering) counts as active, so no row asks for it. Withdraw: 3-2 touch_resumed; 3-1, 4-2 cart_progress (a screen
forward; for 3-1 also the session's cart quantity grown since it opened, WindowInput.cart_items; a withdrawn 3-1
shuts both its variants, the notice and the encouragement line, in its tag scope); 4-2 also a target changed since it
opened, in a measurable window that would keep it (its screen scope stays open, but a back that opened it does not
open it again in that visit: _keep_unless_target_changed); 4-1, 2-1, 1-1, 1-2 and the 2-1 ring: another screen mode
on (above); 2-2: none. An ask lapses after no_response_s and is not asked again
in its scope: the session for 1-1 and 1-2, the event for 2-2, the screen visit otherwise; the customer's answer ends
it at once through react(): accept active, refuse refused, both for the session (a refuse or revert is final: a later
accept does not make it active), answered withdrawn in its scope as a lapse. An unknown tag opens no tag row; the touch rows still run. A scene tag that is unknown, absent or not
judged opens no scene row. The 3-2 wait is a session action: the withdrawn filter skips it and it carries
session_signal {name: hold_timer} when opened and in every measurable window that keeps it, and in a window that is not
measurable when the phone path keeps it.
"""

from __future__ import annotations

import copy
from dataclasses import replace

from app.modules.decision.schemas import (
    AID_USE, APPROACH, AROUND, BIG, BIG_VIEW, BUSY, CHANGED, DEFER, DELAY, HIGHLIGHT, HOLD_TIMER, LARGE_TEXT, LARGE_VIEW,
    LOWER, NOTICE, PHONE, QUEUE, QUIET_APPLY, SEATED, SWAP, TAGS, UNKNOWN, VOICE, WAIT, WHEELCHAIR, Decision,
    DecisionParams, Held, Row, SessionState, WindowInput,
)

SESSION_SCOPE = ("session",)   # the scope of an ask made at most once per session (1-1, 1-2)
# The supports that change the screen's mode: voice ordering, the low screen and 크게 보기 (two code names). They are not
# to be on together (the owner, 2026-12-01), so while one of them is on the asks of the other two stay shut.
MODES = (frozenset({VOICE}), frozenset({LOWER}), BIG_VIEW)

WHAT = {   # one English line per support for Jev (names and English only)
    WAIT: "Wait and show nothing while the user talks with a companion",
    NOTICE: "Tell the user how many steps are left before payment, without a popup",
    DELAY: "Encourage the user with one line that there is no need to hurry, without a popup",
    BIG: "Ask the user whether the buttons should become bigger",
    HIGHLIGHT: "Highlight the next action on this screen with one line of guidance, without changing the layout",
    DEFER: "Show nothing now and do not ask about bigger buttons while people wait behind the user",
    LARGE_TEXT: "Ask the user whether the text should become bigger",
    LARGE_VIEW: "Highlight the help button that makes the screen bigger, without a popup and without changing the "
                "layout",
}
FIT_CRITERIA = {
    NOTICE: {"true": "People are waiting behind the user and the user still has steps left before payment, so telling "
                     "them the remaining steps helps them finish",
             "false": "Nobody is waiting behind the user, no steps are left, or the user already has or refused this "
                      "support"},
    BIG: {"true": "Presses keep landing just outside the buttons while the user faces the screen, so bigger buttons "
                  "would help",
          "false": "The misses come from scrolling or quick quantity taps, the user is not facing the screen, or the "
                   "user already has or refused bigger buttons"},
    HIGHLIGHT: {"true": "The user faces the screen but goes back or pauses without choosing, so pointing at the next "
                        "action helps",
                "false": "The user reads or chooses steadily, talks with a companion, or already has or refused this "
                         "help"},
    LARGE_TEXT: {"true": "The user tries to zoom in on the screen (spreads two fingers or taps text twice), or the "
                         "user's face comes close to the screen while operating it, so bigger text would help",
                 "false": "The gesture is a scroll or a hand resting on the screen, the face comes close only to reach "
                          "a button, or the user already has or refused bigger text"},
    LARGE_VIEW: {"true": "The user's face comes close to the screen while operating it, so pointing at the help button "
                         "for a bigger screen helps",
                 "false": "The face comes close only to reach a button, or the user already has or refused bigger "
                          "text"},
}
CHOICE_CRITERIA = {   # the 3-1 choice
    NOTICE: "Tell the user how many steps are left before payment, without a popup, and keep the bigger-button question "
            "for a later window; fits when near misses keep repeating on the same button or quick corrections follow "
            "them",
    DEFER: "Show nothing now and do not ask about bigger buttons while people wait behind the user; fits when near "
           "misses on the same button are few and the user keeps looking back at the people waiting",
    DELAY: "Encourage the user with one line that there is no need to hurry, without a popup; fits when the user presses "
           "quickly or misses while hurrying, so calming the pace helps more than counting the steps left",
}

# Execution fields (JP 2-5 decision_meta): notices carry the progress line and a text id; the 4-2 highlight targets
# the next button: the options dialog's cart-add button on the menu, [주문 확인] (review-open) on the menu with the
# options dialog closed and a cart, and [주문하기] (order-submit) on the review screen.
NOTICE_EXECUTION = {NOTICE: ("cart_progress", "steps_left_notice"), DELAY: ("cart_progress", "delay_responsibility_notice")}
CART_ADD_TARGET = "cart-add"
REVIEW_OPEN_TARGET = "review-open"
ORDER_SUBMIT_TARGET = "order-submit"
# The 2-1 highlight points at the order screen's help entry [화면 도움] (frontend EntryRow.tsx data-log-target), where
# 크게 보기 is: the screen has no separate 크게 보기 button (the vision table's draft target).
LARGE_VIEW_TARGET = "support-toggle"


def cart_known_filled(inp: WindowInput) -> bool:
    """The session's cart is known to hold an item in this window (WindowInput.cart_items, the backend's own cart)."""
    return inp.cart_items is not None and inp.cart_items > 0


def execution(support: str | None, inp: WindowInput) -> dict:
    target, message = NOTICE_EXECUTION.get(support, (None, None))
    if support == LARGE_VIEW:
        target = LARGE_VIEW_TARGET
    if support == HIGHLIGHT:
        if inp.screen == "menu" and inp.options_open is True:
            target = CART_ADD_TARGET
        elif inp.screen == "menu" and inp.options_open is False and cart_known_filled(inp):
            target = REVIEW_OPEN_TARGET
        elif inp.screen == "review":
            target = ORDER_SUBMIT_TARGET
    return {"steps_left": inp.steps_left, "target_id": target, "message_id": message}


def _withdrawn(state: SessionState, support: str, scope: tuple) -> bool:
    return any(w["support"] == support and tuple(w["scope"]) == tuple(scope) for w in state.withdrawn)


def _withdraw_met(held: Held, inp: WindowInput) -> bool:
    """The held decision's withdraw condition holds in this window. cart_progress is a screen forward; for 3-1 (the
    notice and the encouragement line) also the session's cart quantity grown since the decision opened (the cues keep
    the quantity of its opening window; the design's 장바구니가 나아가면 지움), both quantities known."""
    if held.withdraw_on == "touch_resumed":
        return bool(inp.taps_segment)
    if held.withdraw_on == "cart_progress":
        opened_with = held.decision.cues.get("cart_items") if held.support in (NOTICE, DELAY) else None
        grown = opened_with is not None and inp.cart_items is not None and inp.cart_items > opened_with
        return inp.progress_segment is True or grown
    return False


def _other_mode_on(mode: frozenset, inp: WindowInput, state: SessionState) -> bool:
    """Another of the three modes is on (the page's settings or accepted here); settings not known: none."""
    on = set(inp.supports_on or ()) | set(state.active)
    return any(other & on for other in MODES if other != mode)


def _mode_shut(held: Held, inp: WindowInput, state: SessionState) -> bool:
    """The held decision is an ask of one of the three screen modes, or the 2-1 help ring (which follows the 크게 보기
    asks), and another mode is now on: its own gate (_other_mode_on) is shut, so it is withdrawn rather than left to
    show over the other mode."""
    mode = BIG_VIEW if held.support == LARGE_VIEW else next((m for m in MODES if held.support in m), None)
    return mode is not None and _other_mode_on(mode, inp, state)


def scene_tag(inp: WindowInput, name: str) -> bool | None:
    """The status of a scene tag in this window's situation (its `tags`, PairedVision.scene_tag_states, given under
    DECISION_SEND_SUPPORT): True / False, or None when it is unknown, absent, or the window was not judged (the scene
    rows stay shut on None). The vision rule table's own reader."""
    for t in (inp.situation or {}).get("tags") or ():
        if t.get("name") == name:
            return t["status"] if isinstance(t.get("status"), bool) else None
    return None


def aid_class(inp: WindowInput) -> str | None:
    """The class behind a true aid_use (crutch, cane, walker, wheelchair; PairedVision.scene_tag_states), None when
    aid_use is not true or its evidence names no class (the older reading)."""
    for t in (inp.situation or {}).get("tags") or ():
        if t.get("name") == AID_USE and t.get("status") is True:
            return t.get("aid_class")
    return None


def aid_at_screen(inp: WindowInput) -> bool:
    """Whether the latest engine window of the bound itself reads aid_use true with a face seen (the aid_use item's
    at_screen, PairedVision.scene_tag_states); False without that key. 1-1 without a press reads it."""
    return any(t.get("name") == AID_USE and t.get("at_screen") is True for t in (inp.situation or {}).get("tags") or ())


def wheelchair_seen(inp: WindowInput) -> bool:
    """Whether a window in the bound read aid_use true with the class wheelchair (the aid_use item's wheelchair_seen,
    PairedVision.scene_tag_states), whatever class aid_class gives; an item without that key counts its own class.
    It shuts 1-1 and is kept for the session (meta wheelchair_seen); 1-2 reads aid_class only."""
    for t in (inp.situation or {}).get("tags") or ():
        if t.get("name") == AID_USE and t.get("status") is True:
            return t.get("wheelchair_seen") is True or t.get("aid_class") == WHEELCHAIR
    return False


def phone_path(inp: WindowInput) -> bool:
    """3-2's path besides the companion, as the vision rule table's phone_path: the scene tag phone_use is true. decide
    lets it open or keep the 3-2 wait in a window that is not measurable, and nothing else there."""
    return scene_tag(inp, PHONE) is True


def candidate_rows(inp: WindowInput, state: SessionState, p: DecisionParams, tag: str | None, tag_scope: tuple,
                   screen_scope: tuple) -> list[Row]:
    """The rows this window opens after the JP 0-2 filter (active, refused, the held support, the same scope's
    withdrawn; the withdrawn filter is for supports shown on the screen, not for the 3-2 wait). A support the
    customer already has on (inp.supports_on) counts as active."""
    on = set(inp.supports_on or ())
    excluded = set(state.active) | set(state.refused) | on | ({state.held.support} if state.held else set())

    def free(support: str, scope: tuple) -> bool:
        return support not in excluded and not _withdrawn(state, support, scope)

    def other_mode_on(mode: frozenset) -> bool:
        return _other_mode_on(mode, inp, state)

    rows: list[Row] = []
    changes = state.user_changed_pending                         # 2-2: a press with a cart after a new customer came
    # A voice input (a request the session's voice API accepted since the previous window) is the new customer's first
    # action as a press is: voice ordering has no press. A request accepted before the pending event reached the
    # backend is not among them (DecisionService.retire_previous_voice). Only measurable windows reach this row. A
    # window that uses a voice input reads the cart that customer found, kept when the earliest voice request it uses
    # was accepted (voice_cart_items), also with a press in the window, so the customer's own spoken order is not read
    # as a cart left behind; not known (no such value, or an utterance the order screen handled itself): this window's
    # cart. In a session with no press yet (a customer asked at the start screen who only speaks) a voice input uses the
    # event without this row: the dialog's two answers need a touch, and the engine may name a change for the same person.
    cart = inp.cart_items
    if inp.voice_inputs and inp.voice_cart_items is not None:
        cart = inp.voice_cart_items
    if (inp.taps_segment or (inp.voice_inputs and state.first_press)) and cart and changes:
        swap_scope = ("swap", changes[-1])                       # one ask per event: the id received last
        if free(SWAP, swap_scope):
            rows.append(Row(SWAP, "2-2", "propose", 0, False, None, False,
                            cues={CHANGED: list(changes), "cart_items": cart}, scope=swap_scope))
    pressed = state.first_press or bool(inp.taps_segment)        # the session has had a press, this window's included
    dialog_closed = inp.options_open is not True                 # an ask does not lapse unseen behind the options dialog
    # nor behind what else keeps the screen from showing an ask (its own gate; not known: as without the block)
    offerable = dialog_closed and inp.can_offer is not False
    if offerable:                                                # 1-2, then 1-1 (equal rank: the first listed opens)
        seated, wheelchair = scene_tag(inp, SEATED), aid_class(inp) == WHEELCHAIR   # a wheelchair: 1-2, never 1-1
        if pressed and (seated is True or wheelchair) and free(LOWER, SESSION_SCOPE) and not other_mode_on(MODES[1]):
            rows.append(Row(LOWER, "1-2", "propose", 1, False, None, False,
                            cues={SEATED: seated, "aid_class": aid_class(inp)}, scope=SESSION_SCOPE))
        # 1-1 needs no press: a customer with a crutch or a cane may not be able to touch the screen. Without one the
        # screen must say it can show the ask (a screen that does not send its gate may have its start screen up, where
        # the ask would lapse unseen), and the aid and a face must be in the latest engine window itself: the bound holds
        # two, and one may still be of the person who just left. With seated height true it waits for the press, so 1-2
        # opens first as when both hold.
        # voice ordering exists on the menu screen only; a wheelchair read in any window of this bound, whatever class
        # the freshest one names, or earlier in the session: 1-2 only
        unpressed = inp.can_offer is True and seated is not True and aid_at_screen(inp)
        if ((pressed or unpressed) and scene_tag(inp, AID_USE) is True
                and not wheelchair_seen(inp)
                and not state.wheelchair_seen and inp.screen == "menu" and free(VOICE, SESSION_SCOPE)
                and not other_mode_on(MODES[0])):
            rows.append(Row(VOICE, "1-1", "propose", 1, False, None, False, cues={AID_USE: True}, scope=SESSION_SCOPE))
    phone = phone_path(inp)
    if (tag == BUSY or phone) and WAIT not in excluded:          # 3-2: a session action, re-opened at every trigger
        # the cues name the paths that hold: the companion tag on the companion path, the phone path as path
        cues = ({"tag": tag} if tag == BUSY else {}) | ({"path": PHONE} if phone else {})
        rows.append(Row(WAIT, "3-2", "wait", 2, True, "touch_resumed", False, cues=cues))

    steps_open = inp.steps_left is None or inp.steps_left > 0
    tremor = None                                                                    # 4-1 (steps left)
    deferred = _withdrawn(state, DEFER, tag_scope)
    big_view_free = (free(BIG, screen_scope) and free(LARGE_TEXT, screen_scope)    # 크게 보기: either code name
                     and not other_mode_on(BIG_VIEW))
    if steps_open and inp.fixes_recent is not None and not deferred and big_view_free:
        cues = {"misses_recent": inp.misses_recent, "fixes_recent": inp.fixes_recent, "facing_screen": inp.gaze}
        if inp.gaze is True and inp.fixes_recent >= p.tremor_miss_min:
            tremor = Row(BIG, "4-1", "propose", 4, False, None, True, "fit", "wait", cues=cues)
        elif inp.gaze is None and inp.fixes_recent >= p.tremor_miss_min_no_gaze:    # raised criterion, no Jev
            tremor = Row(BIG, "4-1", "propose", 4, False, None, False, None, None, cues={**cues, "raised": True})
    if tremor is not None:
        rows.append(tremor)
    gated = tremor is not None and inp.gaze is True   # a 4-1 row without the gaze gate is no defer premise

    group_held = state.held is not None and state.held.support in (NOTICE, DELAY)
    # A chosen defer (choose()) keeps 3-1 shut in its tag scope as it keeps 4-1 shut there.
    if tag == QUEUE and steps_open and not group_held and not deferred:              # 3-1
        if p.delay_notice_on:
            options = (DELAY,) if free(DELAY, tag_scope) else ()
        elif p.jev_choice_on:
            # JEV_CHOICE_APPLY: the notice (the default), the encouragement line, and the defer under today's gate
            options = tuple(o for o in (NOTICE, DELAY) if free(o, tag_scope))
            if options and p.defer_option_on and gated and free(DEFER, tag_scope):
                options += (DEFER,)
        else:
            options = (NOTICE,) if free(NOTICE, tag_scope) else ()
            if options and p.defer_option_on and gated and free(DEFER, tag_scope):
                options += (DEFER,)
        if options:
            kind = "choice" if len(options) >= 2 else ("fit" if options[0] == NOTICE else None)
            # cart_items: the session's cart quantity in the opening window, which cart_progress compares (_withdraw_met)
            rows.append(Row(options[0], "3-1", "apply", 3, True, "cart_progress", kind is not None, kind,
                            "wait" if kind == "fit" else None, options,
                            cues={"tag": tag, "steps_left": inp.steps_left, "options": list(options),
                                  "cart_items": inp.cart_items}))

    # 4-2 points at the next button (execution): [담기] in the options dialog, [주문 확인] on the menu with the dialog
    # known closed, [주문하기] on the review screen. On the plain menu it needs a cart known not empty: with an empty or
    # unknown cart nothing is chosen yet and there is nothing to point at, so no row.
    plain_menu = inp.screen == "menu" and inp.options_open is False
    if steps_open and (not plain_menu or cart_known_filled(inp)) and free(HIGHLIGHT, screen_scope):   # 4-2
        # Only looking around lowers the pause bound. A customer who is ordering almost always faces the screen, so a gaze
        # lowered it nearly always and the highlight came too soon (the owner, 2026-11-30); facing_screen stays in the cues.
        raised = tag == AROUND
        pause_min = p.lost_pause_s_vision if raised else p.lost_pause_s
        # A back opens the [담기] case only (and, with the dialog's state not known, off the review screen as before):
        # a customer who has just come back from the review screen is not pointed at [주문 확인] at once, nor at
        # [주문하기] on going to the review screen again; those two open on the pause only. The review screen's
        # exclusion reads no pilot input, so it acts with the switch off too. Once a 4-2 the back opened was withdrawn
        # for a changed target (SessionState.back_highlight_scope), the back in the span does not open it again in that
        # screen visit; the pause path stays.
        back_points = not plain_menu and inp.screen != "review" and state.back_highlight_scope != screen_scope
        back = back_points and inp.backs_recent is not None and inp.backs_recent >= p.lost_back_min
        pause = inp.pause_s is not None and inp.pause_s >= pause_min
        if back or pause:
            # held_by: the paths that held, so a withdrawal for a changed target knows whether the back opened it
            rows.append(Row(HIGHLIGHT, "4-2", "apply", 7, False, "cart_progress", True, "fit", "wait",
                            cues={"backs_recent": inp.backs_recent, "pause_s": inp.pause_s, "pause_min_s": pause_min,
                                  "looking_around": tag == AROUND, "facing_screen": inp.gaze,
                                  "held_by": [path for path, holds in (("back", back), ("pause", pause)) if holds]}))

    approach = scene_tag(inp, APPROACH)                                              # 2-1 (steps left)
    # The ask: a zoom attempt, or the face close to the screen in a session that has had a press. No options-dialog
    # gate: the order screen shows the 크게 보기 ask inside the options dialog. The cues name the cues that held.
    zoom, near = inp.zoom_attempt is True, pressed and approach is True
    held_by = [cue for cue, holds in (("zoom_attempt", zoom), (APPROACH, near)) if holds]
    if steps_open and held_by and big_view_free:
        rows.append(Row(LARGE_TEXT, "2-1", "propose", 6, False, None, True, "fit", "wait",
                        cues={"zoom_attempt": zoom, APPROACH: approach, "held_by": held_by}))
    # The help ring ranks after the ask and cannot replace a held ask (_transition), so it opens only where neither
    # 크게 보기 ask can: one of them withdrawn in this screen visit (an unanswered ask lapses after no_response_s),
    # with the face still close.
    big_view_known = BIG_VIEW & (set(state.active) | set(state.refused) | on)
    if steps_open and pressed and approach is True and dialog_closed and not big_view_known and not other_mode_on(BIG_VIEW) \
            and free(LARGE_VIEW, screen_scope):                                     # the face again: the help ring
        rows.append(Row(LARGE_VIEW, "2-1", "apply", 8, False, None, True, "fit", "wait", cues={APPROACH: True}))
    return rows


def evidence_counts(situation: dict | None) -> dict:
    """{event kind: number of events} behind the situation tag (names and counts only)."""
    kinds: dict[str, int] = {}
    for eid in {item["event_id"] for item in (situation or {}).get("evidence", []) if "event_id" in item}:
        kind = eid.split("@")[0]
        kinds[kind] = kinds.get(kind, 0) + 1
    return dict(sorted(kinds.items()))


def situation_known(situation: dict | None) -> bool:
    """A judged situation with a tag other than unknown. Not judged and unknown both mean "do not know"."""
    return situation is not None and situation.get("name") not in (None, UNKNOWN)


def jev_state(inp: WindowInput, state: SessionState) -> dict:
    """The Jev state of a window: code-made names and values only, in the vision rule table's field names.

    Nothing is asserted that was not observed: without a known situation the tag and looking_around are null,
    not "no tag" and "not looking around".
    """
    sit = inp.situation or {}
    known = situation_known(inp.situation)
    conf = sit.get("confidence")
    return {
        "situation": {"tag": sit.get("name") if known else None, "evidence": evidence_counts(sit) if known else {},
                      "dropped_cues": ["mouth_moving"] if isinstance(conf, dict) and not conf.get("quality_ok") else []},
        "screen": {"name": inp.screen, "steps_left": inp.steps_left},
        "touch": {"misses_recent": inp.misses_recent, "fixes_recent": inp.fixes_recent, "backs_recent": inp.backs_recent,
                  "pause_s": None if inp.pause_s is None else round(inp.pause_s, 1)},
        "vision": {"facing_screen": inp.gaze, "looking_around": (sit.get("name") == AROUND) if known else None},
        "session": {"active": list(state.active), "held": state.held.support if state.held else None,
                    "refused": list(state.refused), "withdrawn": [w["support"] for w in state.withdrawn]},
    }


def jev_request(row: Row, kind: str, inp: WindowInput, state: SessionState) -> dict:
    """The Jev question of a decision: {"state", "questions"}. The model is added by the caller (backend setting).
    The 2-1 rows add their cues to the state (touch.zoom_attempt, vision.face_approach), as the vision table does."""
    st = jev_state(inp, state)
    if row.scene == "2-1":
        st["touch"]["zoom_attempt"] = inp.zoom_attempt
        st["vision"]["face_approach"] = scene_tag(inp, APPROACH)
    if kind == "choice":
        questions = {"queue_support": {
            "type": "choice",
            "instructions": "Choose the one support the kiosk gives the user described in `situation`, `screen` and "
                            "`touch` in this window.",
            "criteria": {o: CHOICE_CRITERIA[o] for o in row.options},
        }}
    else:
        questions = {"proposal_fits": {
            "type": "noul",
            "instructions": {"proposed_support": {"name": row.support, "what": WHAT[row.support]},
                             "question": "Does `proposed_support` fit the user described in `situation`, `screen`, "
                                         "`touch`, `vision` and `session`?"},
            "criteria": FIT_CRITERIA[row.support],
        }}
    return {"state": st, "questions": questions}


def _policy(row: Row, asked: bool, p: DecisionParams) -> dict:
    """JP 2-1 policy: None thresholds = no criterion yet (shadow)."""
    choice = row.jev_kind == "choice"
    return {"kind": row.jev_kind if asked else None, "ask_jev": asked, "lowered_action": row.lowered_action,
            "raised_action": None, "T_LOWER": None, "T_AID": None, "T_CHOICE": None,
            "default_choice": row.options[0] if row.options else None,
            "choice_actions": {o: ("apply" if o != DEFER else "wait") for o in row.options} if choice else None,
            "jev_deadline": "next_segment", "no_response_s": p.no_response_s}


def _window_scopes(inp: WindowInput, state: SessionState) -> tuple[bool, str | None, tuple, tuple, dict]:
    """(situation known, tag of this window, tag scope, screen scope, meta): the one place the scopes are made."""
    known = situation_known(inp.situation)
    name = inp.situation.get("name") if known else None
    tag = name if known else state.tag_last                 # an unknown window continues the previous tag
    screen_changed = inp.screen != state.screen_last
    tag_since = inp.t if (tag != state.tag_last or screen_changed or state.tag_since is None) else state.tag_since
    screen_since = inp.t if (screen_changed or state.screen_since is None) else state.screen_since
    meta = {"t": inp.t, "tag": tag, "tag_since": tag_since, "screen": inp.screen, "screen_since": screen_since,
            "situation_known": known}
    return known, name, ("tag", tag, tag_since), ("screen", inp.screen, screen_since), meta


def _transition(held: Held | None, row: Row, t: float) -> str:
    """open | replace | keep for the best row against the held decision (JP 0-3 ④⑤⑥) in the window ending at t.

    A decision shown from this very window stays in it against a row that does not rank ahead of it: the 3-1 choice
    that choose() opened here (JEV_CHOICE_APPLY) answers the window that opens it, and an ask ranked after it (4-1, 2-1)
    replaces it from the next window on, as it replaces the notice one window after it opened without the switch. A
    row ranked ahead (2-2, 1-1, 1-2, the 3-2 wait) replaces it in that window as it replaces any shown notice. Every
    other decision was shown in an earlier window (apply() shows it after the window's decision), so this changes
    nothing for them."""
    if held is None:
        return "open"
    if held.status == "shown" and held.shown_t == t and row.rank >= held.rank:
        return "keep"
    if held.action == "propose":                                                    # an open ask stays
        return "replace" if (row.action == "wait" and row.rank < held.rank) else "keep"
    quiet_shown = held.status == "shown" and held.action == "apply" and held.support in QUIET_APPLY
    return "replace" if (row.rank < held.rank or (quiet_shown and row.action == "propose")) else "keep"


def decide(inp: WindowInput, state: SessionState, params: DecisionParams) -> Decision:
    """One decision for one window (JP 0-3 order, after a held mode ask or help ring whose gate another screen mode
    now shuts is withdrawn, measurable or not: not measurable -> keep / none, except that the phone path may open or
    keep the 3-2 wait there; withdraw; no row -> keep / none;
    nothing held -> open; a decision shown from this window (the 3-1 choice opened here) stays unless the row ranks
    ahead; a held ask stays unless a 3-2 wait ranked ahead comes; otherwise replace when the row ranks ahead or a shown
    quiet notice meets an ask; else keep). Where a measurable window would keep a 4-2 highlight whose target changed,
    it withdraws it instead (_keep_unless_target_changed)."""
    known, name, tag_scope, screen_scope, meta = _window_scopes(inp, state)
    if inp.taps_segment:                                    # a press, measurable or not
        meta["pressed"] = True
    # The first press after a change uses it, row or not: 2-2 opens with a cart, an empty or unknown cart uses it up.
    # A held ask keeps every row but a 3-2 wait ranked ahead of it shut (_transition): the event waits for a press
    # after that ask has ended. A voice input counts as that press, in a measurable window only (where the 2-2 row can
    # open; a voice input does not count as the session's first press, but with no press before it, it gives the time
    # after which a change of user counts: meta voice_used, apply).
    if inp.voice_inputs:
        meta["voice_used"] = True
    if inp.taps_segment or (inp.voice_inputs and inp.measurable):
        asking = state.held is not None and state.held.action == "propose"
        if state.user_changed_pending and not asking:
            meta["user_changed_used"] = list(state.user_changed_pending)
    # A wheelchair read in a placed window, measurable or not (no face, no press), in any engine window of its bound:
    # no 1-1 in this session.
    if wheelchair_seen(inp):
        meta["wheelchair_seen"] = True
    held = state.held
    if held is not None and _mode_shut(held, inp, state):
        # Another screen mode was turned on while a mode ask (or the help ring) was held, e.g. by hand while a sheet hid
        # the ask: it goes now, in its scope like the other withdrawals, so it never shows over the other mode. In a
        # window that is not measurable too: the settings are the order screen's own, not a camera cue.
        meta.pop("user_changed_used", None)
        return Decision("withdraw", meta, held.support, None, held.action, held.rank, held.scope, held.withdraw_on,
                        decision_id=held.decision_id, reason="withdraw condition other_mode_on")
    if not inp.measurable:
        # The phone path (phone_use true) is a camera observation of the main user, often with the face lost: it counts
        # for the 3-2 row and its hold only, never for the other rows (the vision rule table's decide 0'').
        phone_rows = []
        if phone_path(inp):
            if held is not None and held.support == WAIT:
                return _keep(held, meta, "window not measurable; the phone path keeps the 3-2 wait", measurable=True)
            phone_rows = [r for r in candidate_rows(inp, state, params, name if name in TAGS else None, tag_scope,
                                                    screen_scope) if r.support == WAIT]
        if not phone_rows:
            if held is not None and held.status == "shown":
                return _keep(held, meta, "window not measurable", measurable=False)
            return Decision("none", meta, reason="window not measurable")
        rows = phone_rows
    else:
        if held is not None and _withdraw_met(held, inp):
            # A press that only withdraws the held decision (3-2 touch_resumed, 3-1/4-2 cart_progress) opens no row, so it
            # does not use a pending new-customer event either: the event waits for the next press, where 2-2 can open.
            meta.pop("user_changed_used", None)
            return Decision("withdraw", meta, held.support, None, held.action, held.rank, held.scope, held.withdraw_on,
                            decision_id=held.decision_id, reason=f"withdraw condition {held.withdraw_on}")
        rows = candidate_rows(inp, state, params, name if name in TAGS else None, tag_scope, screen_scope)
        if not rows:
            return _keep_unless_target_changed(held, inp, meta, "no candidate row") if held is not None else Decision(
                "none", meta, reason="no candidate row")
    row = min(rows, key=lambda r: r.rank)
    transition = _transition(held, row, inp.t)
    if transition == "keep":
        return _keep_unless_target_changed(held, inp, meta, f"held {held.support} stays; row {row.support} waits")
    scope = row.scope if row.scope is not None else (tag_scope if row.from_tag else screen_scope)
    asked = row.ask_jev and known                           # fit / choice need a known situation
    return Decision(transition, meta, row.support, row.scene, row.action, row.rank, scope, row.withdraw_on,
                    _policy(row, asked, params), jev_request(row, row.jev_kind, inp, state) if asked else None,
                    row.cues, reason=f"row {row.scene} rank {row.rank}",
                    session_signal={"name": HOLD_TIMER} if row.support == WAIT else None,
                    execution=execution(row.support, inp))


def allowed_supports(inp: WindowInput, state: SessionState, params: DecisionParams) -> list[str]:
    """What the rule table could open in this window, ranked, options included: the choice set for a Jev stage.

    The same scopes, filter and transition as decide(): nothing when the window is not measurable or the held
    decision is being withdrawn. Each candidate row is checked with the same transition rule decide() applies
    (_transition(held, row, inp.t)); a row the table would answer with keep is left out, so a row that cannot displace
    the held decision (e.g. 4-2 against an open ask) is never offered. Nothing when no row is left. The 3-1 row's
    options (the notice, the encouragement line under JEV_CHOICE_APPLY, the defer) are listed as separate choices.
    """
    if not inp.measurable:
        return []
    known, name, tag_scope, screen_scope, _ = _window_scopes(inp, state)
    held = state.held
    if held is not None and (_withdraw_met(held, inp) or _mode_shut(held, inp, state)):
        return []
    rows = candidate_rows(inp, state, params, name if name in TAGS else None, tag_scope, screen_scope)
    rows = [row for row in rows if _transition(held, row, inp.t) != "keep"]
    if not rows:
        return []
    supports: list[str] = []
    for row in sorted(rows, key=lambda r: r.rank):
        for support in (row.options or (row.support,)):
            if support not in supports:
                supports.append(support)
    return supports


def _keep(held: Held, meta: dict, reason: str, measurable: bool) -> Decision:
    """The held decision again: same id, support, policy, cues and execution fields, no new Jev question."""
    signal = {"name": HOLD_TIMER} if (held.action == "wait" and measurable) else None
    return replace(held.decision, transition="keep", meta=meta, reason=reason, jev_request=None, session_signal=signal)


def _target_changed(held: Held, inp: WindowInput) -> bool:
    """The held decision is a 4-2 highlight whose target in this window (execution()) is not the target it opened with
    (the held decision keeps its opening execution fields): e.g. [담기] pressed after a pause in the options dialog
    (cart-add, then review-open), or the dialog closed with an empty cart (then no target: None is a change too)."""
    return held.support == HIGHLIGHT and \
        execution(HIGHLIGHT, inp)["target_id"] != held.decision.execution.get("target_id")


def _keep_unless_target_changed(held: Held, inp: WindowInput, meta: dict, reason: str) -> Decision:
    """The held decision in a measurable window where no row displaces it: kept (_keep), unless it is a 4-2 highlight
    whose target changed (_target_changed). Kept, that highlight would point at another button under the same id,
    which the order screen does not draw again; it is withdrawn instead, without shutting its screen scope (meta
    target_changed, apply), so the row can open again with a new id under the new target's own condition; when a back
    had opened it, apply remembers the screen visit and the back does not open it again there (the pause still can).
    The window uses a pending new-customer event as a keep would (its rows were read)."""
    if inp.measurable and _target_changed(held, inp):
        meta["target_changed"] = True
        return Decision("withdraw", meta, held.support, None, held.action, held.rank, held.scope, held.withdraw_on,
                        decision_id=held.decision_id, reason="withdraw condition target_changed")
    return _keep(held, meta, reason, measurable=True)


def _end(state: SessionState, decision_id: str) -> None:
    """The end of a decision: withdrawn items it displaced become candidates again."""
    state.withdrawn = [w for w in state.withdrawn if w.get("replaced_by") != decision_id]


def apply(state: SessionState, decision: Decision) -> tuple[SessionState, Decision]:
    """(new state, decision with its id): store the transition (JP 0-1 transition table), the session's first press
    (meta pressed; in a session with no press before it, the first voice input gives first_press_t: meta voice_used), a
    wheelchair read in a placed window, measurable or not (meta wheelchair_seen) and the use of a pending new-customer
    event (meta user_changed_used); a withdrawal records its scope unless it is a 4-2 withdrawn
    for a changed target (meta target_changed)."""
    s = copy.deepcopy(state)
    m = decision.meta
    s.tag_last, s.tag_since, s.screen_last, s.screen_since = m["tag"], m["tag_since"], m["screen"], m["screen_since"]
    if (m.get("pressed") or m.get("voice_used")) and not s.first_press and s.first_press_t is None:
        s.first_press_t = m["t"]                                    # the end of the window with the first press or voice
    if m.get("pressed"):
        s.first_press = True
    if m.get("wheelchair_seen"):
        s.wheelchair_seen = True
    if m.get("user_changed_used"):                                  # those ids are used; ids received since stay
        s.user_changed_pending = [e for e in s.user_changed_pending if e not in m["user_changed_used"]]
    if decision.transition in ("open", "replace"):
        new_id = f"d{s.next_id:04d}"
        s.next_id += 1
        if decision.transition == "replace" and s.held is not None:
            s.withdrawn.append({"support": s.held.support, "scope": s.held.scope, "reason": "replace",
                                "replaced_by": new_id})
            for w in s.withdrawn:                                   # items bound to the replaced decision move on
                if w.get("replaced_by") == s.held.decision_id:
                    w["replaced_by"] = new_id
        decision = replace(decision, decision_id=new_id)
        s.held = Held(new_id, decision.support, decision.action, decision.rank, decision.scope, decision.withdraw_on,
                      "shown", m["t"], decision)
    elif decision.transition == "withdraw" and s.held is not None:
        # 3-1's two variants, the notice and the encouragement line (one sentence on the order screen), go together, so
        # the Jev choice cannot reopen the other one in the same tag scope. A 4-2 withdrawn for a changed target
        # (meta target_changed) leaves its scope open; when a back had opened it, its screen visit is kept, where the
        # back path stays shut (candidate_rows).
        for support in ((NOTICE, DELAY) if s.held.support in (NOTICE, DELAY) else (s.held.support,)):
            if not m.get("target_changed"):
                s.withdrawn.append({"support": support, "scope": s.held.scope, "reason": "withdraw",
                                    "replaced_by": None})
        if m.get("target_changed") and "back" in s.held.decision.cues.get("held_by", ()):
            s.back_highlight_scope = s.held.scope
        _end(s, s.held.decision_id)
        s.held = None
    return s, decision


def tick(state: SessionState, t: float, params: DecisionParams) -> tuple[SessionState, str | None]:
    """No response: a shown ask unanswered for no_response_s seconds is withdrawn. (new state, withdrawn id)."""
    h = state.held
    if h is None or h.action != "propose" or h.status != "shown" or t - h.shown_t < params.no_response_s:
        return state, None
    s = copy.deepcopy(state)
    s.withdrawn.append({"support": h.support, "scope": h.scope, "reason": "no_response", "replaced_by": None})
    _end(s, h.decision_id)
    s.held = None
    return s, h.decision_id


def react(state: SessionState, reaction: str, decision_id: str | None = None, support: str | None = None
          ) -> SessionState:
    """A reaction from the front end (the order screen's answer to an ask: POST /sessions/{id}/support-reactions under
    DECISION_SEND_SUPPORT, DecisionService.react). On the held decision (decision_id), its hold ends at once: accept ->
    active, refuse / revert -> refused; answered (the 2-2 dialog, whose two buttons are neither) -> withdrawn in its
    scope as an unanswered ask that lapsed (tick), so it is not asked again there, nothing active or refused. A
    decision no longer held (a late or repeated call) records `support` all the same: accept -> active, refuse /
    revert -> out of active into refused; answered changes nothing. A refuse or a revert is final for that support in
    the session: an accept that arrives after it (reordered or repeated delivery) does not make it active again. A
    support already recorded is not recorded twice."""
    if reaction not in ("accept", "refuse", "revert", "answered"):
        raise ValueError(f"unknown reaction {reaction!r}")
    s = copy.deepcopy(state)

    def record(name: str) -> None:
        if reaction == "accept":
            if name not in s.refused and name not in s.active:
                s.active.append(name)
            return
        if name in s.active:
            s.active.remove(name)
        if name not in s.refused:
            s.refused.append(name)

    held = s.held
    if decision_id is not None and held is not None and held.decision_id == decision_id:
        _end(s, decision_id)
        s.held = None
        if reaction == "answered":
            s.withdrawn.append({"support": held.support, "scope": held.scope, "reason": "answered", "replaced_by": None})
        else:
            record(held.support)
    elif reaction != "answered" and support is not None:
        record(support)
    return s


def choose(state: SessionState, decision_id: str, support: str, inp: WindowInput, decided_by: str) -> SessionState:
    """The 3-1 choice held one window for Jev (JEV_CHOICE_APPLY; DecisionService) opens as `support`, in the window
    `inp` (a measurable one). The notice or the encouragement line: the held decision becomes that support, shown from
    this window on (status shown; decided_by: jev when Jev chose it). The defer shows nothing: the decision ends and
    the defer is recorded as withdrawn in its tag scope (reason defer), which keeps 4-1 and 3-1 shut there
    (candidate_rows). A decision no longer held changes nothing."""
    held = state.held
    if held is None or held.decision_id != decision_id:
        return state
    s = copy.deepcopy(state)
    if support == DEFER:
        s.withdrawn.append({"support": DEFER, "scope": held.scope, "reason": "defer", "replaced_by": None})
        _end(s, decision_id)
        s.held = None
        return s
    decision = replace(held.decision, support=support, execution=execution(support, inp), decided_by=decided_by)
    s.held = replace(held, support=support, status="shown", shown_t=inp.t, decision=decision)
    return s
