import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError } from '../../shared/api/client.ts';
import { createVoiceApi } from './voiceApi.ts';
import { VoiceController } from './voiceController.ts';
import { FakeRecognition, factory, tick } from './voiceFakes.mjs';

const addAmericano = { tool: 'add_cart_item', arguments: { product_id: 'americano', temperature: 'iced', quantity: 2 } };
const status = (value, extra = {}) => ({ request_id: 'vr_1', status: value, reply_text: null, tool_calls: [], actions: [], error: null, ...extra });

function setup(results, options = {}) {
  FakeRecognition.reset();
  const calls = [];
  const delivered = [];
  const queue = [...results];
  const api = {
    async submit(sessionId, body, key) { calls.push({ sessionId, body, key }); return { request_id: 'vr_1', status: 'accepted', accepted_at: '2026-10-13T00:00:00Z' }; },
    async get() { const next = queue.length > 1 ? queue.shift() : queue[0]; if (next instanceof Error) throw next; return next; },
  };
  const controller = new VoiceController({
    // 시간 기준 꺼짐은 따로 시험합니다. 기본 30초 타이머가 테스트를 붙잡지 않게 끕니다.
    api, recognition: factory, pollIntervalMs: 1, autoOffMs: 0,
    createKey: () => `key-${calls.length + 1}`, onResult: result => delivered.push(result), ...options,
  });
  controller.setContext({ sessionId: 'session-1', screenId: 'menu' });
  return { api, calls, controller, delivered };
}

/** 조건이 참이 될 때까지 기다립니다. 타이머가 늦게 울려도 지난 시간이 아니라 일어난 일로 확인합니다. */
async function until(condition, label) {
  for (let i = 0; i < 1000 && !condition(); i++) await tick(2);
  assert(condition(), label);
}

test('인식 테스트는 세션·해석 요청 없이 짧은 말과 낮은 신뢰도도 표시하고 마이크를 닫는다', async () => {
  const { calls, controller, delivered } = setup([], { recognitionOnly: true });
  controller.setContext({ sessionId: '', screenId: 'menu' });
  try {
    assert.equal(controller.setEnabled(true), true);
    FakeRecognition.last().partial('네');
    assert.equal(controller.getSnapshot().partialText, '네');
    FakeRecognition.last().final(['네', .01]);
    await tick();
    assert.equal(controller.getSnapshot().lastTranscript, '네');
    assert.equal(controller.getSnapshot().phase, 'idle');
    assert.equal(controller.getSnapshot().lastResult, null);
    assert.equal(controller.getSnapshot().error, null);
    assert.deepEqual(calls, []);
    assert.deepEqual(delivered, []);
    assert.equal(FakeRecognition.last().stopped, 1);
    assert.equal(controller.listen(), true);
    FakeRecognition.last().final(['아메리카노 두 잔', .9]);
    assert.equal(controller.getSnapshot().lastTranscript, '아메리카노 두 잔');
    assert.deepEqual(calls, []);
  } finally { controller.dispose(); }
});

test('인식 테스트도 권한 오류를 알리고 끄기·세션 변경 후 늦은 결과를 버린다', () => {
  const { calls, controller } = setup([], { recognitionOnly: true });
  try {
    controller.setEnabled(true);
    FakeRecognition.last().fail('not-allowed');
    assert.equal(controller.getSnapshot().error, 'not_allowed');
    assert.equal(controller.listen(), true);
    const previous = FakeRecognition.last();
    controller.setEnabled(false);
    previous.final(['늦게 온 말', .9]);
    assert.equal(controller.getSnapshot().lastTranscript, '');
    assert.equal(controller.getSnapshot().phase, 'idle');
    controller.setEnabled(true);
    const oldSession = FakeRecognition.last();
    oldSession.partial('이전 세션');
    controller.setContext({ sessionId: 'session-new', screenId: 'menu' });
    oldSession.final(['이전 세션 문장', .9]);
    assert.equal(oldSession.aborted, 1);
    assert.equal(controller.getSnapshot().lastTranscript, '');
    assert.equal(controller.getSnapshot().partialText, '');
    assert.deepEqual(calls, []);
  } finally { controller.dispose(); }
});

test('음성 모드를 켜면 바로 듣고, 확실한 결과(completed)는 넘긴 뒤 손님이 이어 말하도록 다시 듣는다', async () => {
  const { calls, controller, delivered } = setup([status('processing'), status('completed', { tool_calls: [addAmericano] })]);
  assert.equal(controller.setEnabled(true), true);
  assert.deepEqual([controller.getSnapshot().enabled, controller.getSnapshot().phase], [true, 'listening']);
  FakeRecognition.last().final(['아이스 아메리카노 두 잔', 0.9], ['아이스 아메리카노 두 개', 0.4]);
  assert.equal(controller.getSnapshot().phase, 'processing');
  await tick(20);
  assert.deepEqual(calls, [{ sessionId: 'session-1', key: 'key-1', body: {
    text: '아이스 아메리카노 두 잔', screen_id: 'menu',
    alternatives: [{ text: '아이스 아메리카노 두 잔', confidence: 0.9 }, { text: '아이스 아메리카노 두 개', confidence: 0.4 }],
  } }]);
  const snapshot = controller.getSnapshot();
  assert.deepEqual([snapshot.phase, snapshot.lastResult.status, snapshot.error], ['listening', 'completed', null]);
  assert.equal(snapshot.lastTranscript, '아이스 아메리카노 두 잔', '처리 결과가 나온 뒤에도 인식 문장을 표시할 수 있음');
  assert.deepEqual(delivered.map(result => result.tool_calls), [[addAmericano]]);
  assert.equal(FakeRecognition.instances.length, 2, '마이크가 닫힌 뒤 다시 엶');
  controller.dispose();
});

test('확인·질문 결과에는 대답을 듣기 위해 마이크를 다시 연다', async () => {
  const { controller } = setup([status('needs_confirmation', { tool_calls: [addAmericano], reply_text: '아이스 아메리카노 2잔 담을까요?' })]);
  controller.setEnabled(true);
  FakeRecognition.last().final(['아메리카노 두 잔', 0.5]);
  await tick(20);
  assert.equal(controller.getSnapshot().lastResult.reply_text, '아이스 아메리카노 2잔 담을까요?');
  assert.equal(controller.getSnapshot().lastTranscript, '아메리카노 두 잔', '대답을 다시 듣는 동안 첫 인식 문장 유지');
  assert.equal(controller.getSnapshot().phase, 'listening');
  assert.equal(FakeRecognition.instances.length, 2);
});

test('다른 질문이 이어져도 자동 재청취는 세 번까지만 하고 수동 재개로 상한을 초기화한다', async () => {
  const questions = ['온도를 골라 주세요.', '몇 잔으로 할까요?', '사이즈를 골라 주세요.', '이대로 주문할까요?'];
  const replies = [...questions, questions.at(-1)].map(reply_text => status('needs_clarification', { reply_text }));
  const { controller, calls } = setup(replies);
  try {
    controller.setEnabled(true);
    for (const [index, question] of questions.entries()) {
      FakeRecognition.last().final([index === 0 ? '커피 주세요' : '네', .9]);
      await tick();
      assert.equal(controller.getSnapshot().lastResult.reply_text, question);
      assert.equal(FakeRecognition.instances.length, Math.min(index + 2, 4));
    }
    assert.equal(controller.getSnapshot().phase, 'idle');
    assert.equal(controller.getSnapshot().microphoneActive, false);
    assert.equal(calls.length, 4);
    assert.equal(controller.listen(), true);
    assert.equal(FakeRecognition.instances.length, 5);
    FakeRecognition.last().final(['네', .9]);
    await tick();
    assert.equal(calls.at(-1).body.text, '네');
    assert.equal(controller.getSnapshot().phase, 'listening');
    assert.equal(FakeRecognition.instances.length, 6);
  } finally { controller.dispose(); }
});

test('직전과 같은 질문은 다시 읽어도 마이크가 자동으로 열리지 않는다', async () => {
  const speech = deferredSpeaker();
  const question = '온도를 골라 주세요.';
  const { controller, calls } = setup([
    status('needs_confirmation', { reply_text: question }),
    status('needs_clarification', { reply_text: ` ${question} ` }),
  ], { replySpeaker: speech.speak });
  try {
    controller.setEnabled(true);
    FakeRecognition.last().final(['커피 주세요', .9]);
    await tick();
    speech.replies[0].finish(true);
    await tick(425);
    FakeRecognition.last().final(['네', .9]);
    await tick();
    speech.replies[1].finish(true);
    await tick();
    assert.equal(controller.getSnapshot().lastReplyText, question);
    assert.equal(controller.getSnapshot().phase, 'idle');
    assert.equal(controller.getSnapshot().microphoneActive, false);
    assert.equal(FakeRecognition.instances.length, 2);
    assert.equal(calls.length, 2);
    assert.equal(controller.listen(), true);
    assert.equal(FakeRecognition.instances.length, 3);
  } finally { controller.dispose(); }
});

test('확인 질문 뒤의 "네"는 같은 세션의 다음 요청으로 보낸다', async () => {
  const { calls, controller, delivered } = setup([
    status('needs_confirmation', { tool_calls: [addAmericano], reply_text: '아이스 아메리카노 2잔 담을까요?' }),
    status('completed', { tool_calls: [addAmericano] }),
  ]);
  controller.setEnabled(true);
  FakeRecognition.last().final(['아메리카노 두 잔', 0.5]);
  await tick(20);
  assert.equal(controller.getSnapshot().phase, 'listening');
  FakeRecognition.last().final(['네', 0.9]);
  await tick(20);
  assert.deepEqual(calls.map(call => [call.sessionId, call.body.text, call.key]), [
    ['session-1', '아메리카노 두 잔', 'key-1'], ['session-1', '네', 'key-2'],
  ]);
  assert.deepEqual(delivered.map(result => result.status), ['needs_confirmation', 'completed']);
});

test('확인 질문 뒤 무음으로 닫혀도 다시 들으면 "네"를 다음 요청으로 보낸다', async () => {
  const { calls, controller } = setup([status('needs_confirmation', { tool_calls: [addAmericano], reply_text: '아이스 아메리카노 2잔 담을까요?' }), status('completed', { tool_calls: [addAmericano] })]);
  controller.setEnabled(true);
  FakeRecognition.last().final(['아메리카노 두 잔', 0.5]);
  await tick(20);
  FakeRecognition.last().fail('no-speech');
  assert.equal(controller.getSnapshot().phase, 'idle');
  assert.equal(controller.listen(), true);
  FakeRecognition.last().final(['네', 0.9]);
  await tick(20);
  assert.deepEqual(calls.map(call => call.body.text), ['아메리카노 두 잔', '네']);
});

test('확인 흐름이 끝나면 다시 들을 때 한 글자를 다시 거른다', async () => {
  const { calls, controller } = setup([status('needs_confirmation', { tool_calls: [addAmericano], reply_text: '아이스 아메리카노 2잔 담을까요?' }), status('completed', { tool_calls: [addAmericano] })]);
  controller.setEnabled(true);
  FakeRecognition.last().final(['아메리카노 두 잔', 0.5]);
  await tick(20);
  FakeRecognition.last().final(['네', 0.9]);
  await tick(20);
  controller.listen();
  FakeRecognition.last().final(['응', 0.9]);
  await tick(20);
  assert.deepEqual(calls.map(call => call.body.text), ['아메리카노 두 잔', '네']);
});

test('세션이 바뀌거나 음성 모드를 끄면 대답 대기 상태를 지운다', async () => {
  for (const reset of [
    controller => controller.setContext({ sessionId: 'session-2', screenId: 'menu' }),
    controller => { controller.setEnabled(false); controller.setEnabled(true); },
  ]) {
    const { calls, controller } = setup([status('needs_confirmation', { tool_calls: [addAmericano], reply_text: '아이스 아메리카노 2잔 담을까요?' })]);
    controller.setEnabled(true);
    FakeRecognition.last().final(['아메리카노 두 잔', 0.5]);
    await tick(20);
    reset(controller);
    controller.listen();
    FakeRecognition.last().final(['네', 0.9]);
    await tick(20);
    assert.equal(calls.length, 1);
  }
});

