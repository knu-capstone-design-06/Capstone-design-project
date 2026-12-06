import assert from 'node:assert/strict';
import test from 'node:test';
// npm test는 이 파일을 통해 음성 설정 검사를 실행합니다. 별도로 등록하면 이 import를 제거합니다.
import './voiceSettings.test.mjs';
import { categoryLabels, currentSettings, initialSettings, kioskTurnedOn, money, orderNumberText, readSettings, temperatureLabel, temperatureText, withAutomatic, withoutAutomatic } from './model.ts';
import { ApiError } from '../../shared/api/client.ts';
import { OrderController } from './orderController.ts';
import { OrderResponseError, readOrderResponse } from './orderResponse.ts';
import { clampPage, menuColumns, menuPageSize, pageCount, pageItems, reviewPageSize } from './utils/paging.ts';
import { askAppliedNotice, askDismissalDeclines, askedSupports, askMemory, askSettings, askSettled, cardAfterAnswer, cardHoldsRestart, createDecisionGate, createDecisionReader, highlightHint, keepAsk, matchesLogTarget, offeredCard, readBackendSupport, readOfferedSupport, readSupportDecision, restartForDecision, restartPlan, supportSettings, voiceOrderAskable, asksForMoreMenu, asksForOrderReview, ordersExplicitly, isBareYes, voiceOrderCommand, askReaction, revertsFor, withAccepted, highlightLine, highlightTargets, otherModeOn, declinesVoiceOrder, highlightWaitsForVoice, ringTargetReady } from './backendSupport.ts';
import { encourageCopy, hintCopy, noticeUnitsFor, queueNoticeCopy, queueNoticeParts, restartWords, stepsLeftCopy, supportCopy, voiceOrderCopy } from './copy.ts';

test('서버의 네 가지 제안은 각각의 설정에 연결하고 켜진 설정·잘못된 응답은 무시한다', () => {
  const response = preset => ({ session_id: 'session', ai_available: true, support: { preset, requires_confirmation: true, decided_by: 'jev' } });
  for (const [preset, { key }] of Object.entries(supportSettings)) {
    assert.equal(readBackendSupport(response(preset), 'session', initialSettings), preset);
    assert.equal(readBackendSupport(response(preset), 'session', { ...initialSettings, [key]: true }), null);
    assert.equal(readBackendSupport({ ...response(preset), support: { ...response(preset).support, requires_confirmation: false } }, 'session', initialSettings), preset);
  }
  for (const value of [null, {}, response('none'), response('voice_guide'), response('__proto__'),
    { ...response('large_text'), ai_available: false }, { ...response('large_text'), session_id: 'old' },
    { ...response('large_text'), support: { preset: 'large_text', requires_confirmation: 'true', decided_by: 'jev' } },
    { ...response('large_text'), support: { preset: 'large_text', requires_confirmation: true, decided_by: 'unknown' } }]) {
    assert.equal(readBackendSupport(value, 'session', initialSettings), null);
  }
});

// backend 시연 스위치(DECISION_SEND_SUPPORT)를 켠 /features 응답의 support 예: 4-2 강조, 3-1 남은 단계 안내, 3-2 기다림
const switched = (support, extra = {}) => ({ session_id: 'session', ai_available: true, states: null, model_version: 'dummy-0.1',
  support: { preset: 'none', requires_confirmation: false, decided_by: 'rule_placeholder', ...support }, ...extra });
const highlight = switched({ name: 'highlight_next_action', decision_id: 'd0001', steps_left: 2, target_id: 'cart-add' });
const stepsNotice = switched({ preset: 'step_guide', name: 'remaining_steps_notice', decision_id: 'd0001', steps_left: 2, target_id: 'cart_progress', message_id: 'steps_left_notice' });
const wait = switched({ name: 'wait_hold_timer', decision_id: 'd0003' });

test('시연 스위치 응답의 이름·결정 ID와 강조·남은 단계 안내·기다림을 읽는다', () => {
  assert.deepEqual(readSupportDecision(highlight, 'session'), { name: 'highlight_next_action', decisionId: 'd0001', action: { kind: 'highlight', targetId: 'cart-add' } });
  assert.deepEqual(readSupportDecision(switched({ ...highlight.support, target_id: 'cart:*:decrease' }), 'session').action, { kind: 'highlight', targetId: 'cart:*:decrease' });
  assert.deepEqual(readSupportDecision(stepsNotice, 'session'), { name: 'remaining_steps_notice', decisionId: 'd0001', action: { kind: 'steps_left', stepsLeft: 2 } });
  assert.deepEqual(readSupportDecision(wait, 'session'), { name: 'wait_hold_timer', decisionId: 'd0003', action: { kind: 'wait' } });
  // 네 프리셋은 기존처럼 먼저 묻는 경로로 갑니다. 강조·기다림의 none은 제안하지 않습니다.
  assert.equal(readBackendSupport(stepsNotice, 'session', initialSettings), 'step_guide');
  assert.equal(readBackendSupport(highlight, 'session', initialSettings), null);
  assert.equal(readBackendSupport(wait, 'session', initialSettings), null);
});

test('고객 확인이 필요한 응답(requires_confirmation true)은 실행 경로를 타지 않고, 남은 단계 안내는 안내 바의 step_guide 묻기로 간다', () => {
  // PR #107 리뷰(3971d64): preset step_guide · message_id steps_left_notice · steps_left 2 · requires_confirmation true
  const confirm = support => switched({ ...support, requires_confirmation: true });
  const notice = confirm(stepsNotice.support);
  assert.deepEqual(readSupportDecision(notice, 'session'), { name: 'remaining_steps_notice', decisionId: 'd0001', action: null });
  assert.equal(readOfferedSupport(notice, 'session', initialSettings), 'step_guide');
  assert.equal(readOfferedSupport(notice, 'session', { ...initialSettings, stepGuide: true }), null, '이미 켠 설정');
  const read = createDecisionReader();
  assert.deepEqual([read(notice, 'session').action, read(notice, 'session').notice], [null, null], '남은 단계 안내를 띄우지 않음');
  assert.deepEqual(offeredCard(notice, { sessionId: 'session', settings: initialSettings, voiceOrder: false, context: 'c', gate: true }, () => false),
    { ask: 'step_guide', context: 'c', decisionId: 'd0001' });
  // 맞는 프리셋이 없는 강조·기다림은 실행하지도 묻지도 않습니다.
  for (const value of [confirm(highlight.support), confirm(wait.support),
    confirm({ name: 'highlight_large_view_help', decision_id: 'd0004', target_id: 'support-toggle' })]) {
    assert.equal(readSupportDecision(value, 'session').action, null, value.support.name);
    assert.equal(readOfferedSupport(value, 'session', initialSettings), null, value.support.name);
    assert.equal(read(value, 'session').highlight, null, value.support.name);
  }
  // 2-2 처음부터 주문 창은 그 자체가 묻는 창이라 requires_confirmation true로 엽니다(바뀌지 않음).
  const swap = switched({ preset: 'none', requires_confirmation: true, name: 'continue_or_new_order', decision_id: 'd0005' });
  assert.deepEqual(readSupportDecision(swap, 'session').action, { kind: 'restart' });
  // 확인이 필요 없는 응답은 지금처럼 바로 실행합니다.
  assert.deepEqual(readSupportDecision(stepsNotice, 'session').action, { kind: 'steps_left', stepsLeft: 2 });
});

test('시연 스위치를 끈 응답·잘못된 응답에서는 결정을 읽지 않고, 모르는 이름은 실행하지 않는다', () => {
  // 스위치를 끈 backend의 응답(선택 필드 없음)은 지금과 같이 프리셋만 읽습니다.
  for (const preset of ['none', 'large_text']) assert.equal(readSupportDecision(switched({ preset }), 'session'), null);
  for (const value of [null, {}, { ...highlight, session_id: 'old' }, { ...highlight, ai_available: false, session_id: 'old' },
    switched({ ...highlight.support, decision_id: undefined }), switched({ ...highlight.support, decision_id: '' }),
    switched({ ...highlight.support, decision_id: 1 }), switched({ ...highlight.support, name: undefined }),
    switched({ ...highlight.support, decided_by: 'unknown' }), switched({ ...highlight.support, requires_confirmation: 'false' })]) {
    assert.equal(readSupportDecision(value, 'session'), null);
  }
  // 모르는 이름·문구 ID와 실행할 값이 없는 결정은 이름만 읽고 아무것도 실행하지 않습니다.
  for (const support of [{ name: 'large_button', preset: 'large_button', requires_confirmation: true }, { name: 'some_new_support' },
    { name: 'highlight_next_action' }, { name: 'highlight_next_action', target_id: '' }]) {
    const read = readSupportDecision(switched({ ...support, decision_id: 'd0009' }), 'session');
    assert.equal(read.name, support.name);
    assert.equal(read.action, null, JSON.stringify(support));
  }
  // 3-1 안내는 남은 단계 수가 없거나 1 이상의 정수가 아니어도 띄우고, 그때는 단계 수 없이(null) 격려 문장만 씁니다.
  for (const steps of [{}, { steps_left: null }, { steps_left: 0 }, { steps_left: 1.5 }, { steps_left: '2' }]) {
    const support = { name: 'remaining_steps_notice', message_id: 'steps_left_notice', ...steps };
    const read = readSupportDecision(switched({ ...support, decision_id: 'd0009' }), 'session');
    assert.deepEqual(read.action, { kind: 'steps_left', stepsLeft: null }, JSON.stringify(support));
  }
});

test('ai-engine 분석이 답하지 않은 창(ai_available false)의 결정도 실행하고, 팀의 프리셋 읽기는 지금처럼 버린다', () => {
  // 스위치를 켠 backend는 ai_available false에도 결정과 실행 필드를 싣습니다(states·model_version은 null).
  const unanalysed = value => ({ ...value, ai_available: false, states: null, model_version: null });
  assert.deepEqual(readSupportDecision(unanalysed(highlight), 'session'), readSupportDecision(highlight, 'session'));
  assert.deepEqual(readSupportDecision(unanalysed(stepsNotice), 'session').action, { kind: 'steps_left', stepsLeft: 2 });
  assert.deepEqual(readSupportDecision(unanalysed(wait), 'session').action, { kind: 'wait' });
  // 세션이 다르거나 이름·결정 ID가 없으면 ai_available과 관계없이 읽지 않습니다.
  for (const value of [{ ...unanalysed(highlight), session_id: 'old' }, unanalysed(switched({ preset: 'none' })),
    unanalysed(switched({ ...highlight.support, decision_id: undefined }))]) {
    assert.equal(readSupportDecision(value, 'session'), null);
  }
  // 팀의 프리셋 읽기(readBackendSupport)는 ai_available true만 읽습니다(바뀌지 않음).
  const bigButton = switched({ preset: 'large_button', requires_confirmation: true, name: 'large_button', decision_id: 'd0002' });
  for (const value of [unanalysed(stepsNotice), unanalysed(bigButton)]) {
    assert.equal(readBackendSupport(value, 'session', initialSettings), null);
  }
  assert.equal(readOfferedSupport(unanalysed(stepsNotice), 'session', initialSettings), null, '실행하는 결정은 묻지 않음');
});

test('결정 ID가 있는 응답은 묻는 지원도 ai_available과 관계없이 읽고, 결정 ID가 없는 응답(스위치 꺼짐)은 지금처럼 ai_available true만 읽는다', () => {
  const unanalysed = value => ({ ...value, ai_available: false, states: null, model_version: null });
  const simple = switched({ preset: 'simple_screen', requires_confirmation: true, name: 'simple_screen', decision_id: 'd0007' });
  assert.equal(readOfferedSupport(unanalysed(simple), 'session', initialSettings), 'simple_screen');
  assert.equal(readOfferedSupport(simple, 'session', initialSettings), 'simple_screen');
  assert.equal(readOfferedSupport(unanalysed(simple), 'session', { ...initialSettings, simpleScreen: true }), null, '이미 켠 설정');
  // 결정 ID가 없으면(스위치 꺼짐) ai_available false는 지금처럼 버립니다.
  const off = { session_id: 'session', ai_available: false, support: { preset: 'simple_screen', requires_confirmation: true, decided_by: 'rule_placeholder' } };
  assert.equal(readOfferedSupport(off, 'session', initialSettings), null);
  assert.equal(readOfferedSupport({ ...off, ai_available: true }, 'session', initialSettings), 'simple_screen');
  // 세션이 다르거나 형식이 틀리면 결정 ID가 있어도 읽지 않습니다.
  for (const value of [{ ...unanalysed(simple), session_id: 'old' }, unanalysed(switched({ ...simple.support, decided_by: 'unknown' }))]) {
    assert.equal(readOfferedSupport(value, 'session', initialSettings), null);
  }
});