test('결과 콜백에서 세션을 바꾸면 이전 확인 질문 때문에 마이크를 열거나 "네"를 보내지 않는다', async () => {
  let controller;
  const setupResult = setup([status('needs_confirmation', { tool_calls: [addAmericano], reply_text: '아이스 아메리카노 2잔 담을까요?' })], {
    onResult: () => controller.setContext({ sessionId: 'session-2', screenId: 'menu' }),
  });
  controller = setupResult.controller;
  controller.setEnabled(true);
  FakeRecognition.last().final(['아메리카노 두 잔', 0.5]);
  await tick(20);
  assert.deepEqual([controller.getSnapshot().phase, FakeRecognition.instances.length], ['idle', 1]);
  controller.listen();
  FakeRecognition.last().final(['네', 0.9]);
  await tick(20);
  assert.deepEqual(setupResult.calls.map(call => call.sessionId), ['session-1']);
});

test('결과 콜백에서 음성 모드를 끄면 다시 켜도 이전 대답 대기 상태가 이어지지 않는다', async () => {
  let controller;
  const setupResult = setup([status('needs_confirmation', { tool_calls: [addAmericano], reply_text: '아이스 아메리카노 2잔 담을까요?' })], { onResult: () => controller.setEnabled(false) });
  controller = setupResult.controller;
  controller.setEnabled(true);
  FakeRecognition.last().final(['아메리카노 두 잔', 0.5]);
  await tick(20);
  assert.deepEqual([controller.getSnapshot().enabled, controller.getSnapshot().phase, FakeRecognition.instances.length], [false, 'idle', 1]);
  controller.setEnabled(true);
  FakeRecognition.last().final(['네', 0.9]);
  await tick(20);
  assert.equal(setupResult.calls.length, 1);
});

test('키오스크에게 한 말이 아니면(ignored) 화면 문구 없이 닫는다', async () => {
  const { controller, delivered } = setup([status('ignored')]);
  controller.setEnabled(true);
  FakeRecognition.last().final(['너 뭐 먹을래', 0.8]);
  await tick(20);
  assert.deepEqual([controller.getSnapshot().phase, controller.getSnapshot().lastResult], ['idle', null]);
  assert.equal(delivered[0].status, 'ignored');
  assert.equal(controller.getSnapshot().lastTranscript, '', '주변 대화로 무시된 문장은 화면에 남기지 않음');
  assert.equal(FakeRecognition.instances.length, 1);
});

test('확인 질문 중 주변 대화가 무시돼도 질문을 유지하고 다시 말하기의 "네"를 받는다', async () => {
  const question = status('needs_confirmation', { tool_calls: [addAmericano], reply_text: '아이스 아메리카노 2잔 담을까요?' });
  const { controller, calls } = setup([question, status('ignored'), status('completed', { tool_calls: [addAmericano] })]);
  controller.setEnabled(true);
  FakeRecognition.last().final(['아메리카노 두 잔', 0.9]);
  await tick(20);
  FakeRecognition.last().final(['너 뭐 먹을래', 0.9]);
  await tick(20);
  assert.equal(controller.getSnapshot().lastResult, question);
  assert.equal(controller.getSnapshot().lastTranscript, '');
  assert.equal(controller.getSnapshot().phase, 'idle');
  assert.equal(FakeRecognition.instances.length, 2, '주변 대화 때문에 마이크를 반복해서 열지 않음');
  controller.listen();
  FakeRecognition.last().final(['네', 0.9]);
  await tick(20);
  assert.deepEqual(calls.map(call => call.body.text), ['아메리카노 두 잔', '너 뭐 먹을래', '네']);
  assert.equal(controller.getSnapshot().lastResult.status, 'completed');
  controller.dispose();
});

test('확인·추가 질문 뒤 서버 실패에도 질문을 유지하고 수동 재청취로 짧은 답변을 보낸다', async () => {
  for (const kind of ['needs_confirmation', 'needs_clarification']) {
    const question = status(kind, { reply_text: '이 메뉴로 할까요?' });
    const failed = status('failed', { error: { code: 'llm_error', detail: '해석 실패' } });
    const { controller, calls, delivered } = setup([question, failed, status('completed')]);
    controller.setEnabled(true);
    FakeRecognition.last().final(['아메리카노 주세요', 0.9]);
    await tick(20);
    FakeRecognition.last().final(['네', 0.9]);
    await tick(20);
    assert.equal(controller.getSnapshot().lastResult, question);
    assert.equal(controller.getSnapshot().error, 'request_failed');
    assert.equal(controller.getSnapshot().phase, 'idle');
    assert.equal(FakeRecognition.instances.length, 2, '실패 뒤 자동 재청취하지 않음');
    controller.listen();
    assert.equal(controller.getSnapshot().error, null);
    FakeRecognition.last().final(['네', 0.9]);
    await tick(20);
    assert.deepEqual(calls.map(call => call.body.text), ['아메리카노 주세요', '네', '네']);
    assert.deepEqual(delivered.map(result => result.status), [kind, 'failed', 'completed']);
    assert.equal(controller.getSnapshot().lastResult.status, 'completed');
    controller.listen();
    FakeRecognition.last().final(['네', 0.9]);
    await tick(20);
    assert.equal(calls.length, 3, '완료 후에는 이전 대답 대기를 지움');
    controller.dispose();
  }
});

test('이전 질문이 없는 서버 실패는 대답 대기를 새로 만들지 않는다', async () => {
  const { controller, calls } = setup([status('failed')]);
  controller.setEnabled(true);
  FakeRecognition.last().final(['아메리카노 주세요', 0.9]);
  await tick(20);
  assert.equal(controller.getSnapshot().lastResult.status, 'failed');
  assert.equal(controller.getSnapshot().error, 'request_failed');
  controller.listen();
  FakeRecognition.last().final(['네', 0.9]);
  await tick(20);
  assert.equal(calls.length, 1);
  controller.dispose();
});

// Chrome의 비동기 stop/abort 종료를 직접 제어하며 중복 마이크 시작을 거부합니다.
function deferredRecognition() {
  let active = null;
  return () => new class extends FakeRecognition {
    start() {
      if (active) throw new Error('previous recognition is still active');
      active = this;
      super.start();
    }
    stop() { this.stopped += 1; }
    abort() { this.aborted += 1; }
    finish() { if (active === this) active = null; this.onend?.(); }
  }();
}

function deferredSpeaker() {
  const replies = [];
  return {
    replies,
    speak: (text, signal) => new Promise(resolve => replies.push({ text, signal, finish: resolve })),
  };
}

test('실패 안내는 확인·추가 질문과 따로 보관하고 다음 듣기·세션·모드 종료에 정리한다', async () => {
  for (const kind of ['needs_confirmation', 'needs_clarification']) {
    const question = status(kind, { reply_text: '이 메뉴로 할까요?' });
    const failure = '장바구니가 바뀌었어요. 내용을 확인해 주세요.';
    const { controller, calls } = setup([question, status('failed', { reply_text: failure }), status('completed')], { replySpeaker: async () => true });
    try {
      controller.setEnabled(true); FakeRecognition.last().final(['아메리카노 주세요', .9]); await tick(425);
      FakeRecognition.last().final(['네', .9]); await tick();
      assert.equal(controller.getSnapshot().lastResult, question);
      assert.equal(controller.getSnapshot().failureReplyText, failure);
      assert.equal(controller.getSnapshot().lastReplyText, failure);
      assert.equal(controller.getSnapshot().phase, 'idle');
      controller.listen();
      assert.equal(controller.getSnapshot().failureReplyText, null);
      FakeRecognition.last().final(['네', .9]); await tick();
      assert.deepEqual(calls.map(call => call.body.text), ['아메리카노 주세요', '네', '네']);
      assert.equal(controller.getSnapshot().lastReplyText, null, '문장 없는 최신 응답은 이전 안내를 재사용하지 않음');
    } finally { controller.dispose(); }
  }
});

test('중단한 안내를 다시 읽고 끝내도 요청·자동 듣기 없이 질문의 짧은 대답을 유지한다', async () => {
  const speech = deferredSpeaker();
  const { controller, calls, delivered } = setup([status('needs_confirmation', { reply_text: '아이스로 할까요?' }), status('completed')], { replySpeaker: speech.speak });
  try {
    assert.equal(controller.replayReply(), false);
    controller.setEnabled(true); FakeRecognition.last().final(['아메리카노 주세요', .9]); await tick();
    controller.stopReply();
    assert.equal(controller.replayReply(), true); await tick();
    assert.equal(speech.replies[1].text, speech.replies[0].text);
    speech.replies[0].finish(true); await tick();
    assert.equal(controller.getSnapshot().phase, 'speaking', '이전 재생의 늦은 완료 무시');
    speech.replies[1].finish(true); await tick();
    assert.equal(controller.getSnapshot().phase, 'idle');
    assert.equal(FakeRecognition.instances.length, 1);
    assert.equal(calls.length, 1); assert.equal(delivered.length, 1);
    controller.listen(); FakeRecognition.last().final(['네', .9]); await tick();
    assert.equal(calls[1].body.text, '네');
  } finally { controller.dispose(); }
});

test('완료한 질문을 다시 들을 때 열린 마이크의 실제 종료를 기다리고 늦은 발화를 버린다', async () => {
  const speech = deferredSpeaker();
  const { controller, calls } = setup([status('needs_clarification', { reply_text: '온도를 골라 주세요.' })], { recognition: deferredRecognition(), replySpeaker: speech.speak });
  try {
    controller.setEnabled(true); FakeRecognition.last().final(['커피 주세요', .9]); FakeRecognition.last().finish(); await tick();
    speech.replies[0].finish(true); await tick(425);
    const answering = FakeRecognition.last();
    assert.equal(controller.replayReply(), true);
    answering.final(['취소한 대답', .9]); await tick();
    assert.equal(calls.length, 1);
    assert.equal(speech.replies.length, 1, 'abort 뒤 onend 전에는 읽지 않음');
    answering.finish(); await tick();
    assert.equal(speech.replies.length, 2);
    speech.replies[1].finish(true); await tick();
    assert.equal(controller.getSnapshot().phase, 'idle');
    assert.equal(controller.getSnapshot().microphoneActive, false);
    assert.equal(FakeRecognition.instances.length, 2);
  } finally { controller.dispose(); FakeRecognition.last().finish(); }
});

test('다시 듣는 중 모드 해제·세션 변경·중단·dispose는 늦은 완료와 안내 기록을 정리한다', async () => {
  for (const action of ['off', 'session', 'stop', 'dispose']) {
    const speech = deferredSpeaker();
    const { controller } = setup([status('completed', { reply_text: '메뉴를 담았어요.' })], { replySpeaker: speech.speak });
    try {
      controller.setEnabled(true); FakeRecognition.last().final(['커피 주세요', .9]); await tick();
      // 완료 안내를 읽은 뒤에는 이어 말하도록 다시 듣습니다(그 마이크를 닫고 다시 읽음).
      speech.replies[0].finish(true); await tick(425);
      controller.replayReply(); await tick();
      if (action === 'off') controller.setEnabled(false);
      if (action === 'session') controller.setContext({ sessionId: 'new', screenId: 'menu' });
      if (action === 'stop') controller.stopReply();
      if (action === 'dispose') controller.dispose();
      assert.equal(speech.replies[1].signal.aborted, true);
      speech.replies[1].finish(true); await tick();
      assert.equal(controller.getSnapshot().phase, 'idle');
      assert.equal(FakeRecognition.instances.length, 2, '완료 뒤 한 번 다시 들은 마이크뿐, 늦은 완료로 더 열지 않음');
      assert.equal(controller.getSnapshot().lastReplyText, action === 'stop' ? '메뉴를 담았어요.' : null);
    } finally { controller.dispose(); }
  }
});

test('모달은 진행 중 읽기와 뒤늦은 질문의 자동 읽기·재청취를 막고 닫아도 자동 재개하지 않는다', async () => {
  for (const blockDuring of ['speaking', 'processing']) {
    const speech = deferredSpeaker();
    const { controller } = setup([status('needs_confirmation', { reply_text: '아이스로 할까요?' })], { replySpeaker: speech.speak });
    try {
      controller.setEnabled(true); FakeRecognition.last().final(['커피 주세요', .9]);
      if (blockDuring === 'speaking') await tick();
      controller.setReplyBlocked(true); await tick();
      if (speech.replies[0]) { assert.equal(speech.replies[0].signal.aborted, true); speech.replies[0].finish(true); }
      await tick();
      assert.equal(controller.getSnapshot().phase, 'idle');
      assert.equal(controller.replayReply(), false);
      assert.equal(FakeRecognition.instances.length, 1);
      controller.setReplyBlocked(false); await tick();
      assert.equal(controller.getSnapshot().phase, 'idle');
      assert.equal(controller.replayReply(), true); await tick();
      assert.equal(speech.replies.at(-1).text, '아이스로 할까요?');
    } finally { controller.dispose(); }
  }
});

test('실제 마이크 종료 뒤 질문을 읽고 끝난 뒤에만 대답을 듣는다', async () => {
  const speech = deferredSpeaker();
  const { controller, calls } = setup([
    status('needs_confirmation', { reply_text: '아이스 아메리카노 2잔 담을까요?' }), status('completed'),
  ], { recognition: deferredRecognition(), replySpeaker: speech.speak });
  try {
    controller.setEnabled(true);
    const first = FakeRecognition.last();
    first.final(['아이스 아메리카노 두 잔', .9]);
    await tick();
    assert.equal(controller.getSnapshot().phase, 'speaking');
    assert.equal(speech.replies.length, 0, '마이크 onend 전에는 낭독하지 않음');
    assert.equal(controller.listen(), false, '읽기 중 수동 듣기도 막음');
    first.finish(); await tick();
    assert.equal(speech.replies[0].text, '아이스 아메리카노 2잔 담을까요?');
    assert.equal(FakeRecognition.instances.length, 1);
    speech.replies[0].finish(true); await tick();
    assert.equal(controller.getSnapshot().microphoneActive, false, '재생 종료 직후에도 마이크를 닫아 둡니다.');
    assert.equal(controller.listen(), false);
    assert.equal(FakeRecognition.instances.length, 1);
    await tick(425);
    assert.equal(controller.getSnapshot().phase, 'listening');
    FakeRecognition.last().final(['네', .9]); FakeRecognition.last().finish(); await tick();
    assert.equal(calls[1].body.text, '네');
    assert.equal(speech.replies.length, 1, 'reply_text가 없는 완료는 읽지 않음');
  } finally { controller.dispose(); FakeRecognition.last().finish(); }
});

test('안내 종료 후 마이크 재개를 기다리던 중 화면이나 세션을 바꾸면 예약도 취소한다', async () => {
  for (const action of ['option', 'session', 'off', 'stop']) {
    const speech = deferredSpeaker();
    const { controller } = setup([status('needs_clarification', { reply_text: '어떤 메뉴로 할까요?' })], { replySpeaker: speech.speak });
    try {
      controller.setEnabled(true); FakeRecognition.last().final(['커피 주세요', .9]); await tick();
      speech.replies[0].finish(true); await tick();
      assert.equal(controller.getSnapshot().microphoneActive, false);
      if (action === 'option') {
        controller.setReplyBlocked(true);
        controller.setReplyBlocked(false);
      }
      if (action === 'session') controller.setContext({ sessionId: 'new', screenId: 'menu' });
      if (action === 'off') controller.setEnabled(false);
      if (action === 'stop') controller.stopReply();
      assert.equal(speech.replies[0].signal.aborted, true, action);
      await tick(425);
      assert.equal(controller.getSnapshot().phase, 'idle', action);
      assert.equal(FakeRecognition.instances.length, 1, action);
    } finally { controller.dispose(); }
  }
});

test('읽기 중 모드 종료·새 세션·안내 중단·dispose 뒤 늦은 완료가 마이크를 다시 열지 않는다', async () => {
  for (const action of ['off', 'session', 'stop', 'dispose']) {
    const speech = deferredSpeaker();
    const { controller } = setup([status('needs_clarification', { reply_text: '어떤 메뉴로 할까요?' })], { replySpeaker: speech.speak });
    try {
      controller.setEnabled(true); FakeRecognition.last().final(['커피 주세요', .9]); await tick();
      if (action === 'off') controller.setEnabled(false);
      if (action === 'session') controller.setContext({ sessionId: 'new', screenId: 'menu' });
      if (action === 'stop') controller.stopReply();
      if (action === 'dispose') controller.dispose();
      assert.equal(speech.replies[0].signal.aborted, true, action);
      speech.replies[0].finish(true); await tick();
      assert.equal(FakeRecognition.instances.length, 1, action);
      assert.equal(controller.getSnapshot().phase, 'idle', action);
      if (action === 'stop') assert.equal(controller.listen(), true, '중단 뒤 수동 재청취 허용');
    } finally { controller.dispose(); }
  }
});

test('마이크 종료 대기 중 취소된 답변은 재생하지 않고 새 질문에 섞지 않는다', async () => {
  const speech = deferredSpeaker();
  const { controller } = setup([status('needs_clarification', { reply_text: '온도를 골라 주세요.' })],
    { recognition: deferredRecognition(), replySpeaker: speech.speak });
  controller.setEnabled(true);
  const first = FakeRecognition.last(); first.final(['아메리카노 주세요', .9]); await tick();
  controller.setEnabled(false); controller.setEnabled(true); first.finish(); await tick();
  assert.equal(speech.replies.length, 0);
  assert.equal(controller.getSnapshot().phase, 'listening');
  controller.dispose(); FakeRecognition.last().finish();
});

test('읽기 실패는 질문을 유지하고 수동 재청취에서 짧은 확인 답을 받는다', async () => {
  const { controller, calls } = setup([
    status('needs_confirmation', { reply_text: '아이스로 할까요?' }), status('completed'),
  ], { replySpeaker: async () => false });
  try {
    controller.setEnabled(true); FakeRecognition.last().final(['아메리카노 주세요', .9]); await tick();
    assert.equal(controller.getSnapshot().replyAudioError, true);
    assert.equal(controller.getSnapshot().lastResult.reply_text, '아이스로 할까요?');
    assert.equal(FakeRecognition.instances.length, 1);
    controller.listen(); FakeRecognition.last().final(['네', .9]); await tick();
    assert.equal(calls[1].body.text, '네');
    assert.equal(controller.getSnapshot().replyAudioError, false);
  } finally { controller.dispose(); }
});

test('무시한 발화는 읽지 않고 실패 안내를 읽은 뒤에는 자동 재청취하지 않는다', async () => {
  const speech = deferredSpeaker();
  const { controller } = setup([
    status('ignored', { reply_text: '읽지 않을 말' }), status('failed', { reply_text: '다시 말씀해 주세요.' }),
  ], { replySpeaker: speech.speak });
  try {
    controller.setEnabled(true); FakeRecognition.last().final(['주변 대화입니다', .9]); await tick();
    assert.equal(speech.replies.length, 0);
    controller.listen(); FakeRecognition.last().final(['커피 주세요', .9]); await tick();
    assert.equal(speech.replies[0].text, '다시 말씀해 주세요.');
    speech.replies[0].finish(true); await tick();
    assert.equal(controller.getSnapshot().phase, 'idle');
    assert.equal(FakeRecognition.instances.length, 2);
  } finally { controller.dispose(); }
});

test('읽기 중에는 유휴 자동 종료를 세지 않는다', async () => {
  const speech = deferredSpeaker();
  const { controller } = setup([status('needs_clarification', { reply_text: '어떤 메뉴로 할까요?' })],
    { replySpeaker: speech.speak, autoOffMs: 10 });
  try {
    controller.setEnabled(true); FakeRecognition.last().final(['커피 주세요', .9]); await tick(30);
    assert.equal(controller.getSnapshot().enabled, true);
    speech.replies[0].finish(true); await tick(425);
    assert.equal(controller.getSnapshot().phase, 'listening');
  } finally { controller.dispose(); }
});

test('stop·abort 요청 뒤에도 실제 onend 전까지 microphoneActive를 유지한다', () => {
  for (const close of ['stop', 'abort']) {
    const { controller, calls } = setup([], { recognitionOnly: true, recognition: deferredRecognition() });
    let recognition;
    try {
      assert.equal(controller.getSnapshot().microphoneActive, false);
      controller.setEnabled(true);
      recognition = FakeRecognition.last();
      assert.equal(controller.getSnapshot().microphoneActive, true);
      if (close === 'abort') controller.setEnabled(false);
      else recognition.final(['확인', .9]);
      assert.equal(recognition[close === 'abort' ? 'aborted' : 'stopped'], 1);
      assert.equal(controller.getSnapshot().microphoneActive, true, `${close} 요청은 실제 종료가 아님`);
      recognition.finish();
      assert.equal(controller.getSnapshot().microphoneActive, false);
      assert.equal(controller.getSnapshot().phase, 'idle');
      assert.deepEqual(calls, []);
    } finally {
      controller.dispose();
      recognition?.finish();
    }
  }
});

test('빠른 질문 응답이 와도 이전 마이크의 onend 뒤에만 다시 듣는다', async () => {
  const { controller } = setup([status('needs_clarification', { reply_text: '온도를 골라 주세요.' })], { recognition: deferredRecognition() });
  controller.setEnabled(true);
  const first = FakeRecognition.last();
  first.final(['아메리카노 주세요', 0.9]);
  await tick(20);
  assert.equal(FakeRecognition.instances.length, 1);
  controller.listen();
  first.final(['중복 최종 이벤트', 0.9]);
  first.finish();
  assert.equal(FakeRecognition.instances.length, 2);
  assert.deepEqual([controller.getSnapshot().phase, controller.getSnapshot().error], ['listening', null]);
  controller.dispose();
  FakeRecognition.last().finish();
});

test('마이크 종료 대기 중 모드를 끄면 예약된 재청취를 취소한다', async () => {
  const { controller } = setup([status('needs_clarification', { reply_text: '온도를 골라 주세요.' })], { recognition: deferredRecognition() });
  controller.setEnabled(true);
  const first = FakeRecognition.last();
  first.final(['아메리카노 주세요', 0.9]);
  await tick(20);
  controller.setEnabled(false);
  first.finish();
  assert.equal(FakeRecognition.instances.length, 1);
  assert.deepEqual([controller.getSnapshot().enabled, controller.getSnapshot().phase], [false, 'idle']);
});

test('빠르게 OFF→ON해도 이전 abort 종료를 기다리고 늦은 발화는 버린다', () => {
  const { controller, calls } = setup([status('completed')], { recognition: deferredRecognition() });
  controller.setEnabled(true);
  const first = FakeRecognition.last();
  controller.setEnabled(false);
  controller.setEnabled(true);
  first.final(['취소한 발화', 0.9]);
  assert.equal(FakeRecognition.instances.length, 1);
  assert.equal(calls.length, 0);
  first.finish();
  assert.equal(FakeRecognition.instances.length, 2);
  assert.deepEqual([controller.getSnapshot().phase, controller.getSnapshot().error], ['listening', null]);
  controller.dispose();
  FakeRecognition.last().finish();
});

test('음성 모드를 끈 뒤 이전 마이크가 늦게 보낸 오류는 남기지 않는다', () => {
  const { controller } = setup([status('completed')], { recognition: deferredRecognition() });
  controller.setEnabled(true);
  const first = FakeRecognition.last();
  controller.setEnabled(false);
  first.onerror?.({ error: 'network' });
  first.finish();
  assert.deepEqual([controller.getSnapshot().enabled, controller.getSnapshot().phase, controller.getSnapshot().error], [false, 'idle', null]);
});

test('새 세션에서는 이전 세션 마이크가 늦게 보낸 오류를 남기지 않는다', () => {
  const { controller } = setup([status('completed')], { recognition: deferredRecognition() });
  controller.setEnabled(true);
  const first = FakeRecognition.last();
  controller.setEnabled(false);
  controller.setContext({ sessionId: 'session-2', screenId: 'menu' });
  controller.setEnabled(true);
  first.onerror?.({ error: 'not-allowed' });
  assert.equal(controller.getSnapshot().error, null);
  first.finish();
  assert.equal(FakeRecognition.instances.length, 2);
  assert.deepEqual([controller.getSnapshot().phase, controller.getSnapshot().error], ['listening', null]);
  controller.dispose();
  FakeRecognition.last().finish();
});