test('한 결정에는 한 동작: 화면이 실행하는 결정(안내·기다림·강조)은 안내 바에서 묻지 않고, 4-1 크게 보기는 묻는다', () => {
  // 3-1 안내의 계약 형식은 step_guide지만, 안내 바는 묻지 않습니다(남은 단계 안내만).
  assert.equal(readBackendSupport(stepsNotice, 'session', initialSettings), 'step_guide', '팀의 프리셋 읽기는 그대로');
  for (const value of [stepsNotice, wait, highlight, switched({ ...highlight.support, target_id: 'cart:*:decrease' })]) {
    assert.equal(readOfferedSupport(value, 'session', initialSettings), null, value.support.name);
  }
  // 화면이 실행하지 않는 결정(4-1, large_button)은 이름이 있어도 먼저 묻습니다: 크게 보기 하나로 묻습니다.
  const bigButton = switched({ preset: 'large_button', requires_confirmation: true, name: 'large_button', decision_id: 'd0002' });
  assert.equal(readSupportDecision(bigButton, 'session').action, null);
  assert.equal(readOfferedSupport(bigButton, 'session', initialSettings), 'enlarge');
  assert.equal(readOfferedSupport(bigButton, 'session', { ...initialSettings, largeButton: true, largeText: true }), null, '두 설정이 이미 켜짐');
});

test('크게 보기: large_text(2-1)와 large_button(4-1) 결정은 하나의 질문으로 묻고, 예는 두 설정을 켜며, 기억은 두 프리셋을 함께 덮는다', () => {
  const zoom = switched({ preset: 'large_text', requires_confirmation: true, name: 'large_text', decision_id: 'd0011' });
  const fixes = switched({ preset: 'large_button', requires_confirmation: true, name: 'large_button', decision_id: 'd0012' });
  for (const value of [zoom, fixes, { ...zoom, ai_available: false }]) {
    assert.equal(readOfferedSupport(value, 'session', initialSettings), 'enlarge');
    // 한 설정만 켜져 있으면 여전히 묻고(예를 누르면 둘 다 켬), 둘 다 켜져 있으면 묻지 않습니다.
    assert.equal(readOfferedSupport(value, 'session', { ...initialSettings, largeText: true }), 'enlarge');
    assert.equal(readOfferedSupport(value, 'session', { ...initialSettings, largeButton: true }), 'enlarge');
    assert.equal(readOfferedSupport(value, 'session', { ...initialSettings, largeText: true, largeButton: true }), null);
  }
  // 질문과 대답은 화면에 있던 크게 보기의 글(copy.ts의 supportCopy.enlarge와 두 대답)입니다.
  assert.equal(askedSupports.enlarge.question, supportCopy.enlarge.question);
  assert.equal(askedSupports.enlarge.question, '글자와 버튼을 크게 해 드릴까요?');
  assert.equal(askedSupports.enlarge.accept, '크게 하기');
  assert.equal(supportCopy.decline, '이대로 두기');
  // 예를 누르면 켜는 설정과 대답·닫음의 기억(useBackendSupport의 answer·dismiss가 쓰는 값)
  assert.deepEqual(askSettings('enlarge'), ['largeText', 'largeButton']);
  assert.deepEqual(askMemory('enlarge'), ['large_text', 'large_button']);
  assert.equal(askSettled('enlarge', { ...initialSettings, largeText: true }), false);
  assert.equal(askSettled('enlarge', { ...initialSettings, largeText: true, largeButton: true }), true);
  // useBackendSupport처럼: 2-1의 질문에 대답하면 같은 세션의 4-1 질문도 다시 띄우지 않습니다(반대도 같음).
  for (const [first, later] of [[zoom, fixes], [fixes, zoom]]) {
    const answered = new Set(askMemory(readOfferedSupport(first, 'session', initialSettings)));
    const next = readOfferedSupport(later, 'session', initialSettings);
    assert.equal(askMemory(next).some(name => answered.has(name)), true);
  }
  // 결정 ID가 없는 응답(스위치 꺼짐)은 지금처럼 두 프리셋을 각각의 질문으로 묻고 그 설정 하나만 켭니다.
  for (const [preset, key] of [['large_text', 'largeText'], ['large_button', 'largeButton']]) {
    const off = { session_id: 'session', ai_available: true, support: { preset, requires_confirmation: true, decided_by: 'rule_placeholder' } };
    assert.equal(readOfferedSupport(off, 'session', initialSettings), preset);
    assert.deepEqual(askSettings(preset), [key]);
    assert.deepEqual(askMemory(preset), [preset]);
  }
});

test('시연 스위치를 끈 응답(이름 없음)은 안내 바에서 지금과 같이 읽는다', () => {
  const response = (preset, requires_confirmation) => ({ session_id: 'session', ai_available: true, support: { preset, requires_confirmation, decided_by: 'rule_placeholder' } });
  for (const preset of ['none', ...Object.keys(supportSettings), 'voice_guide']) {
    for (const confirm of [true, false]) {
      for (const settings of [initialSettings, { ...initialSettings, largeText: true, largeButton: true, simpleScreen: true, stepGuide: true }]) {
        const value = response(preset, confirm);
        assert.equal(readOfferedSupport(value, 'session', settings), readBackendSupport(value, 'session', settings), `${preset} ${confirm}`);
      }
    }
  }
  for (const value of [null, {}, { ...response('large_text', true), ai_available: false }, { ...response('large_text', true), session_id: 'old' }]) {
    assert.equal(readOfferedSupport(value, 'session', initialSettings), null);
  }
});

test('1-2 화면 내리기와 1-1 말로 주문은 이름으로 묻고, 이미 켜져 있으면(말로 주문은 메뉴 화면 밖·음성 인식 없음도) 묻지 않는다', () => {
  const named = (name, extra = {}) => switched({ preset: 'none', requires_confirmation: true, name, decision_id: 'd0021', ...extra });
  // 화면 내리기: 질문·대답은 디자인 명세 v11 6.2, 예는 낮은 화면을 켭니다.
  assert.equal(readOfferedSupport(named('lower_screen'), 'session', initialSettings), 'lower_screen');
  assert.equal(readOfferedSupport({ ...named('lower_screen'), ai_available: false }, 'session', initialSettings), 'lower_screen', 'ai_available과 관계없음');
  assert.equal(readOfferedSupport(named('lower_screen'), 'session', { ...initialSettings, lowScreen: true }), null, '이미 낮은 화면');
  assert.deepEqual(askSettings('lower_screen'), ['lowScreen']);
  assert.deepEqual([askedSupports.lower_screen.question, askedSupports.lower_screen.accept], ['화면을 내려 드릴까요?', '내리기']);
  // 말로 주문: 물을 수 있는 때(voiceOrderAskable)에만 묻고, 예는 켜는 화면 설정 없이 말로 주문을 켭니다(useBackendSupport의 onVoiceOrder).
  const voice = named('voice_order');
  assert.equal(readOfferedSupport(voice, 'session', initialSettings, true), 'voice_order');
  assert.equal(readOfferedSupport(voice, 'session', initialSettings, false), null);
  assert.equal(readOfferedSupport(voice, 'session', initialSettings), null, '물을 수 있는지 모르면 묻지 않음');
  assert.deepEqual(askSettings('voice_order'), []);
  assert.deepEqual([askedSupports.voice_order.question, askedSupports.voice_order.accept], ['말로 주문하시겠어요?', '말로 주문하기']);
  assert.equal(voiceOrderAskable('menu', { supported: true, enabled: false }), true);
  assert.equal(voiceOrderAskable('review', { supported: true, enabled: false }), false, '메뉴 화면 밖');
  assert.equal(voiceOrderAskable('menu', { supported: true, enabled: true }), false, '이미 켜짐');
  assert.equal(voiceOrderAskable('menu', { supported: false, enabled: false }), false, '음성 인식 없음');
  assert.equal(askSettled('voice_order', initialSettings, false), true);
  assert.equal(askSettled('voice_order', initialSettings, true), false);
  // 대답·닫음의 기억은 지원마다 따로입니다.
  assert.deepEqual([askMemory('lower_screen'), askMemory('voice_order')], [['lower_screen'], ['voice_order']]);
  // 형식이 다르면 묻지 않습니다: 확인이 필요 없다는 결정, preset이 none이 아닌 결정, 모르는 이름
  for (const value of [named('lower_screen', { requires_confirmation: false }), named('voice_order', { requires_confirmation: false }),
    named('continue_or_new_order'), named('some_new_support')]) {
    assert.equal(readOfferedSupport(value, 'session', initialSettings, true), null, JSON.stringify(value.support));
  }
  assert.equal(readOfferedSupport(named('lower_screen', { preset: 'simple_screen' }), 'session', initialSettings), 'simple_screen', '프리셋이 있으면 그 프리셋');
});

test('1-1 말로 주문 카드의 아니요 쪽 버튼은 [아니요], 다른 카드는 [이대로 두기]이다', () => {
  assert.equal(askedSupports.voice_order.decline, '아니요');
  assert.deepEqual([askedSupports.lower_screen.decline, askedSupports.enlarge.decline], ['이대로 두기', '이대로 두기']);
});

test('대답하지 않은 1-1 말로 주문 카드만 카드 밖 누름·옵션 창 열기를 [아니요]로 보고, 다른 카드는 지금처럼 닫기만 한다', () => {
  assert.equal(askDismissalDeclines('voice_order'), true);
  for (const ask of ['lower_screen', 'enlarge', 'large_text', 'large_button', 'simple_screen', 'step_guide']) {
    assert.equal(askDismissalDeclines(ask), false, ask);
  }
});

test('1-1 질문의 첫 대답: 혼자 쓰는 거절 "아니오"·"아닙니다"도 거절이고, 다른 내용이 섞인 말은 주문으로 보낸다', () => {
  for (const said of ['아니요', '아니오', '아닙니다', '아니오.', '아니오 괜찮아요', '아닙니다, 됐어요', '아니오 아니오', '싫어요', '괜찮습니다']) {
    assert.equal(declinesVoiceOrder(said), true, said);
  }
  for (const said of ['아니오, 아메리카노 주세요', '아닙니다 라떼 한 잔', '아니오 아이스로', '아메리카노 주세요', '네', '']) {
    assert.equal(declinesVoiceOrder(said), false, said);
  }
  // 말로 주문의 화면 처리: 주문 확인의 "아니오"·"아닙니다"는 [메뉴 더 고르기], 메뉴에서는 지금처럼 서버로 보냅니다.
  for (const said of ['아니오', '아닙니다']) {
    assert.equal(voiceOrderCommand(said, { screen: 'review', cartCount: 1 }), 'review-back', said);
    assert.equal(voiceOrderCommand(said, { screen: 'menu', cartCount: 1 }), null, said);
    assert.equal(ordersExplicitly(said), false, said);
    assert.equal(isBareYes(said), false, said);
    assert.equal(asksForOrderReview(said), false, said);
    assert.equal(asksForMoreMenu(said), false, said);
  }
});

test('세 화면 모드는 하나가 켜져 있으면(손님이 켰든 키오스크가 켰든) 다른 두 모드의 묻기를 띄우지도 받아들이지도 않는다', () => {
  const on = values => ({ ...initialSettings, ...values });
  assert.equal(otherModeOn('voice_order', initialSettings, true), false, '말로 주문 카드는 자신이 켠 말로 주문을 다른 모드로 보지 않음');
  for (const values of [{ lowScreen: true }, { largeText: true }, { largeButton: true }]) assert.equal(otherModeOn('voice_order', on(values), false), true, JSON.stringify(values));
  assert.equal(otherModeOn('lower_screen', initialSettings, false), false);
  assert.equal(otherModeOn('lower_screen', initialSettings, true), true, '말로 주문');
  for (const values of [{ largeText: true }, { largeButton: true }]) assert.equal(otherModeOn('lower_screen', on(values), false), true, JSON.stringify(values));
  for (const ask of ['enlarge', 'large_text', 'large_button']) {
    assert.equal(otherModeOn(ask, on({ largeText: true }), false), false, `${ask}: 같은 모드(크게 보기)의 한쪽`);
    assert.equal(otherModeOn(ask, on({ lowScreen: true }), false), true, `${ask}: 낮은 화면`);
    assert.equal(otherModeOn(ask, initialSettings, true), true, `${ask}: 말로 주문`);
  }
  for (const ask of ['simple_screen', 'step_guide']) assert.equal(otherModeOn(ask, on({ lowScreen: true, largeText: true }), true), false, ask);
});