test('대답을 기다리지 않을 때 한 글자이거나 신뢰도가 아주 낮은 인식은 서버로 보내지 않는다', async () => {
  const { calls, controller } = setup([status('completed')]);
  controller.setEnabled(true);
  FakeRecognition.last().final(['네', 0.9]);
  controller.listen();
  FakeRecognition.last().final(['아메리카노 주세요', 0.1]);
  await tick(10);
  assert.deepEqual([calls.length, controller.getSnapshot().phase], [0, 'idle']);
  controller.listen();
  FakeRecognition.last().final(['아메리카노 주세요', 0]);  // 신뢰도 모름은 보낸다
  await tick(20);
  assert.equal(calls.length, 1);
});

test('처리 중에 음성 모드를 끄면 늦게 온 결과를 버린다', async () => {
  const { controller, delivered } = setup([status('processing'), status('needs_clarification', { reply_text: '어떤 메뉴를 주문할까요?' })]);
  controller.setEnabled(true);
  FakeRecognition.last().final(['음료 하나', 0.9]);
  controller.setEnabled(false);
  await tick(20);
  const snapshot = controller.getSnapshot();
  assert.deepEqual([snapshot.enabled, snapshot.phase, snapshot.lastResult, delivered.length], [false, 'idle', null, 0]);
  assert.equal(FakeRecognition.instances.length, 1);
});

test('화면을 떠나 모드를 끄면 이전 질문을 지우고 다시 켤 때 새 문장으로 시작한다', async () => {
  const { controller, calls } = setup([
    status('needs_clarification', { reply_text: '온도를 골라 주세요.' }),
    status('completed'),
  ]);
  controller.setContext({ sessionId: 'session-1', screenId: 'menu_list' });
  controller.setEnabled(true);
  FakeRecognition.last().final(['아메리카노 주세요', 0.9]);
  await tick(20);
  assert.equal(controller.getSnapshot().lastResult.reply_text, '온도를 골라 주세요.');
  assert.equal(controller.getSnapshot().phase, 'listening');

  controller.setEnabled(false);
  assert.deepEqual([controller.getSnapshot().enabled, controller.getSnapshot().phase, controller.getSnapshot().lastResult, controller.getSnapshot().lastTranscript], [false, 'idle', null, '']);
  controller.setContext({ sessionId: 'session-2', screenId: 'menu_list' });
  controller.setEnabled(true);
  FakeRecognition.last().final(['네', 0.9]);
  await tick(20);
  assert.equal(calls.length, 1, '이전 질문의 짧은 대답을 새 세션으로 보내지 않음');
  controller.listen();
  FakeRecognition.last().final(['핫 아메리카노 주세요', 0.9]);
  await tick(20);
  assert.deepEqual(calls.map(call => [call.sessionId, call.body.screen_id]), [
    ['session-1', 'menu_list'], ['session-2', 'menu_list'],
  ]);
});

test('인식기가 없거나 세션이 없으면 켜지 않고 이유를 남긴다', () => {
  const unsupported = new VoiceController({ api: createVoiceApi(), recognition: null });
  assert.equal(unsupported.setEnabled(true), false);
  assert.deepEqual([unsupported.getSnapshot().supported, unsupported.getSnapshot().enabled, unsupported.getSnapshot().error], [false, false, 'not_supported']);

  const noSession = new VoiceController({ api: createVoiceApi(), recognition: factory });
  assert.equal(noSession.setEnabled(true), false);
  assert.deepEqual([noSession.getSnapshot().enabled, noSession.getSnapshot().phase, noSession.getSnapshot().error], [true, 'idle', 'no_session']);
});

test('서버가 받지 않은 요청은 오류로 남기고 다시 듣지 않으며, 받은 요청은 처리 중이라는 답이 이어져도 끝났다는 답이 올 때까지 처리 중으로 둔다', async () => {
  // 접수 요청에 backend가 계약이 정한 거절로 답함(다른 요청을 처리 중): 받지 않은 요청이라 기다리지 않습니다.
  const refused = setup([]);
  refused.api.submit = async () => { throw new ApiError(409, { code: 'request_in_progress', detail: '이전 음성 요청을 처리하고 있습니다.' }); };
  refused.controller.setEnabled(true);
  FakeRecognition.last().final(['아메리카노 주세요', 0.9]);
  await tick(20);
  assert.deepEqual([refused.controller.getSnapshot().phase, refused.controller.getSnapshot().error], ['idle', 'request_failed']);
  assert.equal(FakeRecognition.instances.length, 1, '다시 듣지 않음');

  // 받은 요청: 상태 조회가 처리 중이라고만 답하는 동안에는 시간으로 끝내지 않고 다시 묻습니다.
  const slow = setup([status('processing')]);
  let asked = 0;
  const get = slow.api.get;
  slow.api.get = async (...args) => { asked += 1; return get(...args); };
  try {
    slow.controller.setEnabled(true);
    FakeRecognition.last().final(['아메리카노 주세요', 0.9]);
    await until(() => asked >= 3, '처리 중이라는 답 뒤에 같은 간격으로 다시 물음');
    assert.deepEqual([slow.controller.getSnapshot().phase, slow.controller.getSnapshot().error], ['processing', null]);
    assert.deepEqual(slow.delivered, []);
    slow.api.get = async () => status('completed', { actions: ['cart_updated'] });
    await until(() => slow.delivered.length > 0, '끝났다는 답이 오면 그 결과로 끝남');
    assert.deepEqual(slow.delivered.map(result => result.status), ['completed']);
    assert.notEqual(slow.controller.getSnapshot().phase, 'processing');
  } finally { slow.controller.dispose(); }
});

test('주문을 마친 세션의 410은 따로 알리고 이전 질문의 대답 대기를 푼다', async () => {
  const { api, calls, controller } = setup([status('needs_confirmation', { tool_calls: [addAmericano], reply_text: '아이스 아메리카노 2잔 담을까요?' })]);
  controller.setEnabled(true);
  FakeRecognition.last().final(['아메리카노 두 잔', 0.5]);
  await tick(20);
  api.submit = async () => { throw new ApiError(410, { code: 'session_expired', detail: '새 이용 세션을 시작해 주세요.' }); };
  FakeRecognition.last().final(['네', 0.9]);
  await tick(20);
  const snapshot = controller.getSnapshot();
  assert.deepEqual([snapshot.phase, snapshot.error, snapshot.lastResult], ['idle', 'session_expired', null]);
  assert.equal(FakeRecognition.instances.length, 2, '끝난 세션에서는 마이크를 다시 열지 않음');
  assert.equal(calls.length, 1);
  controller.listen();
  FakeRecognition.last().final(['네', 0.9]);
  assert.equal(controller.getSnapshot().phase, 'idle', '대답 대기가 풀려 한 글자는 보내지 않고 거름');
});

test('주문 완료 세션 거절 뒤에는 다시 듣지 않고, 새 세션에서는 다시 듣는다', async () => {
  const { api, controller } = setup([status('completed')]);
  api.submit = async () => { throw new ApiError(410, { code: 'session_expired', detail: '새 이용 세션을 시작해 주세요.' }); };
  controller.setEnabled(true);
  FakeRecognition.last().final(['아메리카노 주세요', 0.9]);
  await tick(20);
  assert.equal(controller.listen(), false);
  assert.equal(FakeRecognition.instances.length, 1, '끝난 세션으로 마이크를 다시 열지 않음');
  assert.equal(controller.getSnapshot().error, 'session_expired');
  controller.setContext({ sessionId: 'session-2', screenId: 'menu' });
  assert.equal(controller.listen(), true);
  assert.equal(FakeRecognition.instances.length, 2);
  controller.dispose();
});

test('마이크가 무음으로 두 번 연달아 닫히면 음성 모드를 저절로 끈다', () => {
  const { controller } = setup([status('completed')]);
  controller.setEnabled(true);
  FakeRecognition.last().fail('no-speech');
  assert.deepEqual([controller.getSnapshot().enabled, controller.getSnapshot().autoOff], [true, null], '한 번은 그대로 둠');
  controller.listen();
  FakeRecognition.last().fail('no-speech');
  const snapshot = controller.getSnapshot();
  assert.deepEqual([snapshot.enabled, snapshot.phase, snapshot.autoOff], [false, 'idle', 'silence']);
  assert.equal(controller.listen(), false, '꺼진 뒤에는 마이크를 열지 않음');
});

test('말을 받으면 무음 횟수를 다시 센다', async () => {
  const { controller } = setup([status('completed')]);
  controller.setEnabled(true);
  FakeRecognition.last().fail('no-speech');
  controller.listen();
  FakeRecognition.last().final(['아이스 아메리카노 두 잔', 0.9]);
  await tick(20);
  controller.listen();
  FakeRecognition.last().fail('no-speech');
  assert.deepEqual([controller.getSnapshot().enabled, controller.getSnapshot().autoOff], [true, null]);
});

test('저절로 꺼진 뒤 다시 켜거나 세션이 바뀌면 꺼진 이유를 지운다', () => {
  const { controller } = setup([status('completed')], { autoOffSilences: 1 });
  controller.setEnabled(true);
  FakeRecognition.last().fail('no-speech');
  assert.equal(controller.getSnapshot().autoOff, 'silence');
  controller.setEnabled(true);
  assert.deepEqual([controller.getSnapshot().enabled, controller.getSnapshot().autoOff], [true, null]);
  FakeRecognition.last().fail('no-speech');
  controller.setContext({ sessionId: 'session-2', screenId: 'menu' });
  assert.equal(controller.getSnapshot().autoOff, null);
});

test('autoOffSilences가 0이면 무음으로 끄지 않는다', () => {
  const { controller } = setup([status('completed')], { autoOffSilences: 0 });
  controller.setEnabled(true);
  for (let i = 0; i < 3; i += 1) { FakeRecognition.last().fail('no-speech'); controller.listen(); }
  assert.equal(controller.getSnapshot().enabled, true);
  controller.dispose();
});

test('켜진 채 마이크도 처리도 없이 시간이 지나면 음성 모드를 저절로 끈다', async () => {
  // 다시 듣지 않는 결과(주변 대화로 무시됨) 뒤에 마이크도 처리도 없이 쉽니다. 주문이 진행된 결과(completed)는 다시 들으므로 쓰지 않습니다.
  const { controller } = setup([status('ignored')], { autoOffMs: 30 });
  controller.setEnabled(true);
  FakeRecognition.last().final(['아이스 아메리카노 두 잔', 0.9]);
  await tick(10);
  assert.equal(controller.getSnapshot().enabled, true, '결과 직후에는 켜져 있음');
  await tick(60);
  assert.deepEqual([controller.getSnapshot().enabled, controller.getSnapshot().autoOff], [false, 'idle']);
});

test('듣는 중이거나 대답을 다시 듣는 동안에는 시간 기준으로 끄지 않는다', async () => {
  const { controller } = setup([status('needs_clarification', { reply_text: '온도를 골라 주세요.' })], { autoOffMs: 30 });
  controller.setEnabled(true);
  await tick(60);
  assert.deepEqual([controller.getSnapshot().enabled, controller.getSnapshot().phase], [true, 'listening'], '첫 듣기 중');
  FakeRecognition.last().final(['카페라떼 하나요', 0.9]);
  await tick(60);
  assert.deepEqual([controller.getSnapshot().enabled, controller.getSnapshot().phase], [true, 'listening'], '질문 뒤 다시 듣는 중');
  controller.dispose();
});

test('다시 듣기를 시작하면 시간을 처음부터 다시 잰다', async () => {
  const { controller } = setup([status('completed')], { autoOffMs: 50, autoOffSilences: 0 });
  controller.setEnabled(true);
  FakeRecognition.last().fail('no-speech');
  await tick(30);
  controller.listen();
  FakeRecognition.last().fail('no-speech');
  await tick(30);
  assert.equal(controller.getSnapshot().enabled, true);
  await tick(50);
  assert.equal(controller.getSnapshot().enabled, false);
});

test('손님이 끄면 시간 기준 꺼짐 이유를 남기지 않는다', async () => {
  const { controller } = setup([status('completed')], { autoOffMs: 30 });
  controller.setEnabled(true);
  FakeRecognition.last().fail('no-speech');
  controller.setEnabled(false);
  await tick(60);
  assert.deepEqual([controller.getSnapshot().enabled, controller.getSnapshot().autoOff], [false, null]);
});