test('말로 주문: 메뉴에서 담은 메뉴가 있을 때 주문으로 나아가자는 말뿐이면 [주문 확인]이고, 다른 내용이 든 말이나 빈 장바구니는 지금처럼 서버로 보낸다', () => {
  const menu = { screen: 'menu', cartCount: 2 };
  for (const said of ['주문 확인', '주문 확인해 줘', '주문 확인해 주세요', '네, 주문 확인해 주세요', '주문할게요', '주문해 주세요', '결제할게요', '결제해 주세요', '주문확인!', '주문 하기']) {
    assert.equal(asksForOrderReview(said), true, said);
    assert.equal(voiceOrderCommand(said, menu), 'review-open', said);
  }
  for (const said of ['아메리카노 주문할게요', '라떼 하나 더 주문', '주문 취소', '주문', '결제', '아이스 아메리카노 한 잔 주세요', '네', '아니요', '']) {
    assert.equal(asksForOrderReview(said), false, said);
    assert.equal(voiceOrderCommand(said, menu), null, said);
  }
  assert.equal(voiceOrderCommand('주문 확인', { screen: 'menu', cartCount: 0 }), null, '빈 장바구니는 지금처럼 서버로');
  assert.equal(voiceOrderCommand('주문 확인', { screen: 'complete', cartCount: 2 }), null);
});

test('말로 주문: 주문 확인에서 주문하자는 말을 분명히 하면 언제든 [주문하기], 대답 하나("네")는 키오스크의 주문 확인 질문에 바로 한 대답일 때만 [주문하기]이다', () => {
  const review = { screen: 'review', cartCount: 1 };
  const answered = { ...review, yesConfirms: true };
  for (const said of ['네 주문해 주세요', '주문해 주세요', '주문할게요', '주문하기', '결제해 주세요', '네, 결제할게요', '이대로 주문해 주세요', '네 이대로 주문할게요']) {
    assert.equal(ordersExplicitly(said), true, said);
    assert.equal(voiceOrderCommand(said, review), 'order-submit', `${said}: 질문과 관계없이`);
  }
  for (const said of ['네', '예', '응', '넵!', '좋아요', '맞아요', '그래요']) {
    assert.equal(isBareYes(said), true, said);
    assert.equal(voiceOrderCommand(said, answered), 'order-submit', `${said}: 주문 확인 질문에 바로 한 대답`);
    assert.equal(voiceOrderCommand(said, review), null, `${said}: 다른 질문(담을지 묻기)이나 바뀐 장바구니에는 서버로`);
  }
  // 담을지 묻는 질문에 하는 대답(backend의 ACCEPT_UTTERANCES)은 주문이 아닙니다: 지금처럼 서버로 보냅니다.
  for (const said of ['담아 주세요', '네, 담아 주세요', '주세요', '해 주세요', '할게요', '부탁해요', '부탁합니다', '그걸로 주세요', '그렇게 해 주세요', '그대로 해 주세요', '그대로요']) {
    assert.equal(voiceOrderCommand(said, answered), null, said);
  }
  for (const said of ['아니요', '아니요 괜찮아요', '싫어요', '메뉴 더 고를게요', '네, 메뉴 더 고를게요', '더 고를게요', '메뉴 더 고르기', '더 고르기']) {
    assert.equal(ordersExplicitly(said), false, said);
    assert.equal(voiceOrderCommand(said, answered), 'review-back', said);
  }
  for (const said of ['아메리카노 하나 더', '주문 취소', '라떼 하나 더 주문', '네 아메리카노 하나 더 주세요', '주문 확인', '메뉴 더 고를게요 라떼', '네네네', '']) {
    assert.equal(voiceOrderCommand(said, answered), null, said);
  }
  assert.equal(voiceOrderCommand('네', { screen: 'review', cartCount: 0, yesConfirms: true }), 'order-submit', '빈 장바구니의 막음은 [주문하기]처럼 부르는 쪽이 지킴');
  assert.equal(voiceOrderCommand('네', { screen: 'menu', cartCount: 1, yesConfirms: true }), null, '메뉴의 "네"는 서버로');
  assert.equal(asksForMoreMenu('메뉴 더 고를게요'), true);
  assert.equal(asksForMoreMenu('메뉴 고를게요'), false);
});

test('말로 주문: 주문 확인에서 마지막 음성 결과가 backend의 질문이면(backendAsked) 거절뿐인 말은 서버로 보내고, "메뉴 더 고를게요"는 그때도 [메뉴 더 고르기]이다', () => {
  const review = { screen: 'review', cartCount: 1 };
  const asked = { ...review, backendAsked: true };
  for (const said of ['아니요', '아니오', '아닙니다', '아니요 괜찮아요', '싫어요', '됐어요']) {
    assert.equal(voiceOrderCommand(said, asked), null, `${said}: backend의 질문에 한 대답`);
    assert.equal(voiceOrderCommand(said, review), 'review-back', `${said}: 키오스크가 물었거나 물은 것이 없을 때`);
    assert.equal(voiceOrderCommand(said, { ...review, yesConfirms: true }), 'review-back', `${said}: 키오스크의 주문 확인 질문`);
  }
  for (const said of ['메뉴 더 고를게요', '네, 메뉴 더 고를게요', '더 고르기']) assert.equal(voiceOrderCommand(said, asked), 'review-back', said);
  assert.equal(voiceOrderCommand('네', asked), null, '"네"의 규칙은 그대로');
  assert.equal(voiceOrderCommand('주문해 주세요', asked), 'order-submit', '주문하자는 말은 그대로');
  assert.equal(voiceOrderCommand('아니요', { screen: 'menu', cartCount: 1, backendAsked: true }), null, '메뉴는 그대로');
});

test('카드에 한 대답은 결정 이름과 ID로 accept·refuse를 알리고, 이름이 없는 팀의 프리셋 제안은 알리지 않는다', () => {
  const card = (ask, name, decisionId = 'd0001') => ({ ask, context: 'menu', decisionId, name });
  assert.deepEqual(askReaction(card('voice_order', 'voice_order'), true), { decision_id: 'd0001', support: 'voice_order', reaction: 'accept' });
  assert.deepEqual(askReaction(card('voice_order', 'voice_order'), false), { decision_id: 'd0001', support: 'voice_order', reaction: 'refuse' });
  assert.deepEqual(askReaction(card('enlarge', 'large_button', 'd0007'), true), { decision_id: 'd0007', support: 'large_button', reaction: 'accept' }, '크게 보기는 결정 이름(4-1)으로');
  assert.equal(askReaction(card('large_text', null, null), true), null, '팀의 프리셋 제안');
  assert.equal(askReaction({ ask: 'large_text', context: 'menu', decisionId: null }, false), null);
});

test('키오스크가 켠 설정을 끄면 그 설정을 켠 결정마다 한 번 revert를 알리고, 손님이 켠 설정·다른 세션은 알리지 않는다', () => {
  const automatic = (values, sessionId = 's1') => ({ sessionId, values });
  const accept = (support, decision_id) => ({ decision_id, support, reaction: 'accept' });
  let accepted = withAccepted({ sessionId: '', keys: {} }, 's1', ['largeText', 'largeButton'], accept('large_text', 'd0001'));
  accepted = withAccepted(accepted, 's1', ['lowScreen'], accept('lower_screen', 'd0002'));
  const on = automatic({ largeText: true, largeButton: true, lowScreen: true });
  // 크게 보기의 한 타일을 끄면 그 결정을 한 번 되돌리고, 다른 타일을 꺼도 다시 알리지 않습니다.
  let result = revertsFor(accepted, 's1', ['largeText'], on);
  assert.deepEqual(result.reverts, [{ decision_id: 'd0001', support: 'large_text', reaction: 'revert' }]);
  assert.deepEqual(revertsFor(result.accepted, 's1', ['largeButton'], on).reverts, []);
  // [원래대로]: 켠 채인 설정 모두, 결정마다 한 번
  result = revertsFor(accepted, 's1', ['largeText', 'largeButton', 'lowScreen'], on);
  assert.deepEqual(result.reverts, [{ decision_id: 'd0001', support: 'large_text', reaction: 'revert' }, { decision_id: 'd0002', support: 'lower_screen', reaction: 'revert' }]);
  assert.deepEqual(result.accepted, { sessionId: 's1', keys: {} });
  assert.deepEqual(revertsFor(accepted, 's1', ['lowScreen'], automatic({ largeText: true })).reverts, [], '키오스크가 켠 채가 아님(이미 끔)');
  assert.deepEqual(revertsFor(accepted, 's1', ['highContrast'], on).reverts, [], '받아들인 대답이 켜지 않은 설정');
  assert.deepEqual(revertsFor(accepted, 's2', ['lowScreen'], automatic({ lowScreen: true }, 's2')).reverts, [], '다른 세션');
  assert.deepEqual(withAccepted(accepted, 's2', ['lowScreen'], accept('lower_screen', 'd0009')).keys, { lowScreen: { decision_id: 'd0009', support: 'lower_screen' } }, '새 세션은 이전 기록을 버림');
});

test('말로 주문이 켜진 채 키오스크가 읽는 문장은 주문 확인·완료 화면의 말로 쓴다', () => {
  assert.equal(voiceOrderCopy.review(3, 12000), '담은 메뉴 3개, 총 주문 금액 12,000원이에요. 이대로 주문할까요?');
  assert.equal(voiceOrderCopy.done('DEMO-042'), '주문이 끝났어요. 주문번호 DEMO-042');
});

test('결정 ID로 연 묻기 카드는 이 세션의 응답이 그 결정 ID를 싣지 않으면 내리고, 결정 ID 없이 연 카드는 그대로 둔다', () => {
  const lower = switched({ preset: 'none', requires_confirmation: true, name: 'lower_screen', decision_id: 'd0021' });
  const card = { ask: 'lower_screen', context: 'menu', decisionId: 'd0021' };
  assert.equal(keepAsk(card, lower, 'session'), card, 'backend가 붙잡은 동안 같은 결정 ID');
  assert.equal(keepAsk(card, switched({ preset: 'none', requires_confirmation: true, name: 'voice_order', decision_id: 'd0022' }), 'session'), null, '다른 결정');
  assert.equal(keepAsk(card, switched({}), 'session'), null, '결정 없음(backend가 거둠)');
  assert.equal(keepAsk(card, { ...switched({}), ai_available: false }, 'session'), null, 'ai_available false여도 결정 응답');
  assert.equal(keepAsk(card, { ...switched({}), session_id: 'old' }, 'session'), card, '다른 세션의 응답');
  for (const value of [null, {}, { session_id: 'session' }, { ...lower, support: { ...lower.support, decided_by: 'x' } }]) {
    assert.equal(keepAsk(card, value, 'session'), card, `형식이 맞지 않는 응답: ${JSON.stringify(value)}`);
  }
  const nameless = { ask: 'large_text', context: 'menu', decisionId: null };
  assert.equal(keepAsk(nameless, switched({}), 'session'), nameless, '팀의 프리셋 제안은 지금처럼');
  assert.equal(keepAsk(null, lower, 'session'), null);
});

test('카드를 내린 응답이 실은 묻기는 새 카드와 같은 확인을 거쳐 그 응답에 뜬다', () => {
  const named = (name, decision_id) => switched({ preset: 'none', requires_confirmation: true, name, decision_id });
  const place = (gate, voiceOrder = true) => ({ sessionId: 'session', settings: initialSettings, voiceOrder, context: 'menu', gate });
  const none = () => false;
  const never = () => { throw new Error('the next ask is read only when the card leaves'); };
  const voice = named('voice_order', 'd0022');
  // offeredCard: receive가 새 카드를 띄울 때의 확인(화면의 조건, 말로 주문의 조건, 대답·닫음의 기억)
  assert.deepEqual(offeredCard(voice, place(true), none), { ask: 'voice_order', context: 'menu', decisionId: 'd0022' });
  assert.equal(offeredCard(voice, place(false), none), null, '화면이 지금 띄울 수 없음');
  assert.equal(offeredCard(voice, place(true, false), none), null, '말로 주문을 물을 수 없음');
  assert.equal(offeredCard(voice, place(true), name => name === 'voice_order'), null, '이미 대답했거나 닫음');
  assert.deepEqual(offeredCard(switched({ preset: 'large_text', requires_confirmation: true, decided_by: 'jev' }), place(true), none),
    { ask: 'large_text', context: 'menu', decisionId: null }, '팀의 프리셋 제안');
  // cardAfterAnswer: 내린 카드는 같은 응답의 묻기에 바로 자리를 내줌
  const lower = { ask: 'lower_screen', context: 'menu', decisionId: 'd0021' };
  assert.deepEqual(cardAfterAnswer(lower, voice, 'session', r => offeredCard(r, place(true), none)),
    { ask: 'voice_order', context: 'menu', decisionId: 'd0022' }, '1-2 카드를 내린 응답에 1-1 카드');
  assert.equal(cardAfterAnswer(lower, voice, 'session', r => offeredCard(r, place(false), none)), null, '화면이 막으면 내리기만');
  assert.equal(cardAfterAnswer(lower, switched({}), 'session', r => offeredCard(r, place(true), none)), null, '결정 없는 응답');
  assert.equal(cardAfterAnswer(lower, named('lower_screen', 'd0021'), 'session', never), lower, '붙잡힌 묻기는 그대로');
  const nameless = { ask: 'large_text', context: 'menu', decisionId: null };
  assert.equal(cardAfterAnswer(nameless, voice, 'session', never), nameless, '결정 ID 없는 카드는 그대로');
  assert.equal(cardAfterAnswer(null, voice, 'session', never), null, '카드가 없으면 receive가 맡음');
});

test('2-2 창은 결정 ID 없이 연 카드나 미리보기 제안만 기다리게 하고, 결정 ID로 연 카드는 기다리게 하지 않는다', () => {
  assert.equal(cardHoldsRestart({ ask: 'lower_screen', context: 'menu', decisionId: 'd0021' }, false), false, '결정 ID로 연 카드는 같은 응답이 내림');
  assert.equal(cardHoldsRestart({ ask: 'large_text', context: 'menu', decisionId: null }, false), true, '팀의 프리셋 제안');
  assert.equal(cardHoldsRestart(null, true), true, '미리보기 제안');
  assert.equal(cardHoldsRestart(null, false), false);
});

test('2-1 화면 도움 강조(highlight_large_view_help)는 4-2 강조와 같은 고리로 응답의 target_id를 가리키고, 결정 ID마다 한 번만 띄운다', () => {
  const help = (decision_id, extra = {}) => switched({ name: 'highlight_large_view_help', decision_id, target_id: 'support-toggle', ...extra });
  assert.deepEqual(readSupportDecision(help('d0031'), 'session'), { name: 'highlight_large_view_help', decisionId: 'd0031', action: { kind: 'highlight', targetId: 'support-toggle' } });
  assert.deepEqual(readSupportDecision({ ...help('d0031'), ai_available: false }, 'session').action, { kind: 'highlight', targetId: 'support-toggle' });
  assert.equal(readSupportDecision(help('d0031', { target_id: undefined }), 'session').action, null, '대상이 없으면 아무것도 하지 않음');
  assert.equal(readOfferedSupport(help('d0031'), 'session', initialSettings), null, '안내 바에서 묻지 않음');
  assert.equal(matchesLogTarget('support-toggle', 'support-toggle'), true);
  const read = createDecisionReader();
  assert.equal(read(help('d0031'), 'session').action?.kind, 'highlight');
  const kept = read(help('d0031'), 'session');
  assert.equal(kept.action, null, '유지되어 반복된 결정은 다시 실행하지 않음');
  assert.deepEqual(kept.highlight, { sessionId: 'session', decisionId: 'd0031', targetId: 'support-toggle' }, '고리는 남음');
  read.endHighlight(); // 고객의 다음 터치
  assert.equal(read(help('d0031'), 'session').highlight, null);
  // 크게 보기 질문으로 바뀌면(묻는 지원이 조용한 강조를 대신함) 고리를 내립니다.
  read(help('d0032'), 'session');
  assert.equal(read(switched({ preset: 'large_text', requires_confirmation: true, name: 'large_text', decision_id: 'd0033' }), 'session').highlight, null);
});

test('2-2 새 손님(continue_or_new_order)은 처음부터 주문 창을 열고, 결정 ID는 창을 연 때만 쓴다', () => {
  const swap = decision_id => switched({ preset: 'none', requires_confirmation: true, name: 'continue_or_new_order', decision_id, steps_left: 2 });
  assert.deepEqual(readSupportDecision(swap('d0041'), 'session').action, { kind: 'restart' });
  assert.deepEqual(readSupportDecision({ ...swap('d0041'), ai_available: false }, 'session').action, { kind: 'restart' });
  assert.equal(readOfferedSupport(swap('d0041'), 'session', initialSettings, true), null, '안내 바에서 묻지 않음');
  const read = createDecisionReader();
  // 창을 열지 못한 동안(다른 창이 열림)에는 같은 결정을 실은 응답마다 다시 돌려줍니다.
  assert.deepEqual(read(swap('d0041'), 'session').restart, { sessionId: 'session', decisionId: 'd0041' });
  assert.deepEqual(read(swap('d0041'), 'session').restart, { sessionId: 'session', decisionId: 'd0041' });
  assert.equal(read(swap('d0041'), 'session').action, null, '첫 응답에 쓰지 않음(실행은 restart로)');
  read.restartOpened('session', 'd0041'); // 화면이 창을 엶
  assert.equal(read(swap('d0041'), 'session').restart, null, '연 결정 ID로는 다시 열지 않음');
  assert.deepEqual(read(swap('d0042'), 'session').restart, { sessionId: 'session', decisionId: 'd0042' }, '새 사건의 결정');
  assert.equal(read(switched({ preset: 'none' }), 'session').restart, null, '결정 없는 응답');
  assert.deepEqual(read({ ...swap('d0041'), session_id: 'next' }, 'next').restart, { sessionId: 'next', decisionId: 'd0041' }, '새 세션은 처음부터');
  // 다른 결정의 첫 실행(강조)은 이 기억과 따로입니다.
  const ring = switched({ name: 'highlight_next_action', decision_id: 'd0043', target_id: 'cart-add' });
  assert.equal(read(ring, 'session').action?.kind, 'highlight');
});

test('2-2 창을 여는 때: 옵션 창은 담지 않고 닫은 뒤 열고, 다른 창·제안 카드나 [처음으로]를 누를 수 없는 동안은 기다리며, 이미 열린 처음으로 창은 연 것으로 친다', () => {
  const closed = { options: false, help: false, cart: false, restart: false, ask: false, restartDisabled: false };
  assert.equal(restartPlan(closed), 'open');
  assert.equal(restartPlan({ ...closed, options: true }), 'close_options');
  for (const key of ['help', 'cart', 'ask', 'restartDisabled']) {
    assert.equal(restartPlan({ ...closed, [key]: true }), 'wait', key);
    assert.equal(restartPlan({ ...closed, options: true, [key]: true }), 'wait', `options + ${key}`);
    assert.equal(restartPlan({ ...closed, restart: true, [key]: true }), 'shown', `restart + ${key}`);
  }
  assert.equal(restartPlan({ ...closed, restart: true }), 'shown');
  // restartForDecision: 그 계획대로 두 처리를 부르고, 결정 ID를 쓸지(true) 돌려줍니다.
  const run = screen => { const done = []; const used = restartForDecision(screen, { closeOptions: () => done.push('close_options'), openRestart: () => done.push('open') }); return [used, done]; };
  assert.deepEqual(run(closed), [true, ['open']]);
  assert.deepEqual(run({ ...closed, options: true }), [true, ['close_options', 'open']]);
  assert.deepEqual(run({ ...closed, help: true }), [false, []]);
  assert.deepEqual(run({ ...closed, restart: true }), [true, []], '이미 열린 창: 다시 열지 않고 결정 ID를 씀');
});

test('결정으로 물은 크게 보기·화면 내리기의 예 뒤에는 적용 알림이 한 줄 뜨고, 말로 주문은 알림 없이 지금처럼 말로 주문을 켠다', () => {
  // 크게 보기는 한 지원이라 두 설정의 알림 두 줄 대신 한 줄입니다.
  assert.equal(askAppliedNotice('enlarge'), '글자와 버튼을 크게 했어요.');
  assert.equal(askAppliedNotice('enlarge'), supportCopy.enlarge.applied);
  assert.notEqual(askAppliedNotice('enlarge'), supportCopy.applied.large_text);
  assert.equal(askAppliedNotice('lower_screen'), '메뉴와 버튼을 아래로 내렸어요.');
  assert.equal(askAppliedNotice('voice_order'), null);
  // 프리셋 제안(스위치를 끈 응답)은 #87의 알림 그대로입니다.
  for (const preset of Object.keys(supportSettings)) assert.equal(askAppliedNotice(preset), supportCopy.applied[preset], preset);
  assert.equal(supportCopy.reverted, '바꾸기 전 화면으로 돌아갔어요.');
});

test('결정으로 물은 지원의 예가 켠 설정은 [원래대로]를 세우고, [원래대로]는 그 예가 켠 것만 끄고 고객이 직접 켠 설정은 남긴다', () => {
  const none = { sessionId: '', values: {} };
  // useBackendSupport의 answer(true)처럼: 예를 누르면 askSettings의 설정마다 onApply(OrderPage: withAutomatic)를 부릅니다.
  const yes = (ask, automatic = none) => askSettings(ask).reduce((current, key) => withAutomatic(current, 'session', key), automatic);
  for (const [ask, keys] of [['enlarge', ['largeText', 'largeButton']], ['lower_screen', ['lowScreen']]]) {
    const manual = { ...initialSettings, highContrast: true };
    assert.equal(kioskTurnedOn(none, manual, 'session'), false, `${ask}: 예 전에는 [원래대로] 없음`);
    const automatic = yes(ask);
    assert.equal(kioskTurnedOn(automatic, manual, 'session'), true, `${ask}: 예 뒤에 [원래대로]`);
    for (const key of keys) assert.equal(currentSettings(manual, automatic, 'session')[key], true, `${ask} ${key}`);
    // [원래대로](OrderPage의 undoSupports)는 키오스크가 켠 설정을 비웁니다.
    assert.deepEqual(currentSettings(manual, none, 'session'), manual, `${ask}: 고객 설정만 남음`);
  }
  // 고객이 큰 글씨를 직접 켠 뒤 크게 보기에 예: [원래대로]는 큰 버튼만 끄고 큰 글씨는 남깁니다.
  const manual = { ...initialSettings, largeText: true };
  assert.equal(kioskTurnedOn(yes('enlarge'), manual, 'session'), true);
  const after = currentSettings(manual, none, 'session');
  assert.deepEqual([after.largeText, after.largeButton], [true, false]);
  // 예가 켠 설정을 고객이 이미 모두 켜 두었으면 되돌릴 것이 없습니다. 말로 주문의 예는 화면 설정을 켜지 않습니다.
  assert.equal(kioskTurnedOn(yes('lower_screen'), { ...initialSettings, lowScreen: true }, 'session'), false);
  assert.equal(kioskTurnedOn(yes('voice_order'), initialSettings, 'session'), false);
  // 다른 세션에서 켠 설정은 세지 않습니다.
  assert.equal(kioskTurnedOn(yes('enlarge'), initialSettings, 'next'), false);
});

test('2-2 결정이 담은 메뉴가 있는 화면에서 연 창은 결정 290의 문구를, 고객이 누른 [처음으로]는 처음부터 주문 문구를 쓴다', () => {
  assert.deepEqual(restartWords(true, 2, 8000), { title: '이어서 주문할까요?', fact: '담아 둔 메뉴 2개(8,000원)가 있어요.', cancel: '이어서 주문', confirm: '지우고 새로 주문', keep: false });
  assert.deepEqual(restartWords(false, 2, 8000), { title: '처음부터 주문할까요?', fact: "'처음부터 주문하기'를 누르면 담은 메뉴 2개(8,000원)가 모두 지워져요.", cancel: '계속 주문하기', confirm: '처음부터 주문하기', keep: true });
  // 담은 메뉴가 없으면 이어서 주문할 것이 없어 [처음으로]의 문구를 씁니다.
  assert.deepEqual(restartWords(true, 0, 0), restartWords(false, 0, 0));
  assert.equal(restartWords(true, 0, 0).fact, "'처음부터 주문하기'를 누르면 처음 화면으로 돌아가요.");
});

test('[화면 위로 올리기]는 키오스크가 켠 낮은 화면(1-2 [내리기])도 끄고, 키오스크가 켠 다른 설정은 남긴다', () => {
  const none = { sessionId: '', values: {} };
  // 1-2 [내리기]와 크게 보기의 예처럼 키오스크가 켠 설정(OrderPage의 onApply)
  const raised = withAutomatic(withAutomatic(none, 'session', 'lowScreen'), 'session', 'largeText');
  assert.equal(currentSettings(initialSettings, raised, 'session').lowScreen, true);
  // 고객 설정만 끄던 예전 처리는 키오스크가 켠 값이 덮어 화면이 올라가지 않았습니다.
  assert.equal(currentSettings({ ...initialSettings, lowScreen: false }, raised, 'session').lowScreen, true);
  // [화면 위로 올리기]: 고객 설정의 lowScreen을 끄고 키오스크가 켠 lowScreen을 뺍니다.
  const after = currentSettings({ ...initialSettings, lowScreen: false }, withoutAutomatic(raised, ['lowScreen']), 'session');
  assert.equal(after.lowScreen, false);
  assert.equal(after.largeText, true, '키오스크가 켠 다른 설정은 남음');
  // 고객이 직접 켠 낮은 화면도 지금처럼 끕니다.
  assert.equal(currentSettings({ ...initialSettings, lowScreen: false }, withoutAutomatic(none, ['lowScreen']), 'session').lowScreen, false);
  // 키오스크가 켠 설정은 그 세션에만 덮이고, 새 세션에서 더하면 이전 세션의 값은 버립니다.
  assert.equal(currentSettings(initialSettings, raised, 'next').lowScreen, false);
  assert.deepEqual(withAutomatic(raised, 'next', 'largeButton'), { sessionId: 'next', values: { largeButton: true } });
});