test('음성 API는 같은 출처 경로와 중복 방지 키로 요청하고 오류 형식을 ApiError로 넘긴다', async () => {
  const requests = [];
  const api = createVoiceApi('/backend/', async (url, init) => {
    requests.push({ url, ...init });
    return url.endsWith('/requests')
      ? Response.json({ request_id: 'vr_1', status: 'accepted', accepted_at: '2026-10-13T00:00:00Z' }, { status: 202 })
      : Response.json({ code: 'voice_request_not_found', detail: '음성 요청을 찾을 수 없습니다.' }, { status: 404 });
  });
  const body = { text: '아메리카노', alternatives: [], screen_id: 'menu' };
  assert.equal((await api.submit('s 1', body, 'key-1')).request_id, 'vr_1');
  assert.equal(requests[0].url, '/backend/api/v1/sessions/s%201/voice/requests');
  assert.deepEqual([requests[0].method, requests[0].headers['Idempotency-Key'], JSON.parse(requests[0].body)], ['POST', 'key-1', body]);
  await assert.rejects(api.get('s 1', 'vr/1'), error => error instanceof ApiError && error.status === 404 && error.body.code === 'voice_request_not_found');
  assert.equal(requests[1].url, '/backend/api/v1/sessions/s%201/voice/requests/vr%2F1');
  assert.throws(() => api.submit('', body, 'key'), /세션 ID/);
  assert.throws(() => api.submit('s', body, ' '), /중복 방지 키/);
});

test('부르는 쪽이 보내기 전에 읽어 화면에서 처리한 말(beforeSubmit false)은 서버에 보내지 않고, 그 밖의 말은 지금처럼 보낸다', async () => {
  const read = [];
  const { calls, controller } = setup([status('completed')], { beforeSubmit: text => { read.push(text); return text !== '주문 확인'; } });
  try {
    controller.setEnabled(true);
    FakeRecognition.last().final(['주문 확인', .9]); await tick();
    assert.deepEqual(calls, [], '화면이 처리한 말');
    assert.equal(controller.getSnapshot().phase, 'idle');
    assert.equal(controller.getSnapshot().enabled, true, '말로 주문은 그대로');
    controller.listen();
    FakeRecognition.last().final(['아메리카노 주세요', .9]); await tick();
    assert.deepEqual(calls.map(call => call.body.text), ['아메리카노 주세요']);
    assert.deepEqual(read, ['주문 확인', '아메리카노 주세요']);
  } finally { controller.dispose(); }
});

test('소리로 물은 질문(ask)의 대답은 받는 곳이 받아들인 말만 beforeSubmit이 읽고, 짧은 대답도 받는다', async () => {
  const read = [];
  const { calls, controller } = setup([status('completed')], { beforeSubmit: text => { read.push(text); return false; } });
  try {
    assert.equal(controller.ask('이대로 주문할까요?', text => text !== '아니요'), true);
    assert.equal(controller.getSnapshot().phase, 'listening', '읽는 장치가 없으면 바로 들음');
    FakeRecognition.last().final(['아니요', .9]); await tick();
    assert.deepEqual(read, [], '받는 곳이 받지 않은 말은 읽지 않음');
    controller.listen();
    FakeRecognition.last().final(['네', .9]); await tick();
    assert.deepEqual(read, ['네'], '대답을 기다릴 때는 한 글자도 받음');
    assert.deepEqual(calls, []);
  } finally { controller.dispose(); }
});

test('끝난 뒤 한 번 읽는 안내(announce)는 말로 주문을 끄고 마이크가 닫힌 뒤 읽으며, 다 읽어도 듣지 않는다', async () => {
  const speech = deferredSpeaker();
  const { controller, calls } = setup([], { recognition: deferredRecognition(), replySpeaker: speech.speak });
  try {
    controller.setEnabled(true);
    const microphone = FakeRecognition.last();
    assert.equal(controller.announce('주문이 끝났어요. 주문번호 DEMO-042'), true);
    assert.equal(controller.getSnapshot().enabled, false, '말로 주문을 끔');
    await tick();
    assert.equal(speech.replies.length, 0, '마이크가 실제로 닫히기 전에는 읽지 않음');
    microphone.finish(); await tick();
    assert.equal(speech.replies[0].text, '주문이 끝났어요. 주문번호 DEMO-042');
    speech.replies[0].finish(true); await tick(425);
    assert.equal(FakeRecognition.instances.length, 1, '읽은 뒤 마이크를 열지 않음');
    assert.equal(controller.getSnapshot().phase, 'idle');
    assert.deepEqual(calls, []);
  } finally { controller.dispose(); }
});

test('안내(announce)를 읽는 중 말로 주문을 켜거나 소리로 묻거나 세션이 바뀌면 그 안내를 멈춘다', async () => {
  for (const action of ['on', 'ask', 'session', 'dispose']) {
    const speech = deferredSpeaker();
    const { controller } = setup([], { replySpeaker: speech.speak });
    try {
      controller.announce('주문이 끝났어요. 주문번호 DEMO-042'); await tick();
      assert.equal(speech.replies.length, 1, action);
      if (action === 'on') controller.setEnabled(true);
      if (action === 'ask') controller.ask('말로 주문하시겠어요?', () => true);
      if (action === 'session') controller.setContext({ sessionId: 'session-2', screenId: 'menu' });
      if (action === 'dispose') controller.dispose();
      assert.equal(speech.replies[0].signal.aborted, true, action);
    } finally { controller.dispose(); }
  }
});

test('소리로 묻는 질문(ask)을 읽지 못하면(합성 없음·재생 실패·재생 오류) 마이크가 닫힌 것을 확인한 뒤 읽은 뒤처럼 대답을 듣는다', async () => {
  for (const failure of ['unplayed', 'rejected']) {
    const speaker = failure === 'unplayed' ? async () => false : async () => { throw new Error('speech failed'); };
    const { controller, calls } = setup([], { recognition: deferredRecognition(), replySpeaker: speaker });
    try {
      controller.setEnabled(true);
      const first = FakeRecognition.last();
      assert.equal(controller.ask('말로 주문하시겠어요?', () => false), true);
      await tick(425);
      assert.equal(FakeRecognition.instances.length, 1, `${failure}: 앞 마이크가 실제로 닫히기 전에는 듣지 않음`);
      first.finish(); await tick(425);
      assert.equal(controller.getSnapshot().phase, 'listening', failure);
      assert.equal(controller.getSnapshot().enabled, true, failure);
      assert.equal(FakeRecognition.instances.length, 2, failure);
      FakeRecognition.last().final(['네', .9]); await tick();
      assert.deepEqual(calls, [], `${failure}: 대답은 받는 곳(ask의 answer)이 먼저 읽음`);
    } finally { controller.dispose(); FakeRecognition.last().finish(); }
  }
});

test('서버 안내를 읽지 못한 때는 지금처럼 다시 듣지 않고 수동 재청취를 기다린다', async () => {
  const { controller } = setup([status('needs_confirmation', { reply_text: '아이스로 할까요?' })], { replySpeaker: async () => false });
  try {
    controller.setEnabled(true); FakeRecognition.last().final(['아메리카노', .9]); await tick(425);
    assert.equal(controller.getSnapshot().phase, 'idle');
    assert.equal(controller.getSnapshot().replyAudioError, true);
    assert.equal(FakeRecognition.instances.length, 1);
  } finally { controller.dispose(); }
});

test('화면이 처리하고 손님이 이어 말할 차례인 말(beforeSubmit이 listen)은 보내지 않고, 그 마이크가 실제로 닫힌 뒤 다시 듣는다', async () => {
  const { calls, controller } = setup([status('completed')], { recognition: deferredRecognition(), beforeSubmit: text => text === '메뉴 더 고를게요' ? 'listen' : true });
  try {
    controller.setEnabled(true);
    const first = FakeRecognition.last();
    first.final(['메뉴 더 고를게요', .9]); await tick();
    assert.equal(FakeRecognition.instances.length, 1, '앞 마이크가 닫히기 전에는 열지 않음');
    first.finish(); await tick();
    assert.equal(FakeRecognition.instances.length, 2);
    assert.equal(controller.getSnapshot().phase, 'listening');
    assert.deepEqual(calls, []);
  } finally { controller.dispose(); FakeRecognition.last().finish(); }
});

test('소리로 묻는 질문(ask)의 played는 끝까지 읽었을 때만 한 번 부르고, 읽지 못해 듣기만 할 때는 부르지 않는다', async () => {
  for (const [speaker, expected] of [[async () => true, 1], [async () => false, 0], [async () => { throw new Error('speech failed'); }, 0]]) {
    const { controller } = setup([], { replySpeaker: speaker });
    let played = 0;
    try {
      controller.ask('이대로 주문할까요?', () => true, () => { played++; });
      await tick(425);
      assert.equal(controller.getSnapshot().phase, 'listening');
      assert.equal(played, expected);
    } finally { controller.dispose(); }
  }
});

test('모드를 끌 때 settle이면 서버가 받은 요청의 결과를 기다려 onResult로만 넘기고(읽거나 다시 듣지 않음), 그냥 끄거나 세션이 바뀌면 버린다', async () => {
  for (const how of ['settle', 'plain', 'session']) {
    FakeRecognition.reset();
    let answer;
    const delivered = [], replies = [];
    const api = {
      async submit() { return { request_id: 'vr_1', status: 'accepted', accepted_at: '2026-12-01T00:00:00Z' }; },
      get: () => new Promise(resolve => { answer = resolve; }),
    };
    const controller = new VoiceController({ api, recognition: factory, pollIntervalMs: 1, autoOffMs: 0, createKey: () => 'k',
      onResult: result => delivered.push(result), replySpeaker: async text => { replies.push(text); return true; } });
    controller.setContext({ sessionId: 'session-1', screenId: 'menu' });
    try {
      controller.setEnabled(true);
      FakeRecognition.last().final(['아메리카노 하나 더', .9]); await tick();
      assert.equal(controller.getSnapshot().phase, 'processing', how);
      if (how === 'settle') controller.setEnabled(false, { settle: true });
      if (how === 'plain') controller.setEnabled(false);
      if (how === 'session') { controller.setEnabled(false, { settle: true }); controller.setContext({ sessionId: 'session-2', screenId: 'menu' }); }
      assert.equal(controller.getSnapshot().settling, how === 'settle', how);
      assert.equal(controller.getSnapshot().phase, 'idle', how);
      answer?.(status('completed', { actions: ['cart_updated'], reply_text: '담았어요.' })); await tick(20);
      assert.deepEqual(delivered.map(result => result.actions), how === 'settle' ? [['cart_updated']] : [], how);
      assert.equal(controller.getSnapshot().settling, false, how);
      assert.deepEqual(replies, [], `${how}: 읽지 않음`);
      assert.equal(controller.getSnapshot().enabled, false, how);
      assert.equal(FakeRecognition.instances.length, 1, `${how}: 다시 듣지 않음`);
    } finally { controller.dispose(); }
  }
});

test('결과를 기다리는 동안 다시 settle로 끄면(예: 마이크 버튼 뒤의 화면 읽기) 그 요청을 지켜 결과를 한 번 넘긴다', async () => {
  FakeRecognition.reset();
  let answer, aborted = false;
  const delivered = [];
  const api = {
    async submit() { return { request_id: 'vr_1', status: 'accepted', accepted_at: '2026-12-03T00:00:00Z' }; },
    get: (sessionId, requestId, signal) => new Promise(resolve => { answer = resolve; signal?.addEventListener('abort', () => { aborted = true; }); }),
  };
  const controller = new VoiceController({ api, recognition: factory, pollIntervalMs: 1, autoOffMs: 0,
    createKey: () => 'k', onResult: result => delivered.push(result) });
  controller.setContext({ sessionId: 'session-1', screenId: 'menu' });
  try {
    controller.setEnabled(true);
    FakeRecognition.last().final(['아메리카노 하나 더', .9]); await tick();
    assert.equal(controller.getSnapshot().phase, 'processing');
    controller.setEnabled(false, { settle: true });
    controller.setEnabled(false, { settle: true });
    assert.equal(controller.getSnapshot().settling, true);
    assert.equal(aborted, false, '요청을 끊지 않음');
    answer?.(status('completed', { actions: ['cart_updated'] }));
    await tick(20);
    assert.deepEqual(delivered.map(result => result.status), ['completed']);
    assert.equal(controller.getSnapshot().settling, false);
    assert.equal(controller.getSnapshot().enabled, false);
    assert.equal(FakeRecognition.instances.length, 1, '다시 듣지 않음');
  } finally { controller.dispose(); }
});