test('강조 대상은 data-log-target과 같거나 *가 아무 글자에 맞는 조작이다', () => {
  assert.equal(matchesLogTarget('cart-add', 'cart-add'), true);
  for (const id of ['cart-add:x', 'xcart-add', 'cart-sheet-open']) assert.equal(matchesLogTarget('cart-add', id), false);
  for (const id of ['cart:americano:아이스:decrease', 'cart:cookie:기본:decrease']) assert.equal(matchesLogTarget('cart:*:decrease', id), true);
  for (const id of ['cart:americano:아이스:increase', 'cart:americano:아이스:remove', 'review-back', 'cart:decrease']) {
    assert.equal(matchesLogTarget('cart:*:decrease', id), false, id);
  }
  assert.equal(matchesLogTarget('menu-page:(next)', 'menu-page:(next)'), true, '정규식 기호는 글자 그대로');
  assert.equal(matchesLogTarget('menu-page:.', 'menu-page:x'), false);
});

test('판단 기록이 정리된 뒤 backend가 새 ID로 실은 결정은 띄우고, 같은 ID는 두 번 띄우지 않는다(#107 백엔드 리뷰)', () => {
  const read = createDecisionReader();
  const notice = decision_id => switched({ ...stepsNotice.support, decision_id, steps_left: 2 });
  assert.equal(read(notice('d0001'), 'session').notice?.decisionId, 'd0001');
  assert.equal(read(switched({ preset: 'none' }), 'session').notice, null, '결정이 없는 응답(기록 정리 뒤 첫 창)');
  assert.equal(read(notice('d0002'), 'session').notice?.decisionId, 'd0002', 'backend는 같은 세션에 새 ID를 냄');
  assert.equal(read(switched({ preset: 'none' }), 'session').notice, null);
  assert.equal(read(notice('d0002'), 'session').notice, null, '같은 ID는 다시 띄우지 않음');
});

test('남은 단계 안내는 응답의 steps_left를 디자인 명세의 문구에 넣는다', () => {
  assert.equal(stepsLeftCopy(readSupportDecision(stepsNotice, 'session').action.stepsLeft), '앞으로 2단계 남았어요');
  assert.equal(stepsLeftCopy(1), '앞으로 1단계 남았어요');
});

test('3-1 안내는 문장 하나를 한 덩어리로 나눠 두어 줄이 문장 사이에서만 바뀌고, 다른 알림은 나누지 않는다', () => {
  assert.deepEqual(queueNoticeParts(2), ['앞으로 2단계 남았어요.', '천천히 하셔도 괜찮아요.']);
  assert.deepEqual(queueNoticeParts(null), ['천천히 하셔도 괜찮아요.']);
  for (const steps of [1, 2, null]) assert.equal(queueNoticeParts(steps).join(' '), queueNoticeCopy(steps));
  // 알림 자리에 3-1 안내가 보일 때만 문장 단위로 그립니다. 다른 알림이 위에 뜨거나 3-1 안내가 없으면 문구 그대로입니다.
  assert.deepEqual(noticeUnitsFor(queueNoticeCopy(2), queueNoticeParts(2)), ['앞으로 2단계 남았어요.', '천천히 하셔도 괜찮아요.']);
  assert.equal(noticeUnitsFor('한동안 말씀이 없어 말로 주문을 껐어요.', queueNoticeParts(2)), null);
  assert.equal(noticeUnitsFor(queueNoticeCopy(2), null), null);
});

test('3-1 안내는 남은 단계 문장과 격려 문장을 한 알림에 함께 띄우고, 단계 수를 모르면 격려 문장만 띄운다', () => {
  assert.equal(queueNoticeCopy(readSupportDecision(stepsNotice, 'session').action.stepsLeft), '앞으로 2단계 남았어요. 천천히 하셔도 괜찮아요.');
  assert.equal(queueNoticeCopy(1), `${stepsLeftCopy(1)}. ${encourageCopy}`);
  assert.equal(queueNoticeCopy(null), '천천히 하셔도 괜찮아요.');
  // 단계 수를 모르는 결정도 같은 규칙으로 남고, 뒤 응답이 단계 수를 실으면 따라갑니다.
  const read = createDecisionReader();
  const notice = steps_left => switched({ ...stepsNotice.support, decision_id: 'd0001', steps_left });
  assert.deepEqual(read(notice(null), 'session').notice, { sessionId: 'session', decisionId: 'd0001', stepsLeft: null });
  assert.equal(read(notice(2), 'session').notice.stepsLeft, 2);
  assert.equal(read(notice(0), 'session').notice.stepsLeft, null);
  read.pauseNotice();
  assert.deepEqual(read(notice(null), 'session').notice, { sessionId: 'session', decisionId: 'd0001', stepsLeft: null }, '단계 수를 모르는 안내도 되살아남');
  assert.equal(read(switched({ preset: 'none' }), 'session').notice, null);
});

test('3-1 남은 단계 안내는 같은 결정 ID를 실은 응답이 오는 동안 남고, 그 결정이 없는 응답이나 끝내기에 끝난다', () => {
  const read = createDecisionReader();
  const notice = (decision_id, steps_left) => switched({ ...stepsNotice.support, decision_id, steps_left });
  const held = response => read(response, 'session').notice;
  assert.deepEqual(held(notice('d0001', 2)), { sessionId: 'session', decisionId: 'd0001', stepsLeft: 2 });
  const kept = held(notice('d0001', 2));
  assert.deepEqual(kept, { sessionId: 'session', decisionId: 'd0001', stepsLeft: 2 }, '유지(keep)되어 반복된 응답에도 남음');
  assert.equal(held(notice('d0001', 2)), kept, '같은 값이면 그대로');
  assert.equal(held(notice('d0001', 1)).stepsLeft, 1, '남은 단계 수를 따라감');
  assert.equal(held({ ...notice('d0001', 1), ai_available: false }).stepsLeft, 1, 'ai_available false 응답도 그 결정을 실음');
  assert.equal(held(switched({ preset: 'none' })), null, '결정이 없는 응답에 끝남');
  assert.equal(held(notice('d0001', 1)), null, '끝난 결정 ID로는 다시 띄우지 않음');
  assert.equal(held(notice('d0002', 2)).decisionId, 'd0002', '새 결정은 새 안내');
  assert.equal(held(wait), null, '다른 결정(3-2 기다림)에 끝남');
  assert.equal(held(notice('d0004', 2)).decisionId, 'd0004');
  read.endNotice(); // 화면 전환·세션 변경·전송 멈춤
  assert.equal(held(notice('d0004', 2)), null, '끝낸 뒤 같은 결정 ID로는 다시 띄우지 않음');
  // 강조는 지금처럼 결정 ID마다 한 번만 실행합니다.
  const ring = switched({ ...highlight.support, decision_id: 'd0005' });
  assert.equal(read(ring, 'session').action?.kind, 'highlight');
  assert.equal(read(ring, 'session').action, null);
  // 시연 스위치를 끈 응답(이름 없음)에는 안내가 없습니다.
  const off = createDecisionReader();
  for (const preset of ['none', 'step_guide', 'large_text']) assert.equal(off(switched({ preset }), 'session').notice, null);
});

test('응답이 끊겨 내린 3-1 안내는 같은 결정 ID를 다시 실은 응답에 되살아나고, 결정 없는 응답으로 끝난 안내는 되살아나지 않는다', () => {
  const read = createDecisionReader();
  const notice = (decision_id, steps_left) => switched({ ...stepsNotice.support, decision_id, steps_left });
  const held = response => read(response, 'session').notice;
  assert.equal(held(notice('d0001', 2)).stepsLeft, 2);
  read.pauseNotice(); // 전송기 상태 error·stopped·idle
  read.pauseNotice(); // 확인 주기마다 다시 불려도 같음
  assert.deepEqual(held(notice('d0001', 1)), { sessionId: 'session', decisionId: 'd0001', stepsLeft: 1 }, '같은 결정 ID로 되살아나고 수를 따라감');
  assert.equal(held(notice('d0001', 1)).stepsLeft, 1, '그 뒤에도 남음');
  read.pauseNotice();
  assert.equal(held(switched({ preset: 'none' })), null, '내린 뒤 결정 없는 응답이 오면 상태가 끝남');
  assert.equal(held(notice('d0001', 1)), null, '상태가 끝난 결정 ID로는 되살아나지 않음');
  // 결정 없는 응답으로 끝난 안내는 그 뒤에 내려도 되살아나지 않습니다.
  assert.equal(held(notice('d0002', 2)).decisionId, 'd0002');
  assert.equal(held(wait), null);
  read.pauseNotice();
  assert.equal(held(notice('d0002', 2)), null);
  // 화면·세션 변경(endNotice)은 내린 안내도 끝냅니다.
  assert.equal(held(notice('d0004', 2)).decisionId, 'd0004');
  read.pauseNotice(); read.endNotice();
  assert.equal(held(notice('d0004', 2)), null);
});

// backend JEV_CHOICE_APPLY: Jev가 고른 3-1 격려 한 줄(delay_responsibility_notice)과 큰 버튼 질문 미룸(defer_big_button_question)
const encourage = switched({ preset: 'step_guide', decided_by: 'jev', name: 'delay_responsibility_notice', decision_id: 'd0001', steps_left: 2,
  target_id: 'cart_progress', message_id: 'delay_responsibility_notice' });

test('3-1 격려 한 줄은 묻지 않고 남은 단계 안내와 같은 한 알림으로 뜬다', () => {
  assert.deepEqual(readSupportDecision(encourage, 'session'), { name: 'delay_responsibility_notice', decisionId: 'd0001', action: { kind: 'steps_left', stepsLeft: 2 } });
  assert.equal(readOfferedSupport(encourage, 'session', initialSettings), null, 'step_guide 묻기("주문 순서를 안내해 드릴까요?")로 가지 않음');
  assert.equal(offeredCard(encourage, { sessionId: 'session', settings: initialSettings, voiceOrder: false, context: 'c', gate: true }, () => false), null);
  const read = createDecisionReader();
  assert.deepEqual(read(encourage, 'session').notice, { sessionId: 'session', decisionId: 'd0001', stepsLeft: 2 });
  assert.equal(queueNoticeCopy(read(encourage, 'session').notice.stepsLeft), '앞으로 2단계 남았어요. 천천히 하셔도 괜찮아요.', '남은 단계 안내와 같은 문구');
  // 고객 확인이 필요한 응답이면 실행하지 않습니다(남은 단계 안내와 같음).
  assert.equal(readSupportDecision(switched({ ...encourage.support, requires_confirmation: true }), 'session').action, null);
});

test('3-1 격려 한 줄은 같은 결정 ID를 실은 응답 동안 남고, 미룸·결정 없는 응답·끝내기에 끝난다', () => {
  const read = createDecisionReader();
  const held = response => read(response, 'session').notice;
  const shown = held(encourage);
  assert.equal(held(encourage), shown, '유지(keep)되어 반복된 응답에도 그대로 남음');
  read.pauseNotice(); // 전송 멈춤
  assert.deepEqual(held(encourage), shown, '같은 결정 ID로 되살아남');
  // 미룸은 화면에 띄우는 것이 없고, 붙잡은 안내를 끝냅니다.
  const defer = switched({ decided_by: 'jev', name: 'defer_big_button_question', decision_id: 'd0002' });
  assert.deepEqual(readSupportDecision(defer, 'session'), { name: 'defer_big_button_question', decisionId: 'd0002', action: null });
  assert.equal(readOfferedSupport(defer, 'session', initialSettings), null);
  const after = read(defer, 'session');
  assert.deepEqual([after.notice, after.highlight, after.action, after.restart], [null, null, null, null]);
  assert.equal(held(encourage), null, '끝난 결정 ID로는 다시 띄우지 않음');
  // 결정 없는 응답(backend가 Jev를 기다리는 창, 미룸 뒤의 창)도 붙잡은 안내를 끝냅니다.
  const next = switched({ ...encourage.support, decision_id: 'd0003' });
  assert.equal(held(next).decisionId, 'd0003');
  assert.equal(held(switched({ preset: 'none' })), null);
  // 남은 단계 안내에서 격려 한 줄로 바뀌는 새 결정은 새 안내입니다.
  assert.deepEqual(held(switched({ ...stepsNotice.support, decision_id: 'd0004' })), { sessionId: 'session', decisionId: 'd0004', stepsLeft: 2 });
  assert.deepEqual(held(switched({ ...encourage.support, decision_id: 'd0005' })), { sessionId: 'session', decisionId: 'd0005', stepsLeft: 2 });
});

test('4-2 강조는 같은 결정을 실은 응답 동안 남고, 기다림·안내·결정 없는 응답으로 바뀌면 내린다', () => {
  const read = createDecisionReader();
  const ring = decision_id => switched({ ...highlight.support, decision_id });
  const shown = response => read(response, 'session');
  assert.deepEqual(shown(ring('d0101')).highlight, { sessionId: 'session', decisionId: 'd0101', targetId: 'cart-add' });
  const kept = shown(ring('d0101')).highlight;
  assert.equal(kept?.decisionId, 'd0101', '같은 결정의 반복에는 남음');
  assert.equal(shown(switched({ name: 'wait_hold_timer', decision_id: 'd0102' })).highlight, null, '3-2 기다림으로 바뀌면 내림');
  assert.equal(shown(ring('d0101')).highlight, null, '내린 결정 ID로는 다시 띄우지 않음');
  assert.equal(shown(ring('d0103')).highlight?.decisionId, 'd0103');
  const replaced = shown(switched({ ...stepsNotice.support, decision_id: 'd0104' }));
  assert.equal(replaced.highlight, null, '3-1 안내로 바뀌면 내림');
  assert.equal(replaced.notice?.decisionId, 'd0104', '안내는 뜸');
  assert.equal(shown(ring('d0105')).highlight?.decisionId, 'd0105');
  assert.equal(shown(switched({ preset: 'none' })).highlight, null, '결정 없는 응답에 내림');
  // 고객의 다음 터치·화면 전환(endHighlight) 뒤에는 같은 결정이 계속 와도 다시 띄우지 않습니다.
  assert.equal(shown(ring('d0106')).highlight?.decisionId, 'd0106');
  read.endHighlight();
  assert.equal(shown(ring('d0106')).highlight, null);
});

test('4-2 강조가 옵션 창의 [담기]를 가리키면 담기 힌트와 같은 말풍선을 함께 띄우고, 강조가 끝나면 함께 내린다', () => {
  const read = createDecisionReader();
  const bubble = response => highlightHint(read(response, 'session').highlight?.targetId ?? null);
  const ring = decision_id => switched({ ...highlight.support, decision_id });
  assert.equal(bubble(ring('d0111')), hintCopy['option-add']);
  assert.equal(bubble(ring('d0111')), hintCopy['option-add'], '같은 결정의 반복에는 남음');
  assert.equal(bubble(switched({ name: 'wait_hold_timer', decision_id: 'd0112' })), null, '다른 결정으로 바뀌면 내림');
  assert.equal(bubble(ring('d0113')), hintCopy['option-add']);
  assert.equal(bubble(switched({ preset: 'none' })), null, '결정 없는 응답(거둠)에 내림');
  assert.equal(bubble(ring('d0114')), hintCopy['option-add']);
  read.endHighlight(); // 고객의 다음 터치([담기]를 누름)·화면 전환
  assert.equal(bubble(ring('d0114')), null, '누른 뒤에는 같은 결정이 계속 와도 다시 띄우지 않음');
  assert.equal(bubble(switched({ name: 'highlight_large_view_help', decision_id: 'd0115', target_id: 'support-toggle' })), null, '2-1 [화면 도움] 강조는 말풍선 없음');
  assert.equal(bubble(switched({ ...highlight.support, decision_id: 'd0116', target_id: 'cart:*:decrease' })), null, '[담기] 밖의 강조는 말풍선 없음');
  assert.equal(highlightHint(null), null);
});

test('4-2 강조의 review-open은 [주문 확인], order-submit은 [주문하기]에 고리를 두고 그 화면에서 "아래 …를 눌러 주세요" 한 줄을 띄우며, 다른 대상은 지금처럼 맞춘다', () => {
  const ringed = target => ['review-open', 'cart-sheet-review', 'simulate-payment', 'cart-add', 'support-toggle', 'cart:americano:아이스:decrease', 'cart:americano:아이스:remove']
    .filter(id => highlightTargets(target).some(pattern => matchesLogTarget(pattern, id)));
  assert.deepEqual(ringed('review-open'), ['review-open', 'cart-sheet-review'], '하단 주문 바, 열려 있으면 장바구니 창의 [주문 확인]');
  assert.deepEqual(ringed('order-submit'), ['simulate-payment']);
  assert.deepEqual(ringed('cart-add'), ['cart-add']);
  assert.deepEqual(ringed('support-toggle'), ['support-toggle']);
  assert.deepEqual(ringed('cart:*:decrease'), ['cart:americano:아이스:decrease'], '예전 대상이 와도 지금처럼');
  assert.equal(highlightLine('review-open', 'menu'), "아래 '주문 확인'을 눌러 주세요");
  assert.equal(highlightLine('order-submit', 'review'), "아래 '주문하기'를 눌러 주세요");
  for (const [target, screen] of [['review-open', 'review'], ['order-submit', 'menu'], ['cart-add', 'menu'], ['support-toggle', 'menu'], [null, 'menu']]) {
    assert.equal(highlightLine(target, screen), null, `${target} ${screen}`);
  }
});

test('다음 동작 강조는 그 동작을 지금 할 수 있을 때만 띄운다: 말로 주문이 듣거나 읽는 동안, 비활성이거나 누름 보호 중인 조작에는 두지 않는다', () => {
  for (const target of ['cart-add', 'review-open', 'order-submit']) {
    assert.equal(highlightWaitsForVoice(target, true), true, target);
    assert.equal(highlightWaitsForVoice(target, false), false, target);
  }
  assert.equal(highlightWaitsForVoice('support-toggle', true), false, '2-1 화면 도움 강조는 이 조건 밖');
  assert.equal(highlightWaitsForVoice(null, true), false);
  assert.equal(ringTargetReady({ disabled: false, armed: 'true' }), true);
  assert.equal(ringTargetReady({ disabled: false, armed: undefined }), true, '보호가 없는 조작([담기])');
  assert.equal(ringTargetReady({ disabled: false, armed: 'false' }), false, '누름 보호 중');
  assert.equal(ringTargetReady({ disabled: true, armed: 'true' }), false, '비활성');
});

test('같은 결정 ID에는 세션마다 한 번만 반응한다', () => {
  const first = createDecisionGate();
  assert.equal(first('session', 'd0001'), true);
  assert.equal(first('session', 'd0001'), false, '유지되어 반복된 결정');
  assert.equal(first('session', 'd0001'), false);
  assert.equal(first('session', 'd0002'), true, '바뀐 결정');
  assert.equal(first('next-session', 'd0001'), true, '새 세션은 처음부터');
  assert.equal(first('next-session', 'd0001'), false);
});

test('API 값과 화면 표시를 구분하고 푸드 온도는 null로 다룬다', () => {
  assert.equal(categoryLabels.coffee, '커피');
  assert.equal(categoryLabels.drink, '음료');
  assert.equal(categoryLabels.food, '푸드');
  assert.equal(temperatureLabel('iced'), '아이스');
  assert.equal(temperatureLabel('hot'), '핫');
  assert.equal(temperatureLabel(null), '기본');
  assert.equal(money(12500), '12,500원');
});
test('고객 화면의 온도 이름은 아이스·핫이고 푸드에는 온도를 쓰지 않는다', () => {
  assert.equal(temperatureText('iced'), '아이스');
  assert.equal(temperatureText('hot'), '핫');
  // 개발 샘플과 서버 주문번호 모두 원래 값을 보여 모의 번호의 접두사를 숨기지 않습니다.
  assert.equal(orderNumberText('DEV-SAMPLE-001'), 'DEV-SAMPLE-001');
  assert.equal(orderNumberText('DEMO-042'), 'DEMO-042');
  assert.equal(orderNumberText('A001'), 'A001');
  assert.equal(temperatureText(null), '');
  assert.equal(temperatureLabel('iced'), '아이스');
});
test('이전 저장 데이터에서는 화면 설정만 읽고 로컬 장바구니를 복원하지 않는다', () => {
  const legacy = { cart: [{ productId: 'latte', temperature: '핫', quantity: 3 }], settings: { ...initialSettings, largeText: true } };
  assert.deepEqual(readSettings(JSON.stringify(legacy)), legacy.settings);
  assert.deepEqual(readSettings(JSON.stringify(legacy.settings)), legacy.settings);
  assert.equal('cart' in readSettings(JSON.stringify(legacy)), false);
});
test('손상된 저장 설정과 boolean이 아닌 값은 기본 설정으로 처리한다', () => {
  assert.deepEqual(readSettings('{broken'), initialSettings);
  assert.deepEqual(readSettings(JSON.stringify({ largeText: 'false' })), initialSettings);
});

test('낮은 화면 설정을 복원하고 이전 저장 형식에서는 기본 높이를 사용한다', () => {
  const oldSettings = { largeText: true, largeButton: false, simpleScreen: false, stepGuide: true };
  assert.deepEqual(readSettings(JSON.stringify(oldSettings)), { ...oldSettings, lowScreen: false, highContrast: false });
  assert.deepEqual(readSettings(JSON.stringify({ ...oldSettings, lowScreen: true })), { ...oldSettings, lowScreen: true, highContrast: false });
  assert.deepEqual(readSettings(JSON.stringify({ ...oldSettings, lowScreen: 'true' })), { ...oldSettings, lowScreen: false, highContrast: false });
});

const emptyCart = (session = 'session-1') => ({ session_id: session, version: 0, currency: 'KRW', items: [], total_quantity: 0, total_amount: 0, updated_at: '2026-10-09T00:00:00Z' });
const populatedCart = (version = 1) => ({ ...emptyCart(), version,
  items: [{ item_id: 'item-1', product_id: 'americano', name: '아메리카노', temperature: 'iced', quantity: 2, unit_price: 3500, line_amount: 7000 }],
  total_quantity: 2, total_amount: 7000 });
const order = { order_id: 'order-1', order_number: 'A042', session_id: 'session-1', status: 'simulated', currency: 'KRW',
  items: populatedCart().items, total_quantity: 2, total_amount: 7000, created_at: '2026-10-09T00:01:00Z' };