test('settle로 끈 요청은 서버가 그 요청이 어떻게 끝났는지 답할 때까지 settling으로 남는다: 답이 없거나 실패한 조회와 처리 중이라는 답으로는 끝나지 않고, 끝난 상태는 onResult로, 받지 않았거나 요청·세션이 없다는 답은 settling이 풀리기 전의 onSettledWithoutResult로 끝나며, 요청을 버리면 어느 쪽도 부르지 않는다', async () => {
  for (const how of ['unanswered-then-result', 'gone-request', 'gone-session', 'not-accepted', 'result', 'dropped-session', 'dropped-off']) {
    FakeRecognition.reset();
    const asked = [];                 // 아직 답하지 않은 상태 조회
    const delivered = [], ends = [];
    let refuse;
    const api = {
      // not-accepted: 접수 요청의 답이 말로 주문을 끈 뒤에 오고, 그 답이 서버의 거절입니다.
      submit: () => how === 'not-accepted' ? new Promise((resolve, reject) => { refuse = reject; })
        : Promise.resolve({ request_id: 'vr_1', status: 'accepted', accepted_at: '2026-12-04T00:00:00Z' }),
      get: () => new Promise((resolve, reject) => { asked.push({ resolve, reject }); }),
    };
    const controller = new VoiceController({ api, recognition: factory, pollIntervalMs: 1, autoOffMs: 0,
      createKey: () => 'k', onResult: result => delivered.push(result.status),
      onSettledWithoutResult: () => ends.push(controller.getSnapshot().settling) });
    controller.setContext({ sessionId: 'session-1', screenId: 'menu' });
    // 다음 상태 조회: 앞 조회가 끝난 뒤 같은 간격(pollIntervalMs)으로 다시 묻습니다.
    const next = async () => { await until(() => asked.length > 0, `${how}: 다시 물음`); assert.equal(asked.length, 1, how); return asked.shift(); };
    try {
      controller.setEnabled(true);
      FakeRecognition.last().final(['아메리카노 하나 더', .9]); await tick();
      controller.setEnabled(false, { settle: true });
      assert.equal(controller.getSnapshot().settling, true, how);
      if (how === 'unanswered-then-result') {
        // 답이 없는 조회(요청의 시간 제한 VOICE_REQUEST_TIMEOUT_MS으로 끊김), 연결 실패, 서버 오류, 처리 중이라는 답이 차례로 이어집니다.
        const unanswered = [
          request => request.reject(new DOMException('The operation timed out.', 'TimeoutError')),
          request => request.reject(new TypeError('Failed to fetch')),
          request => request.reject(new ApiError(503, { detail: 'unavailable' })),
          request => request.resolve(status('processing')),
          request => request.resolve(status('accepted')),
          request => request.reject(new DOMException('The operation timed out.', 'TimeoutError')),
        ];
        for (const answer of unanswered) {
          answer(await next());
          await tick(5);
          assert.deepEqual([controller.getSnapshot().settling, ends, delivered], [true, [], []], `${how}: 끝이 아님`);
        }
        (await next()).resolve(status('completed', { actions: ['cart_updated'] }));
      }
      if (how === 'gone-request') (await next()).reject(new ApiError(404, { code: 'voice_request_not_found', detail: '음성 요청을 찾을 수 없습니다.' }));
      if (how === 'gone-session') (await next()).reject(new ApiError(404, { code: 'session_not_found', detail: '세션을 찾을 수 없습니다.' }));
      if (how === 'not-accepted') refuse(new ApiError(409, { code: 'request_in_progress', detail: '이전 음성 요청을 처리하고 있습니다.' }));
      if (how === 'result') (await next()).resolve(status('completed', { actions: ['cart_updated'] }));
      if (how === 'dropped-session') controller.setContext({ sessionId: 'session-2', screenId: 'menu' });
      if (how === 'dropped-off') controller.setEnabled(false);
      await tick(20);
      const withoutResult = ['gone-request', 'gone-session', 'not-accepted'].includes(how);
      assert.deepEqual(ends, withoutResult ? [true] : [], `${how}: settling이 풀리기 전에 한 번`);
      assert.deepEqual(delivered, ['unanswered-then-result', 'result'].includes(how) ? ['completed'] : [], how);
      assert.equal(controller.getSnapshot().settling, false, how);
      if (how.startsWith('dropped')) {
        // 버린 요청의 늦은 답은 넘기지 않고, 더 묻지도 않습니다.
        asked.shift()?.resolve(status('completed', { actions: ['cart_updated'] }));
        await tick(20);
        assert.deepEqual([delivered, ends, asked.length], [[], [], 0], how);
      }
    } finally { controller.dispose(); }
  }
});

test('접수 요청에 답이 없으면 같은 키로 다시 보내고, 서버가 받은 뒤에도 끝났다는 답이 올 때까지 처리 중으로 둔다(말로 주문이 켜진 채)', async () => {
  FakeRecognition.reset();
  const submits = [], delivered = [];
  let keys = 0, gets = 0, server = 'no-answer';
  const api = {
    submit: (sessionId, body, key) => {
      submits.push([key, body.text]);
      return server === 'no-answer' ? Promise.reject(new TypeError('Failed to fetch'))
        : Promise.resolve({ request_id: 'vr_1', status: 'accepted', accepted_at: '2026-12-04T00:00:00Z' });
    },
    get: () => {
      gets += 1;
      return server === 'done' ? Promise.resolve(status('completed', { actions: ['cart_updated'] }))
        : server === 'processing' ? Promise.resolve(status('processing'))
        : Promise.reject(new DOMException('The operation timed out.', 'TimeoutError'));
    },
  };
  const controller = new VoiceController({ api, recognition: factory, pollIntervalMs: 1, autoOffMs: 0,
    createKey: () => `key-${++keys}`, onResult: result => delivered.push(result.status) });
  controller.setContext({ sessionId: 'session-1', screenId: 'menu' });
  const unresolved = label => assert.deepEqual([controller.getSnapshot().phase, controller.getSnapshot().error, delivered], ['processing', null, []], label);
  try {
    controller.setEnabled(true);
    FakeRecognition.last().final(['아메리카노 하나 더', .9]);
    await until(() => submits.length >= 3, '답이 없던 접수 요청을 다시 보냄');
    unresolved('접수 요청에 답이 없는 동안');
    assert.deepEqual([...new Set(submits.map(([key]) => key))], ['key-1'], '말 하나에 키 하나: 다시 보낼 때도 같은 키');
    assert.deepEqual([...new Set(submits.map(([, text]) => text))], ['아메리카노 하나 더']);
    assert.equal(gets, 0, '받았다는 답 전에는 상태를 물을 요청 ID가 없음');
    server = 'accepted';                 // 접수 응답은 오고, 상태 조회는 답이 없습니다
    await until(() => gets >= 3, '답이 없던 상태 조회를 다시 보냄');
    const sent = submits.length;
    unresolved('상태 조회에 답이 없는 동안');
    server = 'processing';
    const before = gets;
    await until(() => gets >= before + 3, '처리 중이라는 답 뒤에도 다시 물음');
    unresolved('서버가 처리 중이라고 답하는 동안');
    assert.equal(submits.length, sent, '받았다는 답 뒤에는 접수 요청을 다시 보내지 않음');
    assert.equal(FakeRecognition.instances.length, 1, '끝나기 전에는 다시 듣지 않음');
    server = 'done';
    await until(() => delivered.length > 0, '끝났다는 답이 오면 그 결과로 끝남');
    assert.deepEqual(delivered, ['completed']);
    assert.notEqual(controller.getSnapshot().phase, 'processing');
  } finally { controller.dispose(); }
});

// 음성 API(createVoiceApi)는 그대로 쓰고 HTTP 응답만 모의합니다(프론트 리뷰의 재현 방식). post(n)·get(n)은 n번째(0부터) 접수 요청·상태 조회에
// 돌려줄 Response입니다. 접수 요청은 보낸 키와 본문을 적고, 결과와 결과 없는 끝은 그때의 settling과 함께 적습니다.
function mockedHttp(post, get) {
  FakeRecognition.reset();
  const posts = [], gets = [], delivered = [], ends = [];
  let keys = 0;
  const fetcher = async (url, init) => {
    if (init.method === 'POST') { posts.push({ key: init.headers['Idempotency-Key'], body: init.body }); return post(posts.length - 1); }
    gets.push(url);
    return get(gets.length - 1);
  };
  const controller = new VoiceController({ api: createVoiceApi('/backend', fetcher), recognition: factory, pollIntervalMs: 1, autoOffMs: 0,
    createKey: () => `key-${++keys}`, onResult: result => delivered.push([result.status, controller.getSnapshot().settling]),
    onSettledWithoutResult: () => ends.push(controller.getSnapshot().settling) });
  controller.setContext({ sessionId: 'session-1', screenId: 'menu' });
  return { controller, posts, gets, delivered, ends };
}
const json = (code, body) => () => Response.json(body, { status: code });
const page = (code, text) => () => new Response(`<html><head><title>${code} ${text}</title></head><body><center><h1>${code} ${text}</h1></center><hr><center>nginx</center></body></html>`,
  { status: code, headers: { 'Content-Type': 'text/html' } });
const accepted = json(202, { request_id: 'vr_1', status: 'accepted', accepted_at: '2026-12-04T00:00:00Z' });

// 첫 접수 요청이 서버에 가 있는 동안 how가 'settle'이면 말로 주문을 끄고(setEnabled(false, { settle: true })), 'on'이면 켠 채 둡니다. 그 뒤 접수
// 요청에 unknown이 답하는 동안 잠금이 이어지고 같은 키와 본문으로 다시 보내는지 보고, 접수(202)와 처리 중·완료를 답해 결과가 넘어가는지 봅니다.
// settle로 끈 뒤에는 그 결과를 settling이 풀리기 전에 넘기고, 켜진 채에는 결과를 넘긴 뒤 처리 중이 아닙니다.
async function unknownThenAccepted(unknown, how, label) {
  let release, server = 'unknown';
  const held = new Promise(resolve => { release = resolve; });
  const { controller, posts, gets, delivered, ends } = mockedHttp(
    async n => { if (n === 0) await held; return server === 'unknown' ? unknown() : accepted(); },
    n => (n === 0 ? json(200, status('processing')) : json(200, status('completed', { actions: ['cart_updated'] })))());
  try {
    controller.setEnabled(true);
    FakeRecognition.last().final(['아메리카노 하나 더', .9]);
    await until(() => posts.length === 1, `${label}: 접수 요청을 보냄`);
    if (how === 'settle') controller.setEnabled(false, { settle: true });
    release();
    await until(() => posts.length >= 4, `${label}: 받았는지 알 수 없는 접수 요청을 다시 보냄`);
    const snapshot = controller.getSnapshot();
    if (how === 'settle') assert.deepEqual([snapshot.enabled, snapshot.settling], [false, true], `${label}: settling이 이어짐`);
    else assert.deepEqual([snapshot.phase, snapshot.error], ['processing', null], `${label}: 처리 중으로 남음`);
    assert.deepEqual([ends, delivered], [[], []], `${label}: 결과 없이 끝내지 않음(onSettledWithoutResult를 부르지 않음)`);
    assert.equal(gets.length, 0, `${label}: 요청 ID가 없으니 상태를 묻지 않음`);
    assert.deepEqual([...new Set(posts.map(post => post.key))], ['key-1'], `${label}: 다시 보낼 때도 같은 키`);
    assert.deepEqual([...new Set(posts.map(post => post.body))], [posts[0].body], `${label}: 같은 본문`);
    assert.equal(JSON.parse(posts[0].body).text, '아메리카노 하나 더', label);
    assert.equal(FakeRecognition.instances.length, 1, `${label}: 끝나기 전에는 다시 듣지 않음`);
    server = 'accepted';
    await until(() => delivered.length > 0, `${label}: 접수된 뒤 상태를 따라가 결과를 넘김`);
    assert.deepEqual(delivered, [['completed', how === 'settle']],
      how === 'settle' ? `${label}: 완료를 settling이 풀리기 전에 넘김` : `${label}: 완료를 넘김(켜진 채에는 settling이 없음)`);
    assert.deepEqual(ends, [], label);
    assert.deepEqual(gets.map(url => url.endsWith('/voice/requests/vr_1')), [true, true], `${label}: 처리 중이라는 답 뒤에 한 번 더 물음`);
    if (how === 'settle') assert.equal(controller.getSnapshot().settling, false, `${label}: 결과를 넘긴 뒤 settling이 풀림`);
    else assert.notEqual(controller.getSnapshot().phase, 'processing', `${label}: 결과를 넘긴 뒤 처리 중이 아님`);
  } finally { controller.dispose(); }
}

test('프론트 리뷰의 재현: 첫 접수 요청에 프록시가 502·503·504(HTML)로 답하면 받았는지 알 수 없으므로 같은 키와 본문으로 다시 보내고, 서버가 접수와 결과를 답할 때까지 잠금(settle로 끈 뒤의 settling, 켜진 채의 처리 중)을 이어 가며, settle로 끈 뒤에는 완료를 settling이 풀리기 전에 넘긴다', async () => {
  for (const [code, text] of [[502, 'Bad Gateway'], [503, 'Service Temporarily Unavailable'], [504, 'Gateway Time-out']]) {
    for (const how of ['settle', 'on']) await unknownThenAccepted(page(code, text), how, `${code} ${how}`);
  }
});

test('접수 요청에 계약 밖의 답(5xx, 계약의 다섯 거절이 아닌 4xx, 접수 응답이 아닌 2xx, 따라가지 않은 3xx, 답 없음)이 오면 받았는지 알 수 없으므로 거절로 보지 않고 같은 키로 다시 보내며, 요청 ID 없이 상태를 묻지 않는다', async () => {
  const unknown = {
    '503 JSON code': json(503, { code: 'service_unavailable', detail: '일시적인 서비스 불가' }),
    '503 계약의 code': json(503, { code: 'request_in_progress', detail: '이전 음성 요청을 처리하고 있습니다.' }),
    '500 text': () => new Response('Internal Server Error', { status: 500, headers: { 'Content-Type': 'text/plain' } }),
    '404 HTML': page(404, 'Not Found'),
    '404 JSON detail': json(404, { detail: 'Not Found' }),
    '413 HTML': page(413, 'Request Entity Too Large'),
    '410 JSON detail': json(410, { detail: 'gone' }),
    '409 JSON detail': json(409, { detail: 'Conflict' }),
    // FastAPI의 기본 형식: 요청 검증 오류(422)와 본문을 해석하지 못한 요청(400)입니다.
    '422 FastAPI 기본 형식': json(422, { detail: [{ type: 'missing', loc: ['body', 'text'], msg: 'Field required', input: null }] }),
    '400 FastAPI 본문 해석 실패': json(400, { detail: 'There was an error parsing the body' }),
    // code가 있어도 계약의 다섯 거절이 아니면(HTTP 상태 코드와 code가 함께 맞지 않으면) 받았는지 알 수 없는 답입니다.
    '409 JSON 다른 code': json(409, { code: 'cart_version_conflict', detail: '장바구니가 변경되었습니다.' }),
    '410 JSON 다른 code': json(410, { code: 'gone', detail: 'gone' }),
    '429 JSON code': json(429, { code: 'too_many_requests', detail: '요청이 너무 많습니다.' }),
    '400 JSON invalid_request': json(400, { code: 'invalid_request', detail: '요청 형식이 올바르지 않습니다.' }),
    '401 JSON code': json(401, { code: 'unauthorized', detail: '인증이 필요합니다.' }),
    '접수 요청의 404 voice_request_not_found': json(404, { code: 'voice_request_not_found', detail: '음성 요청을 찾을 수 없습니다.' }),
    '202 {}': json(202, {}),
    '200 null': json(200, null),
    '202 request_id null': json(202, { request_id: null, status: 'accepted' }),
    '202 request_id 빈 문자열': json(202, { request_id: '', status: 'accepted' }),
    '202 request_id 공백': json(202, { request_id: '  ', status: 'accepted' }),
    '200 HTML': () => new Response('<html><body>ok</body></html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
    '302 따라가지 않은 이동': () => new Response('', { status: 302 }),
    '연결 실패': () => Promise.reject(new TypeError('Failed to fetch')),
  };
  for (const [kind, answer] of Object.entries(unknown)) {
    for (const how of ['settle', 'on']) await unknownThenAccepted(answer, how, `${kind} ${how}`);
  }
});

test('접수 요청을 backend가 계약의 오류 형식으로 거절하면(404 session_not_found, 409 request_in_progress·idempotency_key_reused, 422 invalid_request) 다시 보내지 않고 request_failed로, 410 session_expired는 session_expired로 바로 끝내며, settle로 끈 뒤이면 settling이 풀리기 전에 onSettledWithoutResult를 한 번 부른다', async () => {
  const refusals = [
    [404, 'session_not_found', '세션을 찾을 수 없습니다.', 'request_failed'],
    [409, 'request_in_progress', '이전 음성 요청을 처리하고 있습니다.', 'request_failed'],
    [409, 'idempotency_key_reused', '같은 키로 다른 요청을 보냈습니다.', 'request_failed'],
    [422, 'invalid_request', '요청 형식이 올바르지 않습니다.', 'request_failed'],
    [410, 'session_expired', '새 이용 세션을 시작해 주세요.', 'session_expired'],
  ];
  // before: 거절 전에 받았는지 알 수 없는 답(502)이 몇 번 왔는지입니다. 다시 보낸 접수 요청을 거절해도 같습니다.
  for (const [before, [code, name, detail, outcome]] of [...refusals.map(refusal => [0, refusal]), [2, refusals[1]]]) {
    for (const how of ['settle', 'on']) {
      const label = `${before}번 502 뒤 ${code} ${name} ${how}`;
      let release;
      const held = new Promise(resolve => { release = resolve; });
      const { controller, posts, gets, delivered, ends } = mockedHttp(
        async n => { if (n === 0) await held; return (n < before ? page(502, 'Bad Gateway') : json(code, { code: name, detail }))(); },
        () => { throw new Error('상태를 묻지 않아야 함'); });
      try {
        controller.setEnabled(true);
        FakeRecognition.last().final(['아메리카노 하나 더', .9]);
        await until(() => posts.length === 1, `${label}: 접수 요청을 보냄`);
        if (how === 'settle') controller.setEnabled(false, { settle: true });
        release();
        if (how === 'settle') await until(() => ends.length > 0, `${label}: 결과 없이 끝남`);
        else await until(() => controller.getSnapshot().phase !== 'processing', `${label}: 끝남`);
        await tick(20);
        assert.equal(posts.length, before + 1, `${label}: 거절 뒤에는 다시 보내지 않음`);
        assert.deepEqual([gets.length, delivered], [0, []], label);
        if (how === 'settle') {
          assert.deepEqual([ends, controller.getSnapshot().settling], [[true], false], `${label}: settling이 풀리기 전에 한 번`);
          // 끝난 세션의 거절이면 다시 켜도 듣지 않습니다.
          assert.equal(controller.setEnabled(true), outcome === 'request_failed', label);
          assert.equal(controller.getSnapshot().error, outcome === 'session_expired' ? 'session_expired' : null, label);
        } else {
          assert.deepEqual([controller.getSnapshot().phase, controller.getSnapshot().error], ['idle', outcome], label);
          assert.equal(FakeRecognition.instances.length, 1, `${label}: 다시 듣지 않음`);
        }
      } finally { controller.dispose(); }
    }
  }
});

// 접수(202)된 뒤 상태 조회에 unknown이 답하는 동안 잠금이 이어지고 다시 묻는지 보고, 그 요청의 계약 상태 객체로 완료를 답하면 그 결과로 끝나는지
// 봅니다. how와 결과를 넘기는 때는 unknownThenAccepted와 같습니다.
async function statusUnknownThenSettled(unknown, how, label) {
  let release, server = 'unknown';
  const held = new Promise(resolve => { release = resolve; });
  const { controller, posts, gets, delivered, ends } = mockedHttp(
    async n => { if (n === 0) await held; return accepted(); },
    () => (server === 'unknown' ? unknown : json(200, status('completed', { actions: ['cart_updated'] })))());
  try {
    controller.setEnabled(true);
    FakeRecognition.last().final(['아메리카노 하나 더', .9]);
    await until(() => posts.length === 1, `${label}: 접수 요청을 보냄`);
    if (how === 'settle') controller.setEnabled(false, { settle: true });
    release();
    await until(() => gets.length >= 3, `${label}: 계약 밖의 답 뒤에 상태를 다시 물음`);
    const snapshot = controller.getSnapshot();
    if (how === 'settle') assert.deepEqual([snapshot.enabled, snapshot.settling], [false, true], `${label}: settling이 이어짐`);
    else assert.deepEqual([snapshot.phase, snapshot.error], ['processing', null], `${label}: 처리 중으로 남음`);
    assert.deepEqual([ends, delivered], [[], []], `${label}: 결과로도 결과 없이도 끝내지 않음(onSettledWithoutResult를 부르지 않음)`);
    assert.equal(posts.length, 1, `${label}: 접수된 뒤에는 접수 요청을 다시 보내지 않음`);
    assert.equal(FakeRecognition.instances.length, 1, `${label}: 끝나기 전에는 다시 듣지 않음`);
    server = 'contract';
    await until(() => delivered.length > 0, `${label}: 그 요청의 계약 상태 객체로 끝남`);
    assert.deepEqual(delivered, [['completed', how === 'settle']],
      how === 'settle' ? `${label}: 완료를 settling이 풀리기 전에 넘김` : `${label}: 완료를 넘김(켜진 채에는 settling이 없음)`);
    assert.deepEqual(ends, [], label);
    if (how === 'settle') assert.equal(controller.getSnapshot().settling, false, `${label}: 결과를 넘긴 뒤 settling이 풀림`);
    else assert.notEqual(controller.getSnapshot().phase, 'processing', `${label}: 결과를 넘긴 뒤 처리 중이 아님`);
  } finally { controller.dispose(); }
}

test('상태 조회의 2xx가 조회한 요청의 계약 상태 객체가 아니거나(actions가 없는 completed, 다른 요청의 상태 객체 등) 계약 밖의 오류 응답(410, 계약의 code가 없는 404, 5xx)이면 끝으로 보지 않고 잠금(settle로 끈 뒤의 settling, 켜진 채의 처리 중)을 이어 가며 다시 묻고, 조회한 요청의 계약 상태 객체로 완료를 답하면 그 결과로 끝난다', async () => {
  const without = (field, answer = status('completed', { actions: ['cart_updated'] })) => { delete answer[field]; return answer; };
  const unknown = {
    'actions 없는 completed': json(200, without('actions')),
    'actions가 null인 failed': json(200, status('failed', { actions: null })),
    'actions에 문자열이 아닌 값': json(200, status('completed', { actions: [1] })),
    'tool_calls 없는 needs_confirmation': json(200, without('tool_calls', status('needs_confirmation', { reply_text: '담을까요?' }))),
    'tool_calls가 null': json(200, status('completed', { tool_calls: null })),
    'reply_text가 숫자': json(200, status('completed', { reply_text: 3 })),
    'reply_text 없음': json(200, without('reply_text')),
    'error가 문자열': json(200, status('failed', { error: 'ai_unavailable' })),
    'error가 배열': json(200, status('failed', { error: [] })),
    'error 없음': json(200, without('error')),
    'request_id 없음': json(200, without('request_id')),
    // 조회한 요청(vr_1)이 아닌 요청의 상태 객체입니다.
    '다른 요청의 상태 객체': json(200, status('completed', { request_id: 'vr_OTHER', actions: ['cart_updated'] })),
    '모르는 status': json(200, status('done')),
    '200 null': json(200, null),
    '200 HTML': () => new Response('<html><body>ok</body></html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
    // 계약은 상태 조회에 410을 정하지 않습니다(session_expired는 접수 요청에서만 읽음).
    '상태 조회의 410 session_expired': json(410, { code: 'session_expired', detail: '새 이용 세션을 시작해 주세요.' }),
    // 계약이 상태 조회에 정한 오류는 404 voice_request_not_found·session_not_found뿐입니다. 프록시나 프레임워크의 404,
    // 다른 code의 404, 다른 HTTP 상태 코드에 실린 그 code, 5xx는 끝이 아닙니다.
    '상태 조회의 502 HTML': page(502, 'Bad Gateway'),
    '상태 조회의 404 HTML': page(404, 'Not Found'),
    '상태 조회의 404 JSON detail': json(404, { detail: 'Not Found' }),
    '상태 조회의 404 다른 code': json(404, { code: 'product_not_found', detail: '상품을 찾을 수 없습니다.' }),
    '상태 조회의 500 voice_request_not_found': json(500, { code: 'voice_request_not_found', detail: '음성 요청을 찾을 수 없습니다.' }),
  };
  for (const [kind, answer] of Object.entries(unknown)) {
    for (const how of ['settle', 'on']) await statusUnknownThenSettled(answer, how, `${kind} ${how}`);
  }
});

test('소리로 물은 질문을 중단한 뒤 "마지막 안내 다시 듣기"로 끝까지 읽으면 played를 부르고, 다른 안내를 다시 읽으면 부르지 않는다', async () => {
  const speech = deferredSpeaker();
  const { controller } = setup([status('needs_clarification', { reply_text: '어떤 메뉴를 주문할까요?' })], { replySpeaker: speech.speak });
  let played = 0;
  try {
    controller.ask('담은 메뉴 1개, 총 주문 금액 3,500원이에요. 이대로 주문할까요?', () => true, () => { played++; });
    await tick();
    controller.stopReply(); await tick();
    assert.equal(played, 0, '중단한 질문');
    assert.equal(controller.replayReply(), true); await tick();
    speech.replies.at(-1).finish(true); await tick();
    assert.equal(played, 1, '같은 질문을 끝까지 다시 읽음');
    // 서버 안내가 마지막 안내가 되면, 그것을 다시 읽어도 부르지 않습니다.
    controller.listen(); FakeRecognition.last().final(['아메리카노', .9]); await tick();
    speech.replies.at(-1).finish(true); await tick(425);
    controller.stopReply(); FakeRecognition.last().stop(); await tick();
    assert.equal(controller.replayReply(), true); await tick();
    speech.replies.at(-1).finish(true); await tick();
    assert.equal(speech.replies.at(-1).text, '어떤 메뉴를 주문할까요?');
    assert.equal(played, 1);
  } finally { controller.dispose(); }
});

test('주문이 진행된 결과(completed) 뒤에는 서버 안내나 화면의 확인 문장을 읽고, 다 읽은 뒤 다시 들으며, 같은 확인이 이어져도 다시 듣는다', async () => {
  const spoken = [];
  const { controller, calls } = setup([
    status('completed', { actions: ['cart_updated'], tool_calls: [addAmericano] }),
    status('completed', { actions: ['cart_updated'], tool_calls: [addAmericano] }),
    status('completed', { actions: ['cart_updated'], reply_text: '아이스 아메리카노를 담았어요.' }),
  ], { recognition: deferredRecognition(), replySpeaker: async text => { spoken.push(text); return true; },
    completedReply: result => result.actions.includes('cart_updated') ? '음성 주문을 장바구니에 반영했어요.' : '말씀을 확인했어요.' });
  try {
    controller.setEnabled(true);
    for (const [index, said] of ['아이스 아메리카노 한 잔 주세요', '라떼 하나 더', '아메리카노 하나 더'].entries()) {
      const microphone = FakeRecognition.last();
      microphone.final([said, .9]); await tick(20);
      assert.equal(spoken.length, index, '마이크가 실제로 닫히기 전에는 읽지 않음');
      microphone.finish(); await tick(425);
      assert.equal(controller.getSnapshot().phase, 'listening', `${said}: 다 읽은 뒤 다시 들음`);
      assert.equal(FakeRecognition.instances.length, index + 2);
    }
    assert.deepEqual(spoken, ['음성 주문을 장바구니에 반영했어요.', '음성 주문을 장바구니에 반영했어요.', '아이스 아메리카노를 담았어요.'],
      '안내가 없으면 화면의 확인 문장, 있으면 그 안내');
    assert.equal(calls.length, 3);
  } finally { controller.dispose(); FakeRecognition.last().finish(); }
});

// 결과를 손으로 내주는 음성 API입니다. 요청이 처리 중인 동안의 화면 동작(주문 확인으로 가기, "네")을 시험합니다.
function heldRequests(options = {}) {
  FakeRecognition.reset();
  const answers = [], delivered = [], spoken = [], read = [], calls = [], events = [];
  const api = {
    async submit(sessionId, body) { calls.push(body.text); return { request_id: `vr_${calls.length}`, status: 'accepted', accepted_at: '2026-12-02T00:00:00Z' }; },
    get: () => new Promise((resolve, reject) => { answers.push({ resolve, reject }); }),
  };
  const controller = new VoiceController({ api, recognition: factory, pollIntervalMs: 1, autoOffMs: 0, createKey: () => `key-${calls.length}`,
    onResult: result => { delivered.push(result); events.push(`result:${result.status}`); },
    replySpeaker: async text => { spoken.push(text); events.push(`speak:${text}`); return true; },
    // 주문 화면처럼 "네"는 화면이 받고(주문하기) 서버에 보내지 않습니다.
    beforeSubmit: text => { read.push(text); return text !== '네'; },
    completedReply: result => result.actions.includes('cart_updated') ? '음성 주문을 장바구니에 반영했어요.' : '말씀을 확인했어요.', ...options });
  controller.setContext({ sessionId: 'session-1', screenId: 'menu' });
  return { controller, answers, delivered, spoken, read, calls, events };
}

test('처리 중에 주문 확인으로 가면(afterRequest) 그 요청을 버리지 않고 결과를 넘기고 안내를 읽은 뒤에 묻고, 그동안 "네"는 듣지도 받지도 않는다', async () => {
  const question = '담은 메뉴 2개, 총 주문 금액 9,000원이에요. 이대로 주문할까요?';
  const { controller, answers, delivered, spoken, read, calls, events } = heldRequests();
  let played = 0;
  try {
    controller.setEnabled(true);
    FakeRecognition.last().final(['아메리카노 하나 더', .9]); await tick();
    assert.equal(controller.getSnapshot().phase, 'processing');
    // 주문 확인 화면의 질문: 처리 중인 요청 뒤로 미룹니다.
    controller.afterRequest(() => { events.push('ask'); controller.ask(question, () => true, () => { played++; }); });
    await tick(20);
    assert.deepEqual(events, [], '요청이 끝나기 전에는 묻지 않음');
    assert.equal(controller.getSnapshot().phase, 'processing', '요청을 버리지 않음(주문 화면은 이 동안 [주문하기]를 막음)');
    assert.equal(controller.listen(), false, '처리 중에는 마이크를 열지 않음');
    FakeRecognition.last().final(['네', .9]); await tick();
    assert.deepEqual(read, ['아메리카노 하나 더'], '처리 중의 "네"는 화면(beforeSubmit)에 오지 않음');
    assert.equal(FakeRecognition.instances.length, 1);
    answers.at(-1).resolve(status('completed', { actions: ['cart_updated'] })); await tick(20);
    assert.deepEqual(delivered.map(result => result.actions), [['cart_updated']], '결과는 지금처럼 넘김(장바구니 반영)');
    await tick(425); await tick(425);
    assert.deepEqual(events, ['result:completed', 'speak:음성 주문을 장바구니에 반영했어요.', 'ask', `speak:${question}`], '결과, 그 안내, 그다음 질문');
    assert.equal(played, 1);
    assert.equal(controller.getSnapshot().phase, 'listening', '질문을 다 읽은 뒤 대답을 들음');
    FakeRecognition.last().final(['네', .9]); await tick();
    assert.deepEqual(read, ['아메리카노 하나 더', '네'], '질문을 읽은 뒤의 "네"는 화면이 받음');
    assert.deepEqual(calls, ['아메리카노 하나 더']);
    assert.deepEqual(spoken, ['음성 주문을 장바구니에 반영했어요.', question]);
  } finally { controller.dispose(); }
});

test('afterRequest는 처리 중인 요청이 없으면 바로 부르고, 결과가 손님에게 묻거나 요청이 버려지거나 거두거나 실패로 끝나면 부르지 않으며, 서버가 끝났다고 답하지 않는 동안에는 기다린다', async () => {
  for (const how of ['idle', 'asks', 'off', 'session', 'cancel', 'ignored', 'failed', 'request_failed', 'unresolved']) {
    // 끝났다고 답하지 않는 서버: 상태 조회가 계속 처리 중이라고 답합니다. 시간으로 끝내지 않으므로 그 요청은 처리 중으로 남습니다.
    const slow = { api: { submit: async () => ({ request_id: 'vr_slow', status: 'accepted', accepted_at: '2026-12-02T00:00:00Z' }), get: async () => status('processing') } };
    const { controller, answers, delivered, events } = heldRequests(how === 'unresolved' ? slow : {});
    let runs = 0;
    try {
      controller.setEnabled(true);
      if (how === 'idle') {
        controller.afterRequest(() => { runs++; });
        assert.equal(runs, 1, how);
        continue;
      }
      FakeRecognition.last().final(['아메리카노 주세요', .9]);
      const cancel = controller.afterRequest(() => { runs++; });
      if (how === 'off') controller.setEnabled(false);
      if (how === 'session') controller.setContext({ sessionId: 'session-2', screenId: 'menu' });
      if (how === 'cancel') cancel();
      await tick();
      assert.equal(runs, 0, `${how}: 요청이 끝나기 전에는 부르지 않음`);
      // 요청 실패: 서버가 그 요청이 없다고 답합니다(끝이 정해진 답).
      if (how === 'request_failed') answers.at(-1).reject(new ApiError(404, { code: 'voice_request_not_found', detail: '음성 요청을 찾을 수 없습니다.' }));
      else if (how === 'asks') answers.at(-1).resolve(status('needs_confirmation', { reply_text: '아이스 아메리카노 담을까요?' }));
      else if (how === 'ignored') answers.at(-1).resolve(status('ignored'));
      else if (how === 'failed') answers.at(-1).resolve(status('failed', { reply_text: '다시 말씀해 주세요.' }));
      else if (how !== 'unresolved') answers.at(-1).resolve(status('completed', { actions: ['cart_updated'] }));
      await tick(40); await tick(425);
      assert.equal(runs, how === 'ignored' ? 1 : 0, how);
      if (['failed', 'request_failed'].includes(how)) {
        // 실패 안내는 지금처럼 남고(질문이 덮지 않음), 다시 듣지 않습니다.
        const snapshot = controller.getSnapshot();
        assert.deepEqual([snapshot.error, snapshot.phase], ['request_failed', 'idle'], how);
        assert.equal(snapshot.failureReplyText, how === 'failed' ? '다시 말씀해 주세요.' : null, how);
        assert.equal(FakeRecognition.instances.length, 1, `${how}: 다시 듣지 않음`);
      }
      if (how === 'unresolved') {
        const snapshot = controller.getSnapshot();
        assert.deepEqual([snapshot.error, snapshot.phase], [null, 'processing'], '끝났다고 답하지 않는 동안에는 처리 중으로 남고 묻지 않음');
        assert.equal(FakeRecognition.instances.length, 1, `${how}: 다시 듣지 않음`);
      }
      if (how === 'asks') {
        assert.deepEqual(events.slice(0, 2), ['result:needs_confirmation', 'speak:아이스 아메리카노 담을까요?'], '서버의 질문은 지금처럼 읽음');
        assert.equal(controller.getSnapshot().phase, 'listening', '그 질문의 대답을 들음');
      }
      if (how === 'cancel') assert.deepEqual(delivered.map(result => result.status), ['completed'], '거둬도 요청의 결과는 그대로 넘김');
    } finally { controller.dispose(); }
  }
});