function fixture(overrides = {}, onInvalidOrder) {
  let sessions = 0;
  const api = {
    getProducts: async () => ({ currency: 'KRW', products: [] }),
    createSession: async () => ({ session_id: `session-${++sessions}`, started_at: '2026-10-09T00:00:00Z' }),
    getCart: async session => emptyCart(session),
    ...overrides,
  };
  return new OrderController(api, onInvalidOrder);
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test('초기화 중 중복 호출은 상품·세션 요청을 한 번만 실행한다', async () => {
  let calls = 0;
  const controller = fixture({ createSession: async () => { calls++; return { session_id: 'session-1', started_at: '' }; } });
  await Promise.all([controller.initialize(), controller.initialize()]);
  assert.equal(calls, 1);
  assert.equal(controller.getSnapshot().status, 'ready');
});

test('확인한 처음으로 동작은 새 서버 세션을 만들고 미확정 요청은 버리지 않는다', async () => {
  const controller = fixture();
  await controller.initialize();
  const previous = controller.getSnapshot().session.session_id;
  assert.equal(await controller.restartCurrentOrder(), true);
  assert.notEqual(controller.getSnapshot().session.session_id, previous);
  assert.equal(controller.getSnapshot().cart.total_quantity, 0);
  const uncertain = fixture({ addCartItem: async () => { throw new TypeError('response lost'); } });
  await uncertain.initialize();
  await uncertain.addItem({ product_id: 'americano', temperature: 'iced', quantity: 1 });
  const session = uncertain.getSnapshot().session.session_id;
  assert.equal(await uncertain.restartCurrentOrder(), false);
  assert.equal(uncertain.getSnapshot().session.session_id, session);
  assert.equal(uncertain.getSnapshot().status, 'uncertain');
});

test('주문 API가 없는 서버에서는 연결 대기를 표시하고 로컬 상품·Cart로 대체하지 않는다', async () => {
  let sessions = 0;
  const controller = fixture({
    getProducts: async () => { throw new ApiError(404, { detail: 'Not Found' }); },
    createSession: async () => { sessions++; return { session_id: 'session-1', started_at: '' }; },
  });
  assert.equal(await controller.initialize(), false);
  assert.equal(controller.getSnapshot().status, 'disconnected');
  assert.match(controller.getSnapshot().message, /아직 준비되지/);
  assert.equal(controller.getSnapshot().cart, null);
  assert.deepEqual(controller.getSnapshot().products, []);
  assert.equal(sessions, 0);
});

test('추가 응답 전에는 기존 상태를 유지하고 처리 중 중복 클릭을 막는다', async () => {
  let finish, calls = 0;
  const controller = fixture({ addCartItem: () => { calls++; return new Promise(resolve => { finish = resolve; }); } });
  await controller.initialize();
  const first = controller.addItem({ product_id: 'americano', temperature: 'iced', quantity: 2 });
  assert.equal(controller.getSnapshot().cart.total_quantity, 0);
  assert.equal(controller.getSnapshot().status, 'saving');
  assert.equal(await controller.addItem({ product_id: 'americano', temperature: 'iced', quantity: 2 }), false);
  finish(populatedCart());
  assert.equal(await first, true);
  assert.equal(controller.getSnapshot().cart.total_amount, 7000);
  assert.equal(calls, 1);
});

test('응답 유실 재시도는 같은 키·버전·본문을 유지하고 새 변경을 막는다', async () => {
  const requests = [];
  const controller = fixture({ addCartItem: async (...args) => {
    requests.push(structuredClone(args));
    if (requests.length === 1) throw new TypeError('response lost');
    return populatedCart();
  } });
  await controller.initialize();
  const input = { product_id: 'americano', temperature: 'iced', quantity: 2 };
  assert.equal(await controller.addItem(input), false);
  input.quantity = 10;
  assert.equal(controller.getSnapshot().status, 'uncertain');
  assert.equal(await controller.checkout(), false);
  assert.equal(await controller.addItem(input), false);
  assert.equal(await controller.retry(), true);
  assert.deepEqual(requests[0], requests[1]);
  assert.equal(controller.getSnapshot().cart.total_quantity, 2);
});

test('버전 충돌은 최신 Cart를 표시하고 사용자 재조작에 새 키를 쓴다', async () => {
  const requests = [], latest = populatedCart(5);
  const controller = fixture({ getCart: async () => populatedCart(1), updateCartItem: async (...args) => {
    requests.push(args);
    if (requests.length === 1) throw new ApiError(409, { code: 'cart_version_conflict', detail: '최신 내용을 확인해주세요.', cart: latest });
    return { ...latest, version: 6 };
  } });
  await controller.initialize();
  assert.equal(await controller.updateQuantity('item-1', 3), false);
  assert.equal(requests.length, 1);
  assert.equal(controller.getSnapshot().cart.version, 5);
  assert.equal(await controller.retry(), false);
  assert.equal(await controller.updateQuantity('item-1', 3), true);
  assert.equal(requests[1][2].expected_version, 5);
  assert.notEqual(requests[0][3], requests[1][3]);
});

test('낮은 버전 응답으로 현재 Cart를 덮어쓰지 않는다', async () => {
  const controller = fixture({ getCart: async () => populatedCart(5), updateCartItem: async () => populatedCart(2) });
  await controller.initialize();
  await controller.updateQuantity('item-1', 3);
  assert.equal(controller.getSnapshot().cart.version, 5);
});

test('음성 장바구니 변경 뒤에는 최신 Cart를 다시 읽고, 실패해도 이전 Cart를 보존한다', async () => {
  let reads = 0;
  const latest = { ...populatedCart(3), items: [{ ...populatedCart().items[0], quantity: 3, line_amount: 10500 }], total_quantity: 3, total_amount: 10500 };
  const controller = fixture({ getCart: async () => {
    reads += 1;
    if (reads === 1) return populatedCart(1);
    if (reads === 2) return latest;
    throw new ApiError(503, { detail: 'temporary failure' });
  } });
  await controller.initialize();
  assert.equal(await controller.refreshCartAfterVoice(), true);
  assert.equal(controller.getSnapshot().cart.total_quantity, 3);
  assert.match(controller.getSnapshot().notice, /음성 주문/);
  assert.equal(await controller.refreshCartAfterVoice(), false);
  assert.equal(controller.getSnapshot().status, 'ready');
  assert.equal(controller.getSnapshot().cart.total_quantity, 3);
  assert.match(controller.getSnapshot().message, /음성 주문 결과/);
});

test('터치 응답보다 먼저 온 음성 변경은 저장 뒤 한 번 조회하고 다음 변경에 최신 버전을 쓴다', async () => {
  const touch = deferred(), refresh = deferred();
  let reads = 0, nextVersion;
  const controller = fixture({
    getCart: () => ++reads === 1 ? Promise.resolve(emptyCart()) : refresh.promise,
    addCartItem: () => touch.promise,
    updateCartItem: async (_session, _item, input) => { nextVersion = input.expected_version; return populatedCart(3); },
  });
  await controller.initialize();
  const writing = controller.addItem({ product_id: 'americano', temperature: 'iced', quantity: 2 });
  await controller.refreshCartAfterVoice();
  await controller.refreshCartAfterVoice();
  assert.equal(reads, 1, '터치 저장 중에는 재조회를 보류');
  touch.resolve(populatedCart(1));
  assert.equal(await writing, true);
  assert.equal(reads, 2, '저장 중의 알림들을 한 번의 조회로 처리');
  assert.equal(controller.getSnapshot().status, 'saving');
  assert.equal(await controller.updateQuantity('item-1', 3), false, '재조회가 끝나기 전에는 추가 변경 차단');
  refresh.resolve(populatedCart(2));
  await refresh.promise;
  assert.equal(controller.getSnapshot().status, 'ready');
  assert.equal(controller.getSnapshot().cart.version, 2);
  assert.equal(await controller.updateQuantity('item-1', 3), true);
  assert.equal(nextVersion, 2);
});

test('음성 재조회 도중 새 변경이 오면 현재 조회 뒤 한 번 더 조회하고 중간에 조작을 열지 않는다', async () => {
  const first = deferred(), second = deferred();
  let reads = 0;
  const controller = fixture({ getCart: () => {
    reads++;
    return reads === 1 ? Promise.resolve(populatedCart(1)) : reads === 2 ? first.promise : second.promise;
  } });
  await controller.initialize();
  const snapshots = [];
  controller.subscribe(() => snapshots.push(controller.getSnapshot()));
  const refreshing = controller.refreshCartAfterVoice();
  await controller.refreshCartAfterVoice();
  await controller.refreshCartAfterVoice();
  assert.equal(reads, 2);
  first.resolve(populatedCart(2));
  await refreshing;
  assert.equal(reads, 3);
  assert.equal(controller.getSnapshot().status, 'saving');
  assert(!snapshots.some(snapshot => snapshot.status === 'ready'), '중간 응답으로 조작을 재개하지 않음');
  second.resolve(populatedCart(3));
  await second.promise;
  assert.equal(controller.getSnapshot().status, 'ready');
  assert.equal(controller.getSnapshot().cart.version, 3);
});

test('응답 유실 중 음성 변경은 동일 요청 재확인이 끝난 뒤 조회한다', async () => {
  const requests = [], refresh = deferred();
  let reads = 0;
  const controller = fixture({
    getCart: () => ++reads === 1 ? Promise.resolve(emptyCart()) : refresh.promise,
    addCartItem: async (...args) => {
      requests.push(structuredClone(args));
      if (requests.length === 1) throw new TypeError('response lost');
      return populatedCart(1);
    },
  });
  await controller.initialize();
  await controller.addItem({ product_id: 'americano', temperature: 'iced', quantity: 2 });
  await controller.refreshCartAfterVoice();
  assert.equal(controller.getSnapshot().status, 'uncertain');
  assert.equal(reads, 1, '음성 조회로 미확정 요청을 버리지 않음');
  assert.equal(await controller.retry(), true);
  assert.deepEqual(requests[0], requests[1]);
  assert.equal(reads, 2);
  refresh.resolve(populatedCart(2));
  await refresh.promise;
  assert.equal(controller.getSnapshot().cart.version, 2);
});

test('터치 요청이 확정 오류로 끝나도 보류한 음성 변경은 조회한다', async () => {
  const touch = deferred(), refresh = deferred();
  let reads = 0;
  const controller = fixture({
    getCart: () => ++reads === 1 ? Promise.resolve(populatedCart(1)) : refresh.promise,
    updateCartItem: () => touch.promise,
  });
  await controller.initialize();
  const writing = controller.updateQuantity('item-1', 3);
  await controller.refreshCartAfterVoice();
  touch.reject(new ApiError(409, { code: 'cart_version_conflict', detail: '최신 내용을 확인해주세요.', cart: populatedCart(2) }));
  assert.equal(await writing, false);
  assert.equal(reads, 2);
  refresh.resolve(populatedCart(3));
  await refresh.promise;
  assert.equal(controller.getSnapshot().cart.version, 3);
});

test('세션이 끝나면 보류한 음성 조회를 버리고 새 주문에 가져가지 않는다', async () => {
  const touch = deferred(), sessions = [];
  const controller = fixture({
    getCart: async session => { sessions.push(session); return session === 'session-1' ? populatedCart(1) : emptyCart(session); },
    updateCartItem: () => touch.promise,
  });
  await controller.initialize();
  const writing = controller.updateQuantity('item-1', 3);
  await controller.refreshCartAfterVoice();
  touch.reject(new ApiError(410, { code: 'session_expired', detail: '새로 시작해주세요.', cart: null }));
  await writing;
  assert.equal(controller.getSnapshot().status, 'ended');
  assert.deepEqual(sessions, ['session-1']);
  assert.equal(await controller.startNewOrder(), true);
  assert.deepEqual(sessions, ['session-1', 'session-2']);
  assert.equal(controller.getSnapshot().cart.session_id, 'session-2');
});

test('주문 완료로 확정되면 보류한 음성 조회가 완료 Cart를 다시 읽지 않는다', async () => {
  const checkout = deferred(), sessions = [];
  const controller = fixture({
    getCart: async session => { sessions.push(session); return session === 'session-1' ? populatedCart(1) : emptyCart(session); },
    createOrder: () => checkout.promise,
  });
  await controller.initialize();
  const writing = controller.checkout();
  await controller.refreshCartAfterVoice();
  checkout.resolve(structuredClone(order));
  assert.equal(await writing, true);
  assert.equal(controller.getSnapshot().order.order_id, order.order_id);
  assert.equal(controller.getSnapshot().cart, null);
  assert.deepEqual(sessions, ['session-1']);
  assert.equal(await controller.startNewOrder(), true);
  assert.deepEqual(sessions, ['session-1', 'session-2']);
});

test('처리 중 응답의 재시도 간격을 존중하고 그동안 새 키를 만들지 않는다', async () => {
  let calls = 0;
  const controller = fixture({ addCartItem: async () => {
    calls++;
    // 처리 중 오류 코드는 미정입니다. 서버가 제공한 Retry-After를 사용합니다.
    throw new ApiError(409, { code: 'pending_example', detail: '처리 중', cart: null }, 0.02);
  } });
  await controller.initialize();
  await controller.addItem({ product_id: 'americano', temperature: 'iced', quantity: 1 });
  assert.equal(await controller.retry(), false);
  assert.equal(calls, 1);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(controller.getSnapshot().retryAt, 0);
});

test('주문 실패는 Cart를 유지하고 응답 유실 재확인으로 서버 주문번호를 표시한다', async () => {
  const requests = [];
  const controller = fixture({ getCart: async session => session === 'session-1' ? populatedCart() : emptyCart(session), createOrder: async (...args) => {
    requests.push(args);
    if (requests.length === 1) throw new ApiError(409, { code: 'product_unavailable', detail: '품절', cart: null });
    if (requests.length === 2) throw new TypeError('response lost');
    return order;
  } });
  await controller.initialize();
  assert.equal(await controller.checkout(), false);
  assert.equal(controller.getSnapshot().cart.total_amount, 7000);
  assert.equal(controller.getSnapshot().order, null);
  assert.equal(await controller.checkout(), false);
  assert.equal(await controller.retry(), true);
  assert.deepEqual(requests[1], requests[2]);
  assert.equal(controller.getSnapshot().order.order_number, 'A042');
  assert.equal(await controller.checkout(), false);
  assert.equal(await controller.startNewOrder(), true);
  assert.equal(controller.getSnapshot().session.session_id, 'session-2');
  assert.equal(controller.getSnapshot().cart.total_quantity, 0);
});

test('세션 소실은 새 이용 시작을 안내하고 로컬 Cart로 복구하지 않는다', async () => {
  const controller = fixture({ getCart: async session => session === 'session-1' ? populatedCart() : emptyCart(session),
    updateCartItem: async () => { throw new ApiError(404, { code: 'session_not_found', detail: '새로 시작해주세요.', cart: null }); } });
  await controller.initialize();
  await controller.updateQuantity('item-1', 3);
  assert.equal(controller.getSnapshot().status, 'ended');
  assert.equal(await controller.startNewOrder(), true);
  assert.equal(controller.getSnapshot().cart.total_quantity, 0);
});

test('코드 없는 404·410과 접근 오류 뒤에는 새 서버 세션으로 시작할 수 있다', async () => {
  for (const status of [404, 410, 401, 403]) {
    const controller = fixture({ getCart: async session => session === 'session-1' ? populatedCart() : emptyCart(session),
      updateCartItem: async () => { throw new ApiError(status, { detail: 'session not found' }); } });
    await controller.initialize();
    assert.equal(await controller.updateQuantity('item-1', 3), false);
    assert.equal(controller.getSnapshot().status, 'ended', `HTTP ${status}`);
    assert.equal(await controller.startNewOrder(), true);
    assert.equal(controller.getSnapshot().session.session_id, 'session-2');
    assert.equal(controller.getSnapshot().cart.total_quantity, 0);
  }
});

test('상품·장바구니 항목 없음 404는 현재 세션과 장바구니를 유지한다', async () => {
  for (const code of ['product_not_found', 'cart_item_not_found']) {
    const controller = fixture({ getCart: async () => populatedCart(),
      updateCartItem: async () => { throw new ApiError(404, { code, detail: '항목을 찾을 수 없습니다.', cart: null }); } });
    await controller.initialize();
    await controller.updateQuantity('item-1', 3);
    assert.equal(controller.getSnapshot().status, 'ready', code);
    assert.equal(controller.getSnapshot().session.session_id, 'session-1');
    assert.equal(controller.getSnapshot().cart.total_quantity, 2);
    assert.equal(await controller.startNewOrder(), false);
  }
});

test('재확인 실패 뒤에만 대기 요청을 버리고 새 주문을 시작할 수 있다', async () => {
  const requests = [];
  let failRetry;
  const controller = fixture({ getCart: async session => session === 'session-1' ? populatedCart() : emptyCart(session),
    createOrder: (...args) => {
      requests.push(structuredClone(args));
      return requests.length === 1 ? Promise.reject(new TypeError('response lost'))
        : new Promise((resolve, reject) => { failRetry = reject; });
    } });
  await controller.initialize();
  assert.equal(await controller.checkout(), false);
  assert.equal(controller.getSnapshot().canAbandonPending, false);
  assert.equal(controller.abandonPending(), false);
  const retry = controller.retry();
  assert.equal(controller.getSnapshot().status, 'saving');
  assert.equal(controller.abandonPending(), false, '처리 중인 요청은 버리지 않음');
  assert.equal(await controller.startNewOrder(), false);
  failRetry(new ApiError(503, { detail: '처리 결과를 확인할 수 없습니다.' }, 0.02));
  assert.equal(await retry, false);
  assert.deepEqual(requests[0], requests[1], '재확인은 같은 키·버전·본문');
  assert.equal(controller.getSnapshot().canAbandonPending, true);
  assert.match(controller.getSnapshot().abandonWarning, /이전 주문은 자동으로 취소되지/);
  assert.equal(controller.getSnapshot().cart.total_amount, 7000);
  assert.equal(controller.abandonPending(), true);
  assert.equal(controller.getSnapshot().status, 'ended');
  assert.equal(controller.getSnapshot().retryAt, 0);
  assert.equal(controller.getSnapshot().canAbandonPending, false);
  assert.equal(await controller.retry(), false);
  assert.equal(await controller.startNewOrder(), true);
  assert.equal(controller.getSnapshot().session.session_id, 'session-2');
  assert.equal(controller.getSnapshot().cart.total_quantity, 0);
  assert.equal(controller.getSnapshot().order, null);
  assert.equal(requests.length, 2, '이전 요청을 새 세션에서 다시 실행하지 않음');
});

test('불완전한 주문 성공 응답은 Cart와 정확한 요청을 유지하고 유효한 재확인 후에만 완료한다', async () => {
  const invalid = [null, [], { session_id: 'session-1' }];
  for (const field of Object.keys(order)) {
    const missing = structuredClone(order);
    delete missing[field];
    invalid.push(missing);
  }
  for (const patch of [
    { order_id: '' }, { order_number: 42 }, { status: 'paid' }, { currency: 'USD' }, { items: [] },
    { total_quantity: 1.5 }, { total_amount: -1 }, { total_amount: 100 }, { created_at: 'yesterday' },
    { created_at: '2026-10-09' }, { items: [{ ...order.items[0], quantity: 21 }] },
    { items: [{ ...order.items[0], temperature: 'warm' }] },
    { items: [{ ...order.items[0], line_amount: '7000' }] },
  ]) invalid.push({ ...structuredClone(order), ...patch });
  for (const field of Object.keys(order.items[0])) {
    const broken = structuredClone(order);
    delete broken.items[0][field];
    invalid.push(broken);
  }
  for (const response of invalid) {
    const requests = [];
    const diagnostics = [];
    const controller = fixture({ getCart: async () => populatedCart(), createOrder: async (...args) => {
      requests.push(structuredClone(args));
      return requests.length === 1 ? response : structuredClone(order);
    } }, fields => diagnostics.push([...fields]));
    await controller.initialize();
    assert.equal(await controller.checkout(), false, JSON.stringify(response));
    assert.equal(controller.getSnapshot().status, 'uncertain');
    assert.equal(diagnostics.length, 1);
    assert(diagnostics[0].length > 0);
    assert.equal(controller.getSnapshot().order, null);
    assert.deepEqual(controller.getSnapshot().cart, populatedCart());
    assert.equal(await controller.checkout(), false);
    assert.equal(await controller.retry(), true);
    assert.deepEqual(requests[0], requests[1]);
    assert.equal(controller.getSnapshot().order.order_number, 'A042');
    assert.equal(controller.getSnapshot().cart, null);
  }
});

test('주문 응답 진단은 잘못된 필드 경로만 제공하고 응답 값은 보관하지 않는다', () => {
  const broken = structuredClone(order);
  broken.items[0].temperature = 'private-value';
  broken.total_amount = 99;
  assert.throws(() => readOrderResponse(broken), error => {
    assert(error instanceof OrderResponseError);
    assert.deepEqual(error.fields, ['items[0].temperature']);
    assert.equal('body' in error, false);
    assert(!JSON.stringify(error).includes('private-value'));
    return true;
  });
  assert.throws(() => readOrderResponse({ ...order, total_amount: 99 }), error => {
    assert.deepEqual(error.fields, ['total_amount']);
    return true;
  });
});

test('장바구니 변경 재확인과 새 시작은 주문 취소 안내를 표시하지 않는다', async () => {
  const controller = fixture({ addCartItem: async () => { throw new TypeError('response lost'); } });
  await controller.initialize();
  await controller.addItem({ product_id: 'americano', temperature: 'iced', quantity: 1 });
  await controller.retry();
  assert.match(controller.getSnapshot().message, /메뉴 변경/);
  assert.match(controller.getSnapshot().abandonWarning, /새 장바구니/);
  assert.doesNotMatch(controller.getSnapshot().abandonWarning, /주문은 자동으로 취소/);
  assert(controller.abandonPending());
  assert.match(controller.getSnapshot().message, /이전 메뉴 변경/);
});

test('Cart 조회가 실패해도 받은 서버 세션을 기록하고 재연결은 새 세션으로 시도한다', async () => {
  let carts = 0;
  const controller = fixture({ getCart: async session => {
    if (++carts === 1) throw new ApiError(503, { detail: '연결 대기' });
    return emptyCart(session);
  } });
  await controller.initialize();
  assert.equal(controller.getSnapshot().status, 'disconnected');
  assert.equal(controller.getSnapshot().session.session_id, 'session-1');
  assert.equal(controller.getSnapshot().cart, null);
  assert.equal(await controller.initialize(), true);
  assert.equal(controller.getSnapshot().session.session_id, 'session-2');
  assert.equal(controller.getSnapshot().status, 'ready');
});

test('메뉴는 화면 설정에 맞는 수로 쪽을 나누고 범위를 벗어난 쪽을 마지막 쪽으로 되돌린다', () => {
  const mode = (settings = {}) => ({ largeText: false, largeButton: false, lowScreen: false, simpleScreen: false, ...settings });
  assert.equal(menuPageSize(mode()), 9, '기본: 사진 카드 3 × 3, 17개 메뉴는 2쪽');
  assert.equal(menuPageSize(mode({ largeButton: true })), 9);
  assert.equal(menuPageSize(mode({ stepGuide: true })), 6, '단계별 안내 줄이 서면 한 줄 줄어듦');
  assert.equal(menuPageSize(mode({ largeText: true })), 4, '큰 글씨: 사진 카드 2 × 2, 17개 메뉴는 5쪽');
  assert.equal(menuColumns(mode({ largeText: true })), 2);
  assert.equal(menuPageSize(mode({ largeText: true, stepGuide: true })), 2, '큰 글씨 + 단계별 안내: 사진 카드 한 줄');
  assert.equal(menuPageSize(mode({ largeText: true, voiceOn: true })), 2, '큰 글씨 + 말로 주문: 사진 카드 한 줄');
  assert.equal(menuPageSize(mode({ largeText: true, simpleScreen: true, stepGuide: true })), 4, '큰 글씨 + 간편 화면: 글자 줄 4개');
  assert.equal(menuColumns(mode({ largeText: true, simpleScreen: true })), 1);
  assert.equal(menuPageSize(mode({ lowScreen: true })), 6);
  assert.equal(menuPageSize(mode({ lowScreen: true, stepGuide: true })), 3);
  assert.equal(menuPageSize(mode({ lowScreen: true, largeText: true })), 2);
  assert.equal(menuPageSize(mode({ simpleScreen: true })), 10);
  assert.equal(menuPageSize(mode({ simpleScreen: true, largeButton: true, lowScreen: true, stepGuide: true })), 5);
  assert.equal(menuPageSize(mode({ voiceOn: true })), 6, '말로 주문: 사진 카드 2 × 3');
  assert.equal(menuPageSize(mode({ voiceOn: true, stepGuide: true })), 6, '말로 주문 중에는 단계별 안내가 없음');
  assert.equal(menuPageSize(mode({ voiceOn: true, largeButton: true })), 3);
  assert.equal(menuPageSize(mode({ voiceOn: true, simpleScreen: true })), 5, '말로 주문 + 간편 화면: 글자 줄 5개(담은 메뉴 위 32 px를 지킴)');
  assert.equal(menuPageSize(mode({ largeView: true })), 6, '크게 보기: 세 열 두 줄, 17개 메뉴는 3쪽');
  assert.equal(menuPageSize(mode({ largeView: true, lowScreen: true })), 3, '낮은 화면 + 크게 보기: 세 열 한 줄');
  const products = Array.from({ length: 17 }, (_, index) => index);
  assert.equal(pageCount(products.length, 6), 3);
  assert.deepEqual([0, 1, 2].map(page => pageItems(products, page, 6).length), [6, 6, 5]);
  assert.equal(pageCount(0, 6), 1, '빈 목록도 한 쪽');
  assert.equal(clampPage(5, products.length, 6), 2);
  assert.equal(clampPage(-1, products.length, 6), 0);
  assert.deepEqual(pageItems(products, 9, 6), [12, 13, 14, 15, 16]);
});

test('주문 확인은 화면 설정과 줄 수에 맞춰 쪽을 나눈다', () => {
  const mode = (settings = {}) => ({ largeText: false, largeButton: false, lowScreen: false, simpleScreen: false, ...settings });
  assert.equal(reviewPageSize(mode(), 0), 1, '빈 주문도 한 줄 자리');
  assert.equal(reviewPageSize(mode(), 4), 4);
  assert.equal(reviewPageSize(mode(), 7), 5, '기본 크기는 다섯 줄까지');
  assert.equal(reviewPageSize(mode({ largeButton: true }), 7), 5);
  assert.equal(reviewPageSize(mode({ largeText: true }), 3), 3);
  assert.equal(reviewPageSize(mode({ largeText: true }), 4), 2);
  assert.equal(reviewPageSize(mode({ lowScreen: true }), 3), 3);
  assert.equal(reviewPageSize(mode({ lowScreen: true }), 4), 2);
  assert.equal(reviewPageSize(mode({ lowScreen: true, largeButton: true }), 3), 2);
  assert.equal(reviewPageSize(mode({ lowScreen: true, largeText: true }), 3), 1);
  assert.equal(pageCount(17, reviewPageSize(mode(), 17)), 4);
});
