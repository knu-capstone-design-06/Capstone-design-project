// Vite와 외부 Playwright로 주문 화면의 음성 연결을 확인합니다. 실제 마이크·백엔드는 사용하지 않습니다.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { bootstrap, cartResponse, iced, installOrderResponses, mutation, orderResponse } from './orderApiFixture.mjs';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
const url = process.env.ORDER_BROWSER_URL ?? 'http://127.0.0.1:5173';
const channel = process.env.PLAYWRIGHT_CHANNEL ?? 'msedge';
async function screenshot(page, name, clipHeight = null) {
  if (!process.env.VOICE_SCREENSHOT_DIR) return;
  await mkdir(process.env.VOICE_SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: join(process.env.VOICE_SCREENSHOT_DIR, `${name}.png`),
    ...(clipHeight ? { clip: { x: 0, y: 0, width: 1080, height: clipHeight } } : {}) });
}

async function open(steps, pageUrl = url, manualSpeech = false, hasTouch = false) {
  const browser = await chromium.launch({ headless: true, ...(channel === 'default' ? {} : { channel }) });
  const page = await browser.newPage({ viewport: { width: 1080, height: 1920 }, hasTouch });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(manual => {
    let active = null;
    const speech = window.ttsFakes = { utterances: [], playing: null, cancelled: 0, overlaps: [], endedAt: 0, tailUntil: 0,
      finish(tailMs = 0) {
        const current = this.playing;
        this.endedAt = performance.now();
        this.tailUntil = this.endedAt + tailMs;
        this.playing = null;
        current?.onend?.();
      },
    };
    window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
    Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: {
      getVoices: () => [{ lang: 'ko-KR', localService: true }],
      cancel() { speech.cancelled++; speech.playing = null; },
      speak(utterance) {
        if (active) speech.overlaps.push('마이크 종료 전 안내 시작');
        speech.utterances.push(utterance); speech.playing = utterance;
        if (!manual) setTimeout(() => { if (speech.playing === utterance) speech.finish(); }, 20);
      },
    } });
    class FakeRecognition {
      constructor() { this.aborted = false; window.voiceFakes.push(this); }
      start() {
        if (active) throw new Error('이전 마이크 종료 전 재시작');
        if (speech.playing) speech.overlaps.push('안내 재생 중 마이크 시작');
        active = this;
        this.startedAt = performance.now();
        if (this.startedAt < speech.tailUntil) {
          speech.overlaps.push('스피커 끝소리를 마이크가 수신');
          queueMicrotask(() => { if (active === this) this.final('네'); });
        }
      }
      stop() { setTimeout(() => { if (active === this) active = null; this.onend?.(); }, 30); }
      abort() { this.aborted = true; this.stop(); }
      partial(text) { this.onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript: text, confidence: .9 }], { isFinal: false })] }); }
      final(text) { this.onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript: text, confidence: .9 }], { isFinal: true })] }); }
      fail(error) { this.onerror?.({ error }); if (active === this) active = null; this.onend?.(); }
    }
    window.voiceFakes = [];
    window.SpeechRecognition = FakeRecognition;
    window.webkitSpeechRecognition = FakeRecognition;
  }, manualSpeech);
  const fixture = await installOrderResponses(page, steps);
  await page.goto(pageUrl);
  await page.locator('[data-log-target="voice-mode-toggle"]:not([disabled])').waitFor();
  return { browser, page, errors, fixture };
}

test('개발 샘플에서 짧은 말도 인식하고 다시 듣기·오류·화면 이동을 처리하며 backend를 호출하지 않는다', { skip: !process.env.ORDER_SAMPLE_BROWSER_URL }, async () => {
  const { browser, page, errors, fixture } = await open([], process.env.ORDER_SAMPLE_BROWSER_URL);
  try {
    const toggle = page.getByRole('switch', { name: '말로 주문하기', exact: true });
    await toggle.click();
    await page.evaluate(() => window.voiceFakes.at(-1).partial('아이스 아메리카노'));
    assert.match(await page.locator('.voice-mode-feedback').innerText(), /아이스 아메리카노/);
    const speakingLog = await page.evaluate(() => window.kioskTouchLogDraft.read());
    assert(speakingLog.events.some(event => event.kind === 'voice_state_change' && event.data.after.enabled && event.data.after.microphoneActive));
    assert(!JSON.stringify(speakingLog).includes('아이스 아메리카노'));
    await page.evaluate(() => window.voiceFakes.at(-1).final('네'));
    await page.locator('[data-log-target="voice-listen"]').waitFor();
    assert.match(await page.locator('.voice-mode-transcript').innerText(), /인식한 말\s+네/);
    assert.doesNotMatch(await page.locator('.kiosk').innerText(), /테스트|샘플/, '개발 샘플에서도 고객 화면에는 시험 문구 없음');
    assert.equal(await page.locator('.cart-row').count(), 0);
    await page.locator('[data-log-target="voice-listen"]').click();
    await page.evaluate(() => window.voiceFakes.at(-1).fail('not-allowed'));
    assert.match(await page.locator('.voice-mode-feedback').innerText(), /마이크 사용을 허용/);
    await page.locator('[data-log-target="voice-listen"]').click();
    await page.evaluate(() => window.voiceFakes.at(-1).final('아메리카노 두 잔'));
    await page.locator('[data-log-target="voice-listen"]').waitFor();
    assert.match(await page.locator('.voice-mode-transcript').innerText(), /아메리카노 두 잔/);
    await page.locator('[data-log-target="product:americano"]').click();
    await page.locator('[data-log-target="cart-add"]').click();
    await page.locator('dialog[open]').waitFor({ state: 'hidden' });
    // 창이 닫힌 뒤 두 번 클릭 간격 동안 하단 바는 누름을 받지 않습니다.
    await page.locator('[data-log-target="review-open"][data-armed="true"]').waitFor();
    await page.locator('[data-log-target="voice-listen"]').click();
    const listened = await page.evaluate(() => window.voiceFakes.length);
    await page.locator('[data-log-target="review-open"]').click();
    // 말로 주문은 주문 확인에서도 이어집니다: 듣던 마이크를 닫고 주문 확인의 질문을 읽습니다.
    await page.locator('.voice-mode-control').waitFor();
    assert.equal(await page.evaluate(count => window.voiceFakes[count - 1].aborted, listened), true);
    await page.locator('[data-log-target="review-back"]').click();
    assert.equal(await toggle.getAttribute('aria-checked'), 'true');
    assert.equal(await page.locator('.voice-mode-transcript').count(), 0);
    await toggle.click();
    assert.equal(await toggle.getAttribute('aria-checked'), 'false');
    const voiceLog = await page.evaluate(() => window.kioskTouchLogDraft.read());
    assert.equal(voiceLog.events.filter(event => event.kind === 'voice_state_change').at(-1).data.after.enabled, false);
    assert(voiceLog.events.some(event => event.kind === 'pointer_start' && event.voiceMode === true));
    assert(!JSON.stringify(voiceLog).includes('아메리카노 두 잔'));
    assert.deepEqual(fixture.requests, []);
    fixture.verify(); assert.deepEqual(errors, []);
    await screenshot(page, 'sample-recognition-test');
  } finally { await browser.close(); }
});

const voiceStatus = (status, extra = {}) => ({ request_id: 'voice-1', status, reply_text: null, tool_calls: [], actions: [], error: null, ...extra });
const voicePost = session => ({ method: 'POST', path: `/api/v1/sessions/${session}/voice/requests`, status: 202,
  body: { request_id: 'voice-1', status: 'accepted', accepted_at: '2026-10-19T00:00:00Z' } });
const voiceGet = (session, status) => ({ method: 'GET', path: `/api/v1/sessions/${session}/voice/requests/voice-1`, body: status });

for (const settings of [[], ['lowScreen'], ['largeText'], ['largeText', 'largeButton'], ['lowScreen', 'largeText'], ['lowScreen', 'largeText', 'largeButton'], ['lowScreen', 'largeText', 'largeButton', 'simpleScreen', 'stepGuide', 'highContrast']]) {
  test(`질문 자동 읽기와 재청취가 수동 화면 읽기와 겹치지 않는다 (${settings.join('+') || '기본'})`, async () => {
    const session = `tts-${settings.join('-') || 'normal'}`;
    const steps = bootstrap(session); steps[2].body = cartResponse(session, 1, [iced()]);
    const { browser, page, fixture, errors } = await open([
      ...steps, voicePost(session), voiceGet(session, voiceStatus('needs_confirmation', { reply_text: '아이스 아메리카노 2잔 담을까요?' })),
    ], url, true);
    try {
      await page.locator('[data-log-target="support-toggle"]').click();
      for (const setting of settings) {
        await page.locator(`[data-log-target="support:${setting}"]`).click();
      }
      await page.locator('[data-log-target="read-aloud-toggle"]').click();
      await page.waitForFunction(() => window.ttsFakes.playing);
      await page.locator('[data-log-target="support-close"]').click();
      await page.locator('[data-log-target="voice-mode-toggle"]').click();
      assert.equal(await page.evaluate(() => window.ttsFakes.playing), null, '수동 화면 읽기를 먼저 중단');
      await page.evaluate(() => window.voiceFakes.at(-1).final('아이스 아메리카노 두 잔'));
      await page.waitForFunction(() => window.ttsFakes.playing?.text === '아이스 아메리카노 2잔 담을까요?');
      // 서버 음성을 먼저 묻고(고정 응답은 꺼짐) 같은 문장을 브라우저 음성으로 읽습니다.
      assert(fixture.speechRequests.some(request => request.body?.text === '아이스 아메리카노 2잔 담을까요?'), '서버 음성 요청');
      const stop = page.locator('[data-log-target="voice-reply-stop"]');
      assert(await stop.isVisible());
      await screenshot(page, `tts-question-${settings.join('-') || 'normal'}`);
      assert(await stop.evaluate(button => {
        const rect = button.getBoundingClientRect();
        return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === button;
      }), '스크롤 조작 없이 안내 시작 시 중단 버튼에 접근 가능');
      assert.equal(await page.locator('[data-log-target="voice-listen"]').count(), 0);
      assert.equal(await page.evaluate(() => window.voiceFakes.length), 1);
      assert.match(await page.locator('.voice-mode-feedback').innerText(), /안내를 읽고 있어요/);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await screenshot(page, `tts-question-${settings.join('-') || 'normal'}`);
      await page.evaluate(() => window.ttsFakes.finish());
      await page.waitForFunction(() => window.voiceFakes.length === 2);
      assert.deepEqual(await page.evaluate(() => window.ttsFakes.overlaps), []);
      await page.locator('[data-log-target="review-open"]').click();
      await page.locator('[data-log-target="review-back"]').click();
      assert.equal(await page.locator('[data-log-target="voice-mode-toggle"]').getAttribute('aria-checked'), 'true', '주문 확인을 오가도 말로 주문은 그대로');
      fixture.verify(); assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

test('안내가 끝난 뒤 남은 소리는 음성 요청으로 보내지 않고 다음 대답을 듣는다', async () => {
  const session = 'tts-speaker-tail';
  const question = '아이스 아메리카노 두 잔을 담을까요?';
  const { browser, page, fixture, errors } = await open([
    ...bootstrap(session),
    voicePost(session), voiceGet(session, voiceStatus('needs_confirmation', { reply_text: question })),
    voicePost(session), voiceGet(session, voiceStatus('completed')),
  ], url, true);
  try {
    await page.locator('[data-log-target="voice-mode-toggle"]').click();
    await page.evaluate(() => window.voiceFakes.at(-1).final('아이스 아메리카노 두 잔'));
    await page.waitForFunction(text => window.ttsFakes.playing?.text === text, question);
    await page.evaluate(() => window.ttsFakes.finish(350));
    await page.waitForFunction(() => window.voiceFakes.length === 2);
    const elapsed = await page.evaluate(() => window.voiceFakes.at(-1).startedAt - window.ttsFakes.endedAt);
    assert(elapsed >= 399, `마이크 재개까지 ${elapsed}ms`);
    assert.deepEqual(await page.evaluate(() => window.ttsFakes.overlaps), []);
    const requests = () => fixture.requests.filter(r => r.method === 'POST' && r.path.endsWith('/voice/requests'));
    assert.equal(requests().length, 1);
    await page.evaluate(() => window.voiceFakes.at(-1).final('네'));
    await page.locator('[data-log-target="voice-listen"]').waitFor();
    assert.deepEqual(requests().map(r => r.body.text), ['아이스 아메리카노 두 잔', '네']);
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('자동 재청취 세 번 뒤에는 다시 말하기 버튼을 눌러야 대답을 듣는다', async () => {
  const session = 'tts-relisten-limit';
  const questions = ['어떤 메뉴로 할까요?', '온도를 골라 주세요.', '몇 잔으로 할까요?', '이대로 담을까요?'];
  const { browser, page, fixture, errors } = await open([
    ...bootstrap(session),
    ...questions.flatMap(reply_text => [voicePost(session), voiceGet(session, voiceStatus('needs_clarification', { reply_text }))]),
    voicePost(session), voiceGet(session, voiceStatus('completed')),
  ], url, true);
  try {
    await page.locator('[data-log-target="voice-mode-toggle"]').click();
    for (const [index, question] of questions.entries()) {
      await page.evaluate(text => window.voiceFakes.at(-1).final(text), index ? '네' : '커피 주세요');
      await page.waitForFunction(text => window.ttsFakes.playing?.text === text, question);
      await page.evaluate(() => window.ttsFakes.finish());
      if (index < 3) await page.waitForFunction(count => window.voiceFakes.length === count, index + 2);
    }
    const listen = page.locator('[data-log-target="voice-listen"]');
    await listen.waitFor();
    assert.equal(await page.evaluate(() => window.voiceFakes.length), 4);
    const requests = () => fixture.requests.filter(r => r.method === 'POST' && r.path.endsWith('/voice/requests'));
    assert.equal(requests().length, 4);
    await listen.click();
    assert.equal(await page.evaluate(() => window.voiceFakes.length), 5);
    await page.evaluate(() => window.voiceFakes.at(-1).final('네'));
    await listen.waitFor();
    assert.deepEqual(requests().map(r => r.body.text), ['커피 주세요', '네', '네', '네', '네']);
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('안내 중단과 페이지 이탈은 재생을 취소하고, 실패는 화면 안내와 수동 듣기를 제공한다', async () => {
  const session = 'tts-cancel';
  const question = voiceStatus('needs_clarification', { reply_text: '아이스와 따뜻한 것 중 무엇으로 할까요?' });
  const { browser, page, fixture, errors } = await open([
    ...bootstrap(session), voicePost(session), voiceGet(session, question),
    voicePost(session), voiceGet(session, question), voicePost(session), voiceGet(session, question),
  ], url, true);
  try {
    await page.locator('[data-log-target="voice-mode-toggle"]').click();
    await page.evaluate(() => window.voiceFakes.at(-1).final('아메리카노 주세요'));
    await page.waitForFunction(() => window.ttsFakes.playing);
    await page.locator('[data-log-target="voice-reply-stop"]').click();
    assert.equal(await page.evaluate(() => window.ttsFakes.playing), null);
    assert.equal(await page.evaluate(() => window.voiceFakes.length), 1);
    await page.locator('[data-log-target="voice-listen"]').click();
    await page.evaluate(() => window.voiceFakes.at(-1).final('아메리카노 주세요'));
    await page.waitForFunction(() => window.ttsFakes.playing);
    await page.evaluate(() => window.ttsFakes.playing.onerror({ error: 'not-allowed' }));
    await page.getByText(/음성 안내를 재생하지 못했어요/).waitFor();
    assert.equal(await page.evaluate(() => window.voiceFakes.length), 2, '재생 실패 뒤 자동 청취 없음');
    await page.locator('[data-log-target="voice-listen"]').click();
    await page.evaluate(() => window.voiceFakes.at(-1).final('아메리카노 주세요'));
    await page.waitForFunction(() => window.ttsFakes.playing);
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
    assert.equal(await page.evaluate(() => window.ttsFakes.playing), null);
    assert.equal(await page.locator('[data-log-target="voice-mode-toggle"]').getAttribute('aria-checked'), 'false');
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('서버 실패 문장을 읽는 동안 같은 문장을 표시하고 서버 문장 없는 오류에만 기본 안내를 쓴다', async () => {
  const session = 'tts-failure-copy';
  const failure = '지금은 음성 주문이 어려워요. 화면을 눌러 주문해 주세요.';
  // 서버 문장 없는 오류: backend가 계약이 정한 거절로 답한 접수 요청입니다(5xx 같은 계약 밖의 답은 같은 키로 다시 보내므로 쓰지 않음).
  const { browser, page, fixture, errors } = await open([
    ...bootstrap(session), voicePost(session), voiceGet(session, voiceStatus('failed', { reply_text: failure })),
    { method: 'POST', path: `/api/v1/sessions/${session}/voice/requests`, status: 409, body: { code: 'request_in_progress', detail: '이전 음성 요청을 처리하고 있습니다.' } },
  ], url, true);
  try {
    await page.locator('[data-log-target="voice-mode-toggle"]').click();
    await page.evaluate(() => window.voiceFakes.at(-1).final('커피 주세요'));
    await page.waitForFunction(() => window.ttsFakes.playing);
    assert.equal(await page.locator('.voice-mode-feedback').innerText(), failure);
    assert.equal(await page.evaluate(() => window.ttsFakes.playing.text), failure);
    await screenshot(page, 'tts-failure-visible');
    await page.evaluate(() => window.ttsFakes.finish());
    await page.locator('[data-log-target="voice-listen"]').click();
    await page.locator('[data-log-target="voice-reply-replay"]').click();
    await page.waitForFunction(() => window.ttsFakes.playing);
    assert.equal(await page.locator('.voice-mode-feedback').innerText(), failure);
    await page.evaluate(() => window.ttsFakes.finish());
    await page.locator('[data-log-target="voice-listen"]').waitFor();
    assert.equal(await page.locator('.voice-mode-feedback').innerText(), failure, '다시 듣기가 끝나도 같은 서버 실패 문장을 유지함');
    assert.equal(fixture.requests.filter(request => request.method === 'POST').length, 2, '세션 생성과 첫 음성 요청 외에는 보내지 않음');
    await screenshot(page, 'tts-failure-replay-finished');
    await page.locator('[data-log-target="voice-listen"]').click();
    await page.evaluate(() => window.voiceFakes.at(-1).final('커피 주세요'));
    await page.locator('.voice-mode-feedback').getByText(/음성 요청을 처리하지 못했어요/).waitFor();
    assert.equal(await page.evaluate(() => window.ttsFakes.utterances.length), 2);
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('중단·완료 뒤 마지막 안내를 다시 들을 수 있고 마이크 종료를 기다리며 자동 재청취하지 않는다', async () => {
  const session = 'tts-replay';
  const question = '아이스 아메리카노 2잔 담을까요?';
  const { browser, page, fixture, errors } = await open([
    ...bootstrap(session), voicePost(session), voiceGet(session, voiceStatus('needs_confirmation', { reply_text: question })),
    voicePost(session), voiceGet(session, voiceStatus('completed')),
  ], url, true);
  try {
    await page.locator('[data-log-target="voice-mode-toggle"]').click();
    await page.evaluate(() => window.voiceFakes.at(-1).final('커피 두 잔 주세요'));
    await page.waitForFunction(() => window.ttsFakes.playing);
    await page.locator('[data-log-target="voice-reply-stop"]').click();
    await page.locator('[data-log-target="voice-reply-replay"]').click();
    await page.waitForFunction(() => window.ttsFakes.utterances.length === 2);
    assert.equal(await page.evaluate(() => window.ttsFakes.playing.text), question);
    await page.evaluate(() => window.ttsFakes.finish());
    await page.locator('[data-log-target="voice-listen"]').waitFor();
    assert.equal(await page.evaluate(() => window.voiceFakes.length), 1);
    await page.locator('[data-log-target="voice-reply-replay"]').click();
    await page.waitForFunction(() => window.ttsFakes.utterances.length === 3);
    await page.evaluate(() => window.ttsFakes.finish());
    await page.locator('[data-log-target="voice-listen"]').click();
    await page.waitForFunction(() => window.voiceFakes.length === 2);
    await page.locator('[data-log-target="voice-reply-replay"]').click();
    await page.waitForFunction(() => window.ttsFakes.utterances.length === 4);
    assert.equal(await page.evaluate(() => window.voiceFakes.at(-1).aborted), true);
    await page.evaluate(() => window.ttsFakes.finish());
    await page.locator('[data-log-target="voice-listen"]').waitFor();
    assert.equal(await page.evaluate(() => window.voiceFakes.length), 2);
    assert.equal(fixture.requests.filter(request => request.path.endsWith('/voice/requests')).length, 1, '다시 듣기는 서버 요청 없음');
    assert.deepEqual(await page.evaluate(() => window.ttsFakes.overlaps), []);
    await screenshot(page, 'tts-replay-ready');
    await page.locator('[data-log-target="voice-listen"]').click();
    await page.evaluate(() => window.voiceFakes.at(-1).final('네'));
    await page.locator('.voice-mode-feedback').getByText('말씀을 확인했어요.', { exact: true }).waitFor();
    assert.equal(fixture.requests.filter(request => request.method === 'POST').at(-1).body.text, '네');
    assert.equal(await page.locator('[data-log-target="voice-reply-replay"]').count(), 0);
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

for (const timing of ['speaking', 'processing']) {
  test(`옵션 창을 열면 안내를 중단하고 뒤늦은 응답도 자동 재생·재청취하지 않는다 (${timing})`, async () => {
    const session = `tts-modal-${timing}`;
    const { browser, page, fixture, errors } = await open([
      ...bootstrap(session), voicePost(session), voiceGet(session, voiceStatus('needs_confirmation', { reply_text: '아이스로 할까요?' })),
    ], url, true);
    let release, responseStarted;
    const started = new Promise(resolve => { responseStarted = resolve; });
    try {
      if (timing === 'processing') await page.route('**/voice/requests/voice-1', async route => {
        await new Promise(resolve => { release = resolve; responseStarted(); }); await route.fallback();
      });
      await page.locator('[data-log-target="voice-mode-toggle"]').click();
      assert.equal(await page.locator('.voice-answers').count(), 0, '들을 때 대답 버튼이 없으면 빈 영역을 만들지 않음');
      await page.evaluate(() => window.voiceFakes.at(-1).final('커피 주세요'));
      if (timing === 'speaking') await page.waitForFunction(() => window.ttsFakes.playing);
      else await started;
      await page.locator('[data-log-target="product:americano"]').click();
      await page.locator('dialog[open]').waitFor();
      assert.equal(await page.evaluate(() => window.ttsFakes.playing), null);
      if (timing === 'processing') release();
      await page.locator('[data-log-target="voice-listen"]').waitFor({ state: 'attached' });
      assert.equal(await page.evaluate(() => window.ttsFakes.playing), null);
      assert.equal(await page.evaluate(() => window.voiceFakes.length), 1);
      assert.equal(await page.evaluate(() => window.ttsFakes.utterances.length), timing === 'speaking' ? 1 : 0);
      await page.locator('[data-log-target="options-close"]').click();
      await page.locator('[data-log-target="voice-reply-replay"]').click();
      await page.waitForFunction(() => window.ttsFakes.playing?.text === '아이스로 할까요?');
      await page.locator('[data-log-target="voice-reply-stop"]').click();
      assert.equal(await page.evaluate(() => window.voiceFakes.length), 1);
      fixture.verify(); assert.deepEqual(errors, []);
    } finally { release?.(); await browser.close(); }
  });
}

for (const [sheet, timing, settings] of [
  ['support', 'speaking', []], ['support', 'processing', []],
  ['cart-sheet', 'speaking', ['largeText']], ['cart-sheet', 'processing', ['largeText']],
  ['support', 'speaking', ['largeText', 'largeButton', 'lowScreen']],
  ['cart-sheet', 'processing', ['largeText', 'largeButton', 'lowScreen']],
]) {
  test(`화면 도움·장바구니 창은 안내와 자동 재청취를 보류하고 닫은 뒤 수동으로 다시 듣는다 (${sheet}, ${timing}, ${settings.join('+') || '기본'})`, async () => {
    const session = `tts-sheet-${sheet}-${timing}-${settings.join('-') || 'normal'}`;
    const steps = bootstrap(session); steps[2].body = cartResponse(session, 1, [iced()]);
    const { browser, page, fixture, errors } = await open([
      ...steps, voicePost(session), voiceGet(session, voiceStatus('needs_confirmation', { reply_text: '아이스로 할까요?' })),
    ], url, true);
    let release, responseStarted;
    const started = new Promise(resolve => { responseStarted = resolve; });
    try {
      if (settings.length) {
        await page.locator('[data-log-target="support-toggle"]').click();
        for (const setting of settings) await page.locator(`[data-log-target="support:${setting}"]`).click();
        await page.locator('[data-log-target="support-close"]').click();
      }
      if (timing === 'processing') await page.route('**/voice/requests/voice-1', async route => {
        await new Promise(resolve => { release = resolve; responseStarted(); }); await route.fallback();
      });
      await page.locator('[data-log-target="voice-mode-toggle"]').click();
      await page.evaluate(() => window.voiceFakes.at(-1).final('커피 주세요'));
      if (timing === 'speaking') await page.waitForFunction(() => window.ttsFakes.playing);
      else await started;
      await page.locator(`[data-log-target="${sheet === 'support' ? 'support-toggle' : 'cart-sheet-open'}"]`).click();
      await page.locator('dialog[open]').waitFor();
      assert.equal(await page.evaluate(() => window.ttsFakes.playing), null, '창을 열 때 읽던 안내를 중단');
      if (timing === 'processing') release();
      await page.locator('.voice-mode-feedback').filter({ hasText: '아이스로 할까요?' }).waitFor();
      assert.equal(await page.evaluate(() => window.ttsFakes.playing), null, '창 뒤에서 늦은 응답을 읽지 않음');
      await page.waitForTimeout(600);
      assert.equal(await page.evaluate(() => window.voiceFakes.length), 1, '창 뒤에서 마이크를 다시 열지 않음');
      assert.equal(await page.evaluate(() => window.ttsFakes.utterances.length), timing === 'speaking' ? 1 : 0);
      await screenshot(page, `tts-sheet-${sheet}-${timing}-${settings.join('-') || 'normal'}-open`);
      await page.locator(`[data-log-target="${sheet}-close"]`).click();
      await page.locator('[data-log-target="voice-listen"]').waitFor();
      await page.waitForTimeout(600);
      assert.equal(await page.evaluate(() => window.ttsFakes.playing), null, '닫은 뒤에도 안내를 자동 재개하지 않음');
      assert.equal(await page.evaluate(() => window.voiceFakes.length), 1, '닫은 뒤에도 마이크를 자동 재개하지 않음');
      await page.locator('[data-log-target="voice-reply-replay"]').click();
      await page.waitForFunction(() => window.ttsFakes.playing?.text === '아이스로 할까요?');
      await screenshot(page, `tts-sheet-${sheet}-${timing}-${settings.join('-') || 'normal'}-replay`);
      await page.locator('[data-log-target="voice-reply-stop"]').click();
      assert.equal(await page.evaluate(() => window.voiceFakes.length), 1);
      assert.equal(fixture.requests.filter(request => request.method === 'POST' && request.path.endsWith('/voice/requests')).length, 1,
        '다시 듣기로 음성 요청을 재전송하지 않음');
      fixture.verify(); assert.deepEqual(errors, []);
    } finally { release?.(); await browser.close(); }
  });
}

test('메뉴에서 마이크·질문·해석 결과를 표시하고, 주문 확인으로 오가도 말로 주문을 이어 가며 주문 확인에서는 담은 수와 금액을 읽고 묻는다', async () => {
  const session = 'voice-screen', cart = cartResponse(session, 1, [iced()]);
  const { browser, page, errors, fixture } = await open([
    ...bootstrap(session),
    voicePost(session), voiceGet(session, voiceStatus('needs_clarification', { reply_text: '온도를 골라 주세요.' })),
    voicePost(session), voiceGet(session, voiceStatus('completed', { actions: ['cart_updated'], tool_calls: [{ tool: 'add_cart_item', arguments: { product_id: 'americano', temperature: 'hot', quantity: 1 } }] })),
    { method: 'GET', path: `/api/v1/sessions/${session}/cart`, body: cart },
    mutation(session, '/cart/items', cartResponse(session, 2, [iced(2)])),
  ]);
  try {
    const toggle = page.locator('[data-log-target="voice-mode-toggle"]');
    await toggle.click();
    assert.equal(await toggle.getAttribute('aria-checked'), 'true');
    await page.evaluate(() => window.voiceFakes.at(-1).partial('아메리카노'));
    assert.match(await page.locator('.voice-mode-feedback').innerText(), /듣는 중: 아메리카노/);
    await screenshot(page, 'voice-listening-menu', 450);
    await page.evaluate(() => window.voiceFakes.at(-1).final('아메리카노 주세요'));
    await page.locator('.voice-mode-feedback').getByText('온도를 골라 주세요.').waitFor();
    assert.match(await page.locator('.voice-mode-transcript').innerText(), /아메리카노 주세요/);
    await page.waitForFunction(() => window.voiceFakes.length === 2);
    assert.equal(await page.evaluate(() => window.voiceFakes.length), 2, '질문 뒤 다시 듣기 시작');
    await page.evaluate(() => window.voiceFakes.at(-1).partial('따뜻한'));
    assert.match(await page.locator('.voice-mode-feedback').innerText(), /온도를 골라 주세요.*듣는 중: 따뜻한/);
    await screenshot(page, 'voice-question-menu', 450);
    await page.evaluate(() => window.voiceFakes.at(-1).final('핫'));
    await page.locator('.cart-notice').getByText(/음성 주문을 장바구니에 반영/).waitFor();
    assert.match(await page.locator('.voice-mode-transcript').innerText(), /인식한 말\s+핫/);
    assert.match(await page.locator('.total').innerText(), /3,500원/, 'cart_updated 뒤 최신 장바구니를 다시 읽음');
    await screenshot(page, 'voice-result-menu');
    const submitted = fixture.requests.filter(request => request.path.endsWith('/voice/requests') && request.method === 'POST');
    assert.deepEqual(submitted.map(request => [request.body.text, request.body.screen_id]), [
      ['아메리카노 주세요', 'menu_list'], ['핫', 'menu_list'],
    ]);
    await page.locator('[data-log-target="voice-listen"]').click();
    await page.locator('[data-log-target="product:americano"]').click();
    await page.locator('[data-log-target="cart-add"]').click();
    await page.locator('dialog[open]').waitFor({ state: 'hidden' });
    await page.locator('[data-log-target="review-open"][data-armed="true"]').waitFor();
    await page.locator('[data-log-target="review-open"]').click();
    // 말로 주문은 주문 확인에서도 이어집니다: 듣던 마이크를 닫고, 담은 수와 금액을 읽은 뒤 이대로 주문할지 대답을 듣습니다.
    await page.locator('.voice-mode-control').waitFor();
    await page.waitForFunction(() => window.ttsFakes.utterances.some(utterance => utterance.text === '담은 메뉴 2개, 총 주문 금액 7,000원이에요. 이대로 주문할까요?'));
    await page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('듣고 있어요'));
    assert.equal(await page.evaluate(() => window.voiceFakes.at(-2).aborted), true, '주문 확인에 오기 전 듣던 마이크는 닫음');
    assert.deepEqual(await page.evaluate(() => window.ttsFakes.overlaps), [], '읽는 동안 마이크를 열지 않음');
    await page.locator('[data-log-target="review-back"]').click();
    assert.equal(await toggle.getAttribute('aria-checked'), 'true', '[메뉴 더 고르기]로 돌아와도 말로 주문은 그대로');
    assert.equal(await page.locator('.voice-mode-transcript').count(), 0);
    fixture.verify();
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('주변 대화는 표시하지 않고 이전 확인 질문에 짧게 답할 수 있다', async () => {
  const session = 'voice-ignored';
  const { browser, page, errors, fixture } = await open([
    ...bootstrap(session),
    voicePost(session), voiceGet(session, voiceStatus('ignored')),
    voicePost(session), voiceGet(session, voiceStatus('needs_confirmation', { reply_text: '아이스 아메리카노 2잔 담을까요?' })),
    voicePost(session), voiceGet(session, voiceStatus('ignored')),
    voicePost(session), voiceGet(session, voiceStatus('completed')),
  ]);
  try {
    await page.locator('[data-log-target="voice-mode-toggle"]').click();
    await page.evaluate(() => window.voiceFakes.at(-1).final('오늘 날씨 덥다'));
    await page.locator('[data-log-target="voice-listen"]').waitFor();
    assert.equal(await page.locator('.voice-mode-feedback').count(), 0);
    assert.equal(await page.locator('.voice-mode-transcript').count(), 0);
    await page.locator('[data-log-target="voice-listen"]').click();
    await page.waitForFunction(() => window.voiceFakes.length === 2);
    await page.evaluate(() => window.voiceFakes.at(-1).final('아메리카노 두 잔'));
    await page.waitForFunction(() => window.voiceFakes.length === 3);
    await page.evaluate(() => window.voiceFakes.at(-1).final('너 뭐 먹을래'));
    await page.locator('[data-log-target="voice-listen"]').waitFor();
    assert.equal(await page.locator('.voice-mode-feedback').innerText(), '아이스 아메리카노 2잔 담을까요?');
    assert.equal(await page.locator('.voice-mode-transcript').count(), 0);
    await page.locator('[data-log-target="voice-listen"]').click();
    await page.waitForFunction(() => window.voiceFakes.length === 4);
    await page.evaluate(() => window.voiceFakes.at(-1).partial('네'));
    assert.match(await page.locator('.voice-mode-feedback').innerText(), /듣는 중: 네/);
    await page.evaluate(() => window.voiceFakes.at(-1).final('네'));
    await page.locator('.voice-mode-feedback').getByText('말씀을 확인했어요.', { exact: true }).waitFor();
    assert.equal(fixture.requests.filter(request => request.method === 'POST' && request.path.endsWith('/voice/requests')).at(-1).body.text, '네');
    fixture.verify();
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('확인 질문 뒤 서버 실패를 알리고 다시 말하기에서 질문과 짧은 답변을 유지한다', async () => {
  const session = 'voice-failed';
  const { browser, page, errors, fixture } = await open([
    ...bootstrap(session),
    voicePost(session), voiceGet(session, voiceStatus('needs_confirmation', { reply_text: '아이스 아메리카노 담을까요?' })),
    voicePost(session), voiceGet(session, voiceStatus('failed', { reply_text: '장바구니가 바뀌었어요. 내용을 확인해 주세요.', error: { code: 'llm_error', detail: '해석 실패' } })),
    voicePost(session), voiceGet(session, voiceStatus('completed')),
  ], url, true);
  try {
    await page.locator('[data-log-target="voice-mode-toggle"]').click();
    await page.evaluate(() => window.voiceFakes.at(-1).final('아메리카노 주세요'));
    await page.waitForFunction(() => window.ttsFakes.playing);
    await page.evaluate(() => window.ttsFakes.finish());
    await page.waitForFunction(() => window.voiceFakes.length === 2);
    await page.evaluate(() => window.voiceFakes.at(-1).final('네'));
    await page.locator('.voice-mode-failure').getByText('장바구니가 바뀌었어요. 내용을 확인해 주세요.', { exact: true }).waitFor();
    assert.match(await page.locator('.voice-mode-feedback').innerText(), /아이스 아메리카노 담을까요/);
    await page.waitForFunction(() => window.ttsFakes.playing);
    assert.equal(await page.evaluate(() => window.ttsFakes.utterances.at(-1).text), await page.locator('.voice-mode-failure').innerText());
    await screenshot(page, 'tts-question-failure-visible');
    await page.evaluate(() => window.ttsFakes.finish());
    await page.locator('[data-log-target="voice-listen"]').waitFor();
    assert.equal(await page.evaluate(() => window.voiceFakes.length), 2);
    await page.locator('[data-log-target="voice-listen"]').click();
    await page.waitForFunction(() => window.voiceFakes.length === 3);
    assert.match(await page.locator('.voice-mode-feedback').innerText(), /아이스 아메리카노 담을까요/);
    await page.locator('[data-log-target="voice-reply-replay"]').click();
    await page.waitForFunction(() => window.ttsFakes.playing);
    assert.equal(await page.evaluate(() => window.ttsFakes.playing.text), await page.locator('.voice-mode-failure').innerText(), '다시 말하기에서 안내 재생으로 전환해도 실패 문장을 표시');
    assert.match(await page.locator('.voice-mode-feedback').innerText(), /아이스 아메리카노 담을까요/);
    await page.evaluate(() => window.ttsFakes.finish());
    await page.locator('[data-log-target="voice-listen"]').click();
    await page.waitForFunction(() => window.voiceFakes.length === 4);
    await page.evaluate(() => window.voiceFakes.at(-1).final('네'));
    await page.locator('.voice-mode-feedback').getByText('말씀을 확인했어요.', { exact: true }).waitFor();
    assert.deepEqual(fixture.requests.filter(request => request.method === 'POST' && request.path.endsWith('/voice/requests')).map(request => request.body.text), ['아메리카노 주세요', '네', '네']);
    fixture.verify();
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('터치로 상품 추가·수량 변경·삭제를 저장하는 동안과 저장 후에도 음성 모드를 유지한다', async () => {
  const session = 'voice-cart-saving';
  const { browser, page, errors, fixture } = await open([
    ...bootstrap(session),
    mutation(session, '/cart/items', cartResponse(session, 1, [iced()])),
    mutation(session, '/cart/items/item-iced', cartResponse(session, 2, [iced(2)]), { method: 'PATCH' }),
    mutation(session, '/cart/items/item-iced?expected_version=2', cartResponse(session, 3), { method: 'DELETE' }),
  ]);
  let release;
  try {
    // 응답을 보류해 실제 saving 상태에서도 모드와 인식기가 유지되는지 확인합니다.
    await page.route('**/cart/items**', async route => {
      await new Promise(resolve => { release = resolve; });
      await route.fallback();
    });
    const toggle = page.locator('[data-log-target="voice-mode-toggle"]');
    await toggle.click();
    await page.locator('[data-log-target="product:americano"]').click();
    for (const target of ['cart-add', 'cart:americano:아이스:increase', 'cart:americano:아이스:remove']) {
      await page.locator(`[data-log-target="${target}"]`).click();
      await page.locator('.order-progress').waitFor();
      assert.equal(await toggle.getAttribute('aria-checked'), 'true');
      assert.equal(await toggle.isEnabled(), true, '저장 중에도 모드 해제 가능');
      assert.equal(await page.evaluate(() => window.voiceFakes.at(-1).aborted), false);
      release();
      await page.locator('.order-progress').waitFor({ state: 'hidden' });
      await page.locator('dialog[open]').waitFor({ state: 'hidden' });
      assert.equal(await toggle.getAttribute('aria-checked'), 'true');
    }
    assert.equal(await page.evaluate(() => window.voiceFakes.length), 1, '저장 후 마이크를 새로 열지 않음');
    await toggle.click();
    assert.equal(await page.evaluate(() => window.voiceFakes.at(-1).aborted), true);
    fixture.verify();
    assert.deepEqual(errors, []);
  } finally { release?.(); await browser.close(); }
});

for (const enlarged of [false, true]) {
  test(`터치 응답이 늦어도 음성 변경을 다시 조회하고 다음 터치에 최신 버전을 쓴다 (${enlarged ? '큰 글씨·큰 버튼' : '기본'})`, async () => {
    const session = `voice-concurrent-${enlarged}`;
    const { browser, page, errors, fixture } = await open([
      ...bootstrap(session),
      voicePost(session), voiceGet(session, voiceStatus('completed', { actions: ['cart_updated'] })),
      mutation(session, '/cart/items', cartResponse(session, 1, [iced()])),
      { method: 'GET', path: `/api/v1/sessions/${session}/cart`, body: cartResponse(session, 2, [iced(2)]) },
      mutation(session, '/cart/items/item-iced', cartResponse(session, 3, [iced(3)]), { method: 'PATCH' }),
    ]);
    let release, touchStarted;
    const started = new Promise(resolve => { touchStarted = resolve; });
    try {
      await page.route('**/cart/items', async route => {
        await new Promise(resolve => { release = resolve; touchStarted(); });
        await route.fallback();
      });
      if (enlarged) {
        await page.locator('[data-log-target="support-toggle"]').click();
        await page.locator('[data-log-target="support:largeText"]').click();
        await page.locator('[data-log-target="support:largeButton"]').click();
        await page.locator('[data-log-target="support-close"]').click();
      }
      await page.locator('[data-log-target="voice-mode-toggle"]').click();
      await page.locator('[data-log-target="product:americano"]').click();
      await page.locator('[data-log-target="cart-add"]').click();
      await started;
      await page.evaluate(() => window.voiceFakes.at(-1).final('아메리카노 하나 더요'));
      await page.locator('.voice-mode-feedback').getByText(/음성 주문 결과를 장바구니에 반영하고/).waitFor();
      assert.equal(fixture.requests.filter(request => request.method === 'GET' && request.path.endsWith('/cart')).length, 1,
        '터치 저장이 끝나기 전에는 새 Cart 조회를 보내지 않음');
      assert.equal(await page.locator('.order-progress').isVisible(), true);
      release();
      await page.locator('dialog[open]').waitFor({ state: 'hidden' });
      await page.locator('.cart-notice').getByText(/음성 주문을 장바구니에 반영/).waitFor();
      await page.locator('[data-log-target="review-open"]:not([disabled])').waitFor();
      assert.equal(await page.locator('.order-progress').count(), 0);
      assert.match(await page.locator('.total').innerText(), /7,000원/, '늦은 터치 응답의 3,500원 대신 음성 결과까지 표시');
      await screenshot(page, enlarged ? 'voice-cart-concurrent-large' : 'voice-cart-concurrent');
      // 큰 글씨에서는 장바구니가 '담은 메뉴 보기' 시트 안에 있습니다.
      if (!(await page.locator('[data-log-target="cart:americano:아이스:increase"]').count())) await page.locator('[data-log-target="cart-sheet-open"]').click();
      await page.locator('[data-log-target="cart:americano:아이스:increase"]').click();
      await page.waitForFunction(() => document.querySelector('.total')?.textContent.includes('10,500원'));
      assert.equal(fixture.requests.find(request => request.method === 'PATCH').body.expected_version, 2);
      fixture.verify();
      assert.deepEqual(errors, []);
    } finally { release?.(); await browser.close(); }
  });
}

test('마이크 권한 오류를 알리고 큰 글씨·큰 버튼·낮은 화면에서도 조작할 수 있다', async () => {
  const { browser, page, errors, fixture } = await open(bootstrap('voice-layout'));
  try {
    await page.locator('[data-log-target="support-toggle"]').click();
    await page.locator('[data-log-target="support:largeText"]').click();
    await page.locator('[data-log-target="support:largeButton"]').click();
    await page.locator('[data-log-target="support:lowScreen"]').click();
    await page.locator('[data-log-target="support-close"]').click();
    await page.locator('[data-log-target="voice-mode-toggle"]').click();
    await page.evaluate(() => window.voiceFakes.at(-1).fail('not-allowed'));
    assert.match(await page.locator('.voice-mode-feedback').innerText(), /마이크 사용을 허용/);
    assert.equal(await page.locator('[data-log-target="voice-listen"]').isVisible(), true);
    await screenshot(page, 'voice-permission-low-large');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    const button = await page.locator('[data-log-target="voice-listen"]').boundingBox();
    assert(button && button.x >= 0 && button.x + button.width <= 1080);
    await page.locator('[data-log-target="voice-mode-toggle"]').click();
    assert.equal(await page.locator('.voice-mode-feedback').count(), 0);
    fixture.verify();
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('마이크 버튼의 고리는 말로 주문이 꺼져 있고 누를 수 있을 때만 움직이고, 켜져 있거나 움직임 줄이기에서는 멈춘다', async () => {
  const { browser, page, errors, fixture } = await open(bootstrap('voice-rings'));
  try {
    const toggle = page.locator('[data-log-target="voice-mode-toggle"]');
    const rings = () => page.locator('.mic-ring').evaluateAll(elements => elements.map(element => getComputedStyle(element).display === 'none' ? 'none' : getComputedStyle(element).animationName));
    assert.deepEqual(await rings(), ['mic-ping', 'mic-ping'], '꺼져 있고 누를 수 있으면 두 고리가 움직임');
    await toggle.click();
    assert.equal(await toggle.getAttribute('aria-checked'), 'true');
    assert.deepEqual(await rings(), ['none', 'none'], '켜져 있으면 아무것도 움직이지 않음(듣는 중으로 읽히지 않게)');
    await toggle.click();
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const still = await page.locator('.mic-ring').evaluateAll(elements => elements.map(element => getComputedStyle(element).animationPlayState));
    assert.deepEqual(still, ['paused', 'paused'], '움직임 줄이기에서는 한 순간에 멈춤');
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('음성 인식을 지원하지 않는 브라우저에서는 마이크 버튼을 두지 않고 이유는 낭독기에 남긴다', async () => {
  const browser = await chromium.launch({ headless: true, ...(channel === 'default' ? {} : { channel }) });
  try {
    const page = await browser.newPage({ viewport: { width: 1080, height: 1920 } });
    await page.addInitScript(() => { delete window.SpeechRecognition; delete window.webkitSpeechRecognition; });
    const fixture = await installOrderResponses(page, bootstrap('voice-unsupported'));
    await page.goto(url);
    await page.waitForFunction(() => document.querySelector('[data-log-target="product:americano"]')?.disabled === false);
    assert.equal(await page.locator('[data-log-target="voice-mode-toggle"]').count(), 0);
    assert.match(await page.locator('.voice-mode-preview').textContent(), /음성 입력을 사용할 수 없어요/);
    fixture.verify();
  } finally { await browser.close(); }
});

test('3-1 남은 단계 안내 중 말로 주문이 말이 없어 꺼지면 꺼진 알림을 먼저 보이고, 다음 터치에 그 알림이 닫히면 남은 단계 안내를 되살린다', async () => {
  // PR #107 리뷰(3971d64): 3-1 안내가 떠 있는 동안 모의 마이크가 no-speech를 두 번 돌려주면 꺼진 알림이 안내에 가려졌습니다.
  const session = 'voice-steps-notice';
  const { browser, page, errors, fixture } = await open(bootstrap(session));
  try {
    // 시연 스위치를 켠 backend의 3-1 응답: 유지되는 동안 매 응답에 같은 결정 ID를 싣습니다.
    await page.route('**/api/v1/sessions/*/features', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ session_id: session, ai_available: true, states: null, model_version: null, support: {
        preset: 'step_guide', requires_confirmation: false, decided_by: 'rule_placeholder', name: 'remaining_steps_notice',
        decision_id: 'd0001', steps_left: 2, target_id: 'cart_progress', message_id: 'steps_left_notice' } }) }));
    const notice = page.locator('.popup-place .cart-notice:not([hidden])');
    const stepsLeft = notice.filter({ hasText: '앞으로 2단계 남았어요' });
    await stepsLeft.waitFor({ timeout: 15000 });
    await page.getByRole('switch', { name: '말로 주문하기', exact: true }).click();
    await page.evaluate(() => window.voiceFakes.at(-1).fail('no-speech'));
    await page.locator('[data-log-target="voice-listen"]').click();
    await page.evaluate(() => window.voiceFakes.at(-1).fail('no-speech'));
    await page.locator('[data-log-target="voice-mode-toggle"][aria-checked="false"]').waitFor();
    await notice.filter({ hasText: '한동안 말씀이 없어 말로 주문을 껐어요' }).waitFor({ timeout: 5000 });
    assert.equal(await stepsLeft.count(), 0, '꺼진 알림이 보이는 동안 남은 단계 안내는 그 아래에 남음');
    // 다음 터치(누름을 받는 조작이 없는 매장 이름 줄)로 꺼진 알림이 닫히면, 같은 결정이 이어지는 남은 단계 안내가 다시 보입니다.
    await page.locator('.header .store-name').click();
    await stepsLeft.waitFor({ timeout: 5000 });
    assert.equal(await notice.filter({ hasText: '말씀이 없어' }).count(), 0);
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

// 1-1 말로 주문 질문(지팡이·목발 손님): 시연 스위치의 결정(이름과 결정 ID가 있는 응답)으로 옵니다.
const decided = (session, name, preset = 'none', decisionId = 'd0001') => ({ session_id: session, ai_available: false, states: null, model_version: null,
  support: { preset, requires_confirmation: true, decided_by: 'rule_placeholder', name, decision_id: decisionId, steps_left: 2 } });
async function answerFeatures(page, reply) {
  const bodies = [];
  await page.route('**/api/v1/sessions/*/features', async route => {
    bodies.push(route.request().postDataJSON());
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(reply(bodies.length)) }).catch(() => {});
  });
  return bodies;
}
async function untilMore(page, bodies, count) {
  const goal = bodies.length + count;
  for (let i = 0; i < 60 && bodies.length < goal; i++) await page.waitForTimeout(100);
  assert(bodies.length >= goal, `/features 응답 ${count}개를 더 기다림`);
}
const askCard = page => page.locator('section.support-confirm-sheet');
const voiceOn = page => page.locator('[data-log-target="voice-mode-toggle"]').getAttribute('aria-checked');
const spoken = page => page.evaluate(() => window.ttsFakes.utterances.map(utterance => utterance.text));
const voicePosts = fixture => fixture.requests.filter(request => request.method === 'POST' && request.path.endsWith('/voice/requests'));
// 질문을 끝까지 읽은 뒤 마이크가 열리기를 기다립니다(안내와 마이크가 겹치지 않음).
async function askedAndListening(page) {
  await askCard(page).waitFor();
  assert.match(await askCard(page).innerText(), /말로 주문하시겠어요\?/);
  await page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('듣고 있어요'));
  assert.deepEqual(await spoken(page), ['말로 주문하시겠어요?'], '질문을 한 번 소리로 읽음');
  assert.deepEqual(await page.evaluate(() => window.ttsFakes.overlaps), [], '질문을 읽는 동안 마이크를 열지 않음');
  assert.equal(await voiceOn(page), 'true', '말로 주문이 이미 켜져 있음');
}

// 서버의 해석: 주문이 든 말의 확인 질문(도구 입력 있음), 되묻기(도구 입력 없음), 메뉴를 묻는 대답입니다.
const addIced = { tool: 'add_cart_item', arguments: { product_id: 'americano', temperature: 'iced', quantity: 1 } };
const proposal = voiceStatus('needs_confirmation', { reply_text: '아이스 아메리카노 1잔 담을까요?', tool_calls: [addIced] });
const clarify = voiceStatus('needs_clarification', { reply_text: '아이스와 따뜻한 것 중 무엇으로 드릴까요?' });
const noOrder = voiceStatus('needs_clarification', { reply_text: '어떤 메뉴를 주문할까요?' });

test('1-1 말로 주문 질문은 소리로 묻고 바로 말로 주문을 켜며, 거절 하나뿐인 말은 서버 없이 끄고 카드를 닫고 다시 묻지 않는다', async () => {
  for (const [index, said] of ['아니요', '아니요 괜찮아요', '싫어요', '됐어요', '싫어', '아니야', '아니에요', '괜찮아', '괜찮습니다', '아니오', '아닙니다'].entries()) {
    const session = `voice-ask-no-${index}`;
    const { browser, page, errors, fixture } = await open(bootstrap(session));
    try {
      // 음성 서버가 답하지 못하는 경우: 보내면 503입니다. 거절은 보내지 않고 정하므로 요청이 없어야 합니다.
      let sent = 0;
      await page.route('**/voice/requests**', async route => { sent += 1; await route.fulfill({ status: 503, contentType: 'application/json', body: '{"detail":"unavailable"}' }); });
      const bodies = await answerFeatures(page, () => decided(session, 'voice_order'));
      await askedAndListening(page);
      await page.evaluate(text => window.voiceFakes.at(-1).final(text), said);
      await askCard(page).waitFor({ state: 'hidden' });
      await page.waitForFunction(() => document.querySelector('[data-log-target="voice-mode-toggle"]').getAttribute('aria-checked') === 'false');
      await untilMore(page, bodies, 2);
      assert.equal(await askCard(page).count(), 0, '같은 결정을 실은 응답이 와도 이 세션에서 다시 묻지 않음');
      assert.deepEqual(await spoken(page), ['말로 주문하시겠어요?']);
      assert.equal(sent, 0, '거절은 서버에 보내지 않음');
      fixture.verify(); assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  }
});

test('1-1 말로 주문 질문의 [아니요]는 말로 주문을 끄고, [말로 주문하기]는 켠 채로 둔다', async () => {
  for (const [answer, on] of [['decline', 'false'], ['accept', 'true']]) {
    const session = `voice-ask-${answer}`;
    const { browser, page, errors, fixture } = await open(bootstrap(session));
    try {
      await answerFeatures(page, () => decided(session, 'voice_order'));
      await askedAndListening(page);
      await page.locator('.support-confirm-actions[data-armed="true"]').waitFor();
      // 말로 주문은 카드가 뜰 때 이미 켜져 있으므로 끄는 버튼의 글은 [이대로 두기]가 아니라 [아니요]입니다.
      assert.equal(await page.locator('[data-log-target="support-confirm:decline"]').innerText(), '아니요');
      await page.locator(`[data-log-target="support-confirm:${answer}"]`).click();
      await askCard(page).waitFor({ state: 'hidden' });
      await page.waitForFunction(value => document.querySelector('[data-log-target="voice-mode-toggle"]').getAttribute('aria-checked') === value, on);
      if (on === 'true') assert.match(await page.locator('.voice-state').innerText(), /듣고 있어요/, '마이크는 계속 들음');
      assert.equal(voicePosts(fixture).length, 0);
      fixture.verify(); assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  }
});

test('1-1 말로 주문 질문에 말로 네라고 하면 켠 채로 카드를 닫고, 주문하는 말은 지금처럼 음성 주문으로 보낸다', async () => {
  for (const [said, reply] of [['네', noOrder], ['아이스 아메리카노 한 잔 주세요', voiceStatus('completed')]]) {
    const session = `voice-ask-${said.length}`;
    const { browser, page, errors, fixture } = await open([...bootstrap(session), voicePost(session), voiceGet(session, reply)]);
    try {
      await answerFeatures(page, () => decided(session, 'voice_order'));
      await askedAndListening(page);
      await page.evaluate(text => window.voiceFakes.at(-1).final(text), said);
      await askCard(page).waitFor({ state: 'hidden' });
      await page.waitForFunction(() => window.kioskTouchLogDraft && document.querySelector('.voice-mode-transcript'));
      for (let i = 0; i < 50 && voicePosts(fixture).length < 1; i++) await page.waitForTimeout(100);
      assert.deepEqual(voicePosts(fixture).map(request => request.body.text), [said], '서버에 보낸 말');
      if (reply.status === 'needs_clarification') await page.waitForFunction(() => window.ttsFakes.utterances.some(utterance => utterance.text === '어떤 메뉴를 주문할까요?'));
      assert.equal(await voiceOn(page), 'true', '말로 주문은 그대로 켜져 있음');
      fixture.verify(); assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  }
});

test('1-1 말로 주문 질문에 다른 내용이 든 말은 거절하는 말이 들어 있어도 주문으로 보내고, 서버가 되물어도 말로 주문을 이어 간다', async () => {
  for (const [said, reply] of [['얼음 빼고 아메리카노 주세요', clarify], ['뜨거운 거 말고 아이스 아메리카노 주세요', proposal],
    ['뜨거운 거 말고 아이스로', noOrder], ['아니요, 아메리카노 주세요', proposal], ['아니오, 아메리카노 주세요', proposal]]) {
    const session = `voice-ask-order-${said.length}`;
    const { browser, page, errors, fixture } = await open([...bootstrap(session), voicePost(session), voiceGet(session, reply)]);
    try {
      await answerFeatures(page, () => decided(session, 'voice_order'));
      await askedAndListening(page);
      await page.evaluate(text => window.voiceFakes.at(-1).final(text), said);
      await askCard(page).waitFor({ state: 'hidden' });
      await page.waitForFunction(text => window.ttsFakes.utterances.some(utterance => utterance.text === text), reply.reply_text);
      await page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('듣고 있어요'));
      assert.deepEqual(voicePosts(fixture).map(request => request.body.text), [said], '주문으로 서버에 보냄');
      assert.equal(await voiceOn(page), 'true', '말로 주문은 그대로 켜져 있고, 서버의 질문에 대답을 들음');
      fixture.verify(); assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  }
});

test('화면 내리기와 크게 보기 묻기는 말로 주문을 켜거나 소리로 묻지 않는다', async () => {
  const session = 'voice-ask-others';
  const { browser, page, errors, fixture } = await open(bootstrap(session));
  try {
    let reply = decided(session, 'lower_screen');
    const bodies = await answerFeatures(page, () => reply);
    for (const [question, next] of [[/화면을 내려 드릴까요\?/, decided(session, 'large_text', 'large_text', 'd0002')], [/글자와 버튼을 크게 해 드릴까요\?/, null]]) {
      await askCard(page).waitFor();
      assert.match(await askCard(page).innerText(), question);
      await untilMore(page, bodies, 1);
      assert.equal(await voiceOn(page), 'false');
      assert.deepEqual(await spoken(page), []);
      assert.equal(await page.locator('[data-log-target="support-confirm:decline"]').innerText(), '이대로 두기', '다른 카드는 지금처럼');
      await page.locator('.support-confirm-actions[data-armed="true"]').waitFor();
      if (next) reply = next;
      await page.locator('[data-log-target="support-confirm:decline"]').click();
      await askCard(page).waitFor({ state: 'hidden' });
    }
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('말로 주문이 켜져 있어도 새 손님 결정(2-2)은 처음부터 주문할까요? 창을 열고, 열면 [처음으로]처럼 말로 주문을 끈다', async () => {
  const session = 'voice-new-customer';
  const steps = bootstrap(session); steps[2].body = cartResponse(session, 1, [iced()]);
  const { browser, page, errors, fixture } = await open(steps);
  try {
    let swap = false;
    const none = { session_id: session, ai_available: false, states: null, model_version: null,
      support: { preset: 'none', requires_confirmation: false, decided_by: 'rule_placeholder' } };
    const bodies = await answerFeatures(page, () => swap ? decided(session, 'continue_or_new_order') : none);
    await page.locator('[data-log-target="voice-mode-toggle"]').click();
    await page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('듣고 있어요'));
    await untilMore(page, bodies, 2);
    const restart = page.locator('dialog[aria-labelledby="restart-title"][open]');
    assert.equal(await restart.count(), 0, '결정이 없으면 아무것도 열지 않음');
    assert.equal(await voiceOn(page), 'true');
    swap = true;
    await restart.waitFor();
    assert.equal(await voiceOn(page), 'false', '창을 열 때 [처음으로]처럼 말로 주문을 끔');
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('대답하지 않은 1-1 말로 주문 카드 밖의 상품을 누르면 [아니요]로 닫고 말로 주문을 끄며, 그 상품의 옵션 창은 그대로 열린다', async () => {
  const session = 'voice-ask-pass-by';
  const { browser, page, errors, fixture } = await open(bootstrap(session));
  try {
    const bodies = await answerFeatures(page, () => decided(session, 'voice_order'));
    await askedAndListening(page);
    await page.locator('.support-confirm-actions[data-armed="true"]').waitFor();
    // 말로 주문이 켜진 메뉴는 한 쪽에 3개입니다. 셋째 상품을 누르는 동안 쪽 크기가 바뀌지 않아야 그 상품이 열립니다.
    await page.locator('[data-log-target="product:tea"]').click();
    await askCard(page).waitFor({ state: 'hidden' });
    await page.locator('dialog[open] #option-title').getByText('레몬 티').waitFor();
    await page.waitForFunction(() => document.querySelector('[data-log-target="voice-mode-toggle"]').getAttribute('aria-checked') === 'false');
    assert.equal(await page.evaluate(() => window.voiceFakes.at(-1).aborted), true, '듣던 마이크를 닫음');
    await untilMore(page, bodies, 2);
    assert.equal(await askCard(page).count(), 0, '같은 결정을 실은 응답이 와도 이 세션에서 다시 묻지 않음');
    assert.equal(voicePosts(fixture).length, 0, '음성 API에 보내지 않음');
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('대답하지 않은 1-1 말로 주문 카드가 떠 있는 동안 옵션 창을 열면(대답 보호 중 포함) [아니요]로 닫고 말로 주문을 끈다', async () => {
  const session = 'voice-ask-options';
  const { browser, page, errors, fixture } = await open(bootstrap(session));
  try {
    await answerFeatures(page, () => decided(session, 'voice_order'));
    await askedAndListening(page);
    // 키로 연 옵션 창: 카드 밖 누름(pointerdown)이 없어도 옵션 창을 여는 것만으로 [아니요]입니다.
    await page.locator('[data-log-target="product:americano"]').press('Enter');
    await page.locator('dialog[open] #option-title').getByText('아메리카노').waitFor();
    await page.waitForFunction(() => document.querySelector('[data-log-target="voice-mode-toggle"]').getAttribute('aria-checked') === 'false');
    await page.locator('[data-log-target="options-close"]').click();
    assert.equal(await askCard(page).count(), 0);
    assert.equal(voicePosts(fixture).length, 0);
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('대답하지 않은 1-1 말로 주문 카드 밖에서 담은 메뉴의 [+]를 누르면 [아니요]로 닫고 그 누름은 수량을 바꾼다', async () => {
  const session = 'voice-ask-pass-by-cart';
  const steps = bootstrap(session); steps[2].body = cartResponse(session, 1, [iced()]);
  const { browser, page, errors, fixture } = await open([...steps,
    mutation(session, '/cart/items/item-iced', cartResponse(session, 2, [iced(2)]), { method: 'PATCH' })]);
  try {
    await answerFeatures(page, () => decided(session, 'voice_order'));
    await askedAndListening(page);
    await page.locator('.support-confirm-actions[data-armed="true"]').waitFor();
    // 말로 주문을 끄면 상품 목록이 3개에서 9개로 늘어 담은 메뉴 줄이 아래로 내려갑니다. 그 누름이 끝난 뒤에 꺼야 [+]가 눌립니다.
    await page.locator('[data-log-target="cart:americano:아이스:increase"]').click();
    await askCard(page).waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.querySelector('[data-log-target="voice-mode-toggle"]').getAttribute('aria-checked') === 'false');
    await page.locator('.total').getByText('7,000원').waitFor();
    assert.equal(voicePosts(fixture).length, 0);
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('말로 주문 중 [처음으로] 창을 새 주문 없이 닫으면([계속 주문하기]·Esc) 말로 주문을 다시 켜고, [처음부터 주문하기]는 끈 채로 둔다', async () => {
  const session = 'voice-restart';
  const { browser, page, errors, fixture } = await open([...bootstrap(session), ...bootstrap('voice-restart-2')]);
  try {
    const restart = page.locator('dialog[aria-labelledby="restart-title"][open]');
    const listening = () => page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('듣고 있어요'));
    await page.locator('[data-log-target="voice-mode-toggle"]').click();
    await listening();
    for (const close of ['cancel', 'escape']) {
      await page.locator('[data-log-target="order-restart"][data-armed="true"]').click();
      await restart.waitFor();
      assert.equal(await voiceOn(page), 'false', `${close}: 창을 열 때 말로 주문을 끔`);
      await page.locator('[data-log-target="order-restart-cancel"][data-armed="true"]').waitFor();
      if (close === 'cancel') await page.locator('[data-log-target="order-restart-cancel"]').click();
      else await page.keyboard.press('Escape');
      await restart.waitFor({ state: 'hidden' });
      await page.waitForFunction(() => document.querySelector('[data-log-target="voice-mode-toggle"]').getAttribute('aria-checked') === 'true');
      await listening();
    }
    await page.locator('[data-log-target="order-restart"][data-armed="true"]').click();
    await page.locator('[data-log-target="order-restart-confirm"][data-armed="true"]').click();
    await page.waitForFunction(() => window.kioskTouchLogDraft.read().serverSessionId === 'voice-restart-2');
    await page.locator('[data-log-target="voice-mode-toggle"]:not([disabled])').waitFor();
    assert.equal(await voiceOn(page), 'false', '새 주문은 말로 주문을 끈 채로 둠');
    assert.equal(voicePosts(fixture).length, 0);
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('말로 주문 중 새 손님 결정(2-2)이 연 창을 [이어서 주문]으로 닫으면 말로 주문을 다시 켠다', async () => {
  const session = 'voice-new-customer-continue';
  const steps = bootstrap(session); steps[2].body = cartResponse(session, 1, [iced()]);
  const { browser, page, errors, fixture } = await open(steps);
  try {
    let swap = false;
    const none = { session_id: session, ai_available: false, states: null, model_version: null,
      support: { preset: 'none', requires_confirmation: false, decided_by: 'rule_placeholder' } };
    await answerFeatures(page, () => swap ? decided(session, 'continue_or_new_order') : none);
    await page.locator('[data-log-target="voice-mode-toggle"]').click();
    await page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('듣고 있어요'));
    swap = true;
    const restart = page.locator('dialog[aria-labelledby="restart-title"][open]');
    await restart.waitFor();
    assert.match(await restart.innerText(), /이어서 주문할까요\?/);
    assert.equal(await voiceOn(page), 'false');
    await page.locator('[data-log-target="order-restart-cancel"][data-armed="true"]').click();
    await restart.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.querySelector('[data-log-target="voice-mode-toggle"]').getAttribute('aria-checked') === 'true');
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('말로 주문으로 주문까지: 메뉴에서 "주문 확인해 주세요" → 주문 확인에서 담은 수와 금액을 읽고 묻고 → "네" → 주문 완료의 주문번호를 한 번 읽는다', async () => {
  const session = 'voice-confirm';
  const cart = cartResponse(session, 1, [iced()]);
  const steps = bootstrap(session); steps[2].body = cart;
  const { browser, page, errors, fixture } = await open([...steps, mutation(session, '/orders', orderResponse(cart), { status: 201 })]);
  try {
    const listening = () => page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('듣고 있어요'));
    await page.locator('[data-log-target="voice-mode-toggle"]').click();
    await listening();
    await page.evaluate(() => window.voiceFakes.at(-1).final('주문 확인해 주세요'));
    await page.locator('[data-log-target="simulate-payment"]').waitFor();
    assert.equal(await page.locator('main h1').innerText(), '주문 확인');
    await page.locator('.voice-mode-control').waitFor();
    const question = '담은 메뉴 1개, 총 주문 금액 3,500원이에요. 이대로 주문할까요?';
    await page.waitForFunction(text => window.ttsFakes.utterances.some(utterance => utterance.text === text), question);
    await listening();
    assert.deepEqual(await page.evaluate(() => window.ttsFakes.overlaps), [], '읽는 동안 마이크를 열지 않음');
    await screenshot(page, 'voice-review-question');
    await page.evaluate(() => window.voiceFakes.at(-1).final('네'));
    await page.locator('.order-number').getByText('DEMO-042').waitFor();
    const done = '주문이 끝났어요. 주문번호 DEMO-042';
    await page.waitForFunction(text => window.ttsFakes.utterances.some(utterance => utterance.text === text), done);
    const microphones = await page.evaluate(() => window.voiceFakes.length);
    await page.waitForTimeout(600);
    assert.equal(await page.evaluate(() => window.voiceFakes.length), microphones, '주문번호를 읽은 뒤 듣지 않음');
    assert.deepEqual(await spoken(page), [question, done], '주문 확인의 질문과 완료 문장을 한 번씩 읽음');
    assert.deepEqual(await page.evaluate(() => window.ttsFakes.overlaps), []);
    assert.equal(await page.locator('.voice-mode-control').count(), 0, '주문을 마치면 말로 주문을 끔');
    assert.equal(voicePosts(fixture).length, 0, '주문 확인·네는 음성 API에 보내지 않음');
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('말로 주문의 주문 확인에서 거절이나 "메뉴 더 고를게요"는 [메뉴 더 고르기]처럼 메뉴로 돌아가고 말로 주문을 이어 가며, 다른 말은 지금처럼 서버에 보낸다', async () => {
  for (const said of ['아니요', '메뉴 더 고를게요']) {
    const session = `voice-review-back-${said.length}`;
    const steps = bootstrap(session); steps[2].body = cartResponse(session, 1, [iced()]);
    const { browser, page, errors, fixture } = await open([...steps, voicePost(session), voiceGet(session, noOrder)]);
    try {
      const listening = () => page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('듣고 있어요'));
      await page.locator('[data-log-target="voice-mode-toggle"]').click();
      await listening();
      await page.locator('[data-log-target="review-open"][data-armed="true"]').click();
      await page.locator('[data-log-target="simulate-payment"]').waitFor();
      await page.waitForFunction(() => window.ttsFakes.utterances.some(utterance => utterance.text.includes('이대로 주문할까요?')));
      await listening();
      const spokenBefore = await page.evaluate(() => window.ttsFakes.utterances.length);
      await page.evaluate(text => window.voiceFakes.at(-1).final(text), said);
      await page.locator('[data-log-target="review-open"]').waitFor();
      assert.equal(await voiceOn(page), 'true', `${said}: 메뉴로 돌아와도 말로 주문은 그대로`);
      assert.equal(voicePosts(fixture).length, 0, `${said}: 서버에 보내지 않음`);
      // 메뉴로 돌아가면 화면을 누르지 않아도 다시 듣습니다. 메뉴에서 주문 확인으로 나아가는 말이 아닌 주문은 지금처럼 서버에 보냅니다.
      await listening();
      assert.equal(await page.evaluate(() => window.ttsFakes.utterances.length), spokenBefore, '새 문장 없이 듣기만 함');
      await page.evaluate(() => window.voiceFakes.at(-1).final('아메리카노 주문할게요'));
      for (let i = 0; i < 50 && voicePosts(fixture).length < 1; i++) await page.waitForTimeout(100);
      assert.deepEqual(voicePosts(fixture).map(request => request.body.text), ['아메리카노 주문할게요']);
      await page.waitForFunction(() => window.ttsFakes.utterances.some(utterance => utterance.text === '어떤 메뉴를 주문할까요?'));
      fixture.verify(); assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  }
});

// 손님의 대답을 backend에 알리는 요청(support-reactions)입니다. 기다리지 않는 알림이라 고정 응답 흐름과 따로 모읍니다.
async function reactionsAtLeast(fixture, count) {
  for (let i = 0; i < 50 && fixture.reactions.length < count; i++) await new Promise(resolve => setTimeout(resolve, 100));
  return fixture.reactions.map(({ path, body }) => ({ path: path.split('/').slice(-2).join('/'), ...body }));
}

test('1-1 말로 주문 카드의 대답은 backend에 알린다: [말로 주문하기]·"네"는 accept, [아니요]·"아니요"·카드 밖 누름은 refuse', async () => {
  for (const [how, reaction] of [['accept', 'accept'], ['decline', 'refuse'], ['네', 'accept'], ['아니요', 'refuse'], ['press', 'refuse']]) {
    const session = `voice-react-${reaction}-${how.length}`;
    const steps = how === '네' ? [...bootstrap(session), voicePost(session), voiceGet(session, noOrder)] : bootstrap(session);
    const { browser, page, errors, fixture } = await open(steps);
    try {
      const bodies = await answerFeatures(page, () => decided(session, 'voice_order'));
      await askedAndListening(page);
      if (how === 'accept' || how === 'decline' || how === 'press') await page.locator('.support-confirm-actions[data-armed="true"]').waitFor();
      if (how === 'accept' || how === 'decline') await page.locator(`[data-log-target="support-confirm:${how}"]`).click();
      else if (how === 'press') await page.locator('[data-log-target="category:커피"]').click();
      else await page.evaluate(text => window.voiceFakes.at(-1).final(text), how);
      await askCard(page).waitFor({ state: 'hidden' });
      assert.deepEqual(await reactionsAtLeast(fixture, 1), [{ path: `${session}/support-reactions`, decision_id: 'd0001', support: 'voice_order', reaction }], how);
      if (how === '네') await page.waitForFunction(() => window.ttsFakes.utterances.some(utterance => utterance.text === '어떤 메뉴를 주문할까요?'));
      await untilMore(page, bodies, 1);
      assert.equal(fixture.reactions.length, 1, `${how}: 한 번만 알림`);
      fixture.verify(); assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  }
});

test('받아들인 화면 내리기를 [원래대로]로 되돌리면 그 결정 이름으로 revert를 알리고, 대답 없이 닫은 카드는 알리지 않는다', async () => {
  const session = 'react-lower';
  const { browser, page, errors, fixture } = await open(bootstrap(session));
  try {
    let reply = decided(session, 'large_text', 'large_text', 'd0001');
    await answerFeatures(page, () => reply);
    // 크게 보기 카드는 바깥 누름으로 닫기만 합니다(같은 화면 상태에서 숨김): 알리지 않습니다.
    await askCard(page).waitFor();
    await page.locator('.support-confirm-actions[data-armed="true"]').waitFor();
    reply = decided(session, 'lower_screen', 'none', 'd0002');
    await page.locator('[data-log-target="category:커피"]').click();
    await askCard(page).getByText('화면을 내려 드릴까요?').waitFor();
    assert.equal(fixture.reactions.length, 0, '대답 없이 닫은 카드');
    await page.locator('.support-confirm-actions[data-armed="true"]').waitFor();
    await page.locator('[data-log-target="support-confirm:accept"]').click();
    await page.locator('[data-log-target="support-undo"]').click();
    assert.deepEqual(await reactionsAtLeast(fixture, 2), [
      { path: `${session}/support-reactions`, decision_id: 'd0002', support: 'lower_screen', reaction: 'accept' },
      { path: `${session}/support-reactions`, decision_id: 'd0002', support: 'lower_screen', reaction: 'revert' },
    ]);
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('받아들인 크게 보기를 화면 도움의 타일로 끄면 그 결정 이름으로 revert를 한 번 알리고, 처음으로 창의 대답은 answered로 알린다', async () => {
  const session = 'react-enlarge';
  const steps = bootstrap(session); steps[2].body = cartResponse(session, 1, [iced()]);
  const { browser, page, errors, fixture } = await open(steps);
  try {
    let reply = decided(session, 'large_button', 'large_button', 'd0001');
    await answerFeatures(page, () => reply);
    await askCard(page).getByText('글자와 버튼을 크게 해 드릴까요?').waitFor();
    await page.locator('.support-confirm-actions[data-armed="true"]').waitFor();
    await page.locator('[data-log-target="support-confirm:accept"]').click();
    await page.locator('.kiosk.large-text.large-button').waitFor();
    await page.locator('[data-log-target="support-toggle"]').click();
    await page.locator('[data-log-target="support:largeButton"]').click();
    await page.locator('[data-log-target="support:largeText"]').click();
    await page.locator('[data-log-target="support-close"]').click();
    const body = (decision_id, support, reaction) => ({ path: `${session}/support-reactions`, decision_id, support, reaction });
    assert.deepEqual(await reactionsAtLeast(fixture, 2), [body('d0001', 'large_button', 'accept'), body('d0001', 'large_button', 'revert')]);
    // 2-2 새 손님 창: 두 대답은 answered로 알리고, Esc로 닫으면(대답 없음) 알리지 않습니다.
    reply = decided(session, 'continue_or_new_order', 'none', 'd0002');
    const restart = page.locator('dialog[aria-labelledby="restart-title"][open]');
    await restart.waitFor();
    await page.locator('[data-log-target="order-restart-cancel"][data-armed="true"]').click();
    await restart.waitFor({ state: 'hidden' });
    assert.deepEqual((await reactionsAtLeast(fixture, 3)).at(-1), body('d0002', 'continue_or_new_order', 'answered'));
    reply = decided(session, 'continue_or_new_order', 'none', 'd0003');
    await restart.waitFor();
    await page.keyboard.press('Escape');
    await restart.waitFor({ state: 'hidden' });
    await page.waitForTimeout(500);
    assert.equal(fixture.reactions.length, 3, 'Esc는 대답이 아님');
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('1-1 질문으로 받아들인 말로 주문이 꺼지면(마이크 버튼, 처음으로 창을 닫은 뒤의 마이크 버튼) 받아들임마다 한 번 revert를 알리고, 처음으로 창이 잠시 끈 동안에는 알리지 않으며, 마이크 버튼으로 다시 켠 말로 주문은 알리지 않는다', async () => {
  for (const off of ['toggle', 'restart']) {
    const session = `voice-react-off-${off}`;
    const { browser, page, errors, fixture } = await open(bootstrap(session));
    try {
      await answerFeatures(page, () => decided(session, 'voice_order'));
      await askedAndListening(page);
      await page.locator('.support-confirm-actions[data-armed="true"]').waitFor();
      await page.locator('[data-log-target="support-confirm:accept"]').click();
      await askCard(page).waitFor({ state: 'hidden' });
      const toggle = page.locator('[data-log-target="voice-mode-toggle"]');
      const body = reaction => ({ path: `${session}/support-reactions`, decision_id: 'd0001', support: 'voice_order', reaction });
      if (off === 'toggle') await toggle.click();
      else {
        await page.locator('[data-log-target="order-restart"][data-armed="true"]').click();
        await page.locator('[data-log-target="order-restart-cancel"][data-armed="true"]').click();
        await page.waitForFunction(() => document.querySelector('[data-log-target="voice-mode-toggle"]').getAttribute('aria-checked') === 'true');
        await page.waitForTimeout(500);
        assert.deepEqual(await reactionsAtLeast(fixture, 1), [body('accept')], `${off}: 창이 잠시 끈 동안에는 되돌림을 알리지 않음`);
        await toggle.click();
      }
      await page.waitForFunction(() => document.querySelector('[data-log-target="voice-mode-toggle"]').getAttribute('aria-checked') === 'false');
      assert.deepEqual(await reactionsAtLeast(fixture, 2), [body('accept'), body('revert')], off);
      // 마이크 버튼으로 다시 켜고 끈 말로 주문은 1-1 질문으로 받아들인 것이 아니므로 알리지 않습니다.
      await toggle.click(); await toggle.click();
      await page.waitForTimeout(500);
      assert.equal(fixture.reactions.length, 2, `${off}: 받아들임마다 한 번`);
      fixture.verify(); assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  }
});

test('처음으로 창(2-2 창 포함)이 잠시 끈 1-1 말로 주문은 [이어서 주문]으로 다시 켜지면 되돌림을 알리지 않고, [처음부터 주문하기]로 새 주문이 되면 받아들인 세션으로 되돌림을 알린다', async () => {
  for (const close of ['restart-new', 'decision-continue']) {
    const session = `voice-react-pause-${close}`;
    const steps = bootstrap(session); steps[2].body = cartResponse(session, 1, [iced()]);
    const { browser, page, errors, fixture } = await open(close === 'restart-new' ? [...steps, ...bootstrap(`${session}-next`)] : steps);
    try {
      let reply = decided(session, 'voice_order');
      await answerFeatures(page, () => reply);
      await askedAndListening(page);
      await page.locator('.support-confirm-actions[data-armed="true"]').waitFor();
      await page.locator('[data-log-target="support-confirm:accept"]').click();
      await askCard(page).waitFor({ state: 'hidden' });
      const body = (decisionId, support, reaction) => ({ path: `${session}/support-reactions`, decision_id: decisionId, support, reaction });
      const accepted = body('d0001', 'voice_order', 'accept'), reverted = body('d0001', 'voice_order', 'revert');
      assert.deepEqual(await reactionsAtLeast(fixture, 1), [accepted]);
      const restart = page.locator('dialog[aria-labelledby="restart-title"][open]');
      if (close === 'restart-new') {
        await page.locator('[data-log-target="order-restart"][data-armed="true"]').click();
        await restart.waitFor();
        await page.waitForTimeout(500);
        assert.equal(fixture.reactions.length, 1, '창이 열린 동안에는 되돌림을 알리지 않음');
        await page.locator('[data-log-target="order-restart-confirm"][data-armed="true"]').click();
        await page.waitForFunction(next => window.kioskTouchLogDraft.read().serverSessionId === next, `${session}-next`);
        assert.deepEqual(await reactionsAtLeast(fixture, 2), [accepted, reverted], '새 주문: 받아들인 세션으로 되돌림');
      } else {
        reply = decided(session, 'continue_or_new_order', 'none', 'd0002');
        await restart.waitFor();
        assert.equal(await voiceOn(page), 'false');
        await page.locator('[data-log-target="order-restart-cancel"][data-armed="true"]').click();
        await restart.waitFor({ state: 'hidden' });
        await page.waitForFunction(() => document.querySelector('[data-log-target="voice-mode-toggle"]').getAttribute('aria-checked') === 'true');
        await page.waitForTimeout(500);
        assert.deepEqual(await reactionsAtLeast(fixture, 2), [accepted, body('d0002', 'continue_or_new_order', 'answered')], '[이어서 주문]으로 다시 켜진 말로 주문은 되돌리지 않음');
        await page.locator('[data-log-target="voice-mode-toggle"]').click();
        assert.deepEqual(await reactionsAtLeast(fixture, 3), [accepted, body('d0002', 'continue_or_new_order', 'answered'), reverted], '다시 켜진 뒤 마이크 버튼으로 끄면 그 받아들임의 되돌림');
      }
      fixture.verify(); assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  }
});

// 4-2 다음 동작 강조(시연 스위치, 묻지 않고 실행하는 결정): SupportDecision.target_id(cart-add, review-open, order-submit)입니다.
const highlighted = (session, target, decisionId) => ({ session_id: session, ai_available: false, states: null, model_version: null,
  support: { preset: 'none', requires_confirmation: false, decided_by: 'rule_placeholder', name: 'highlight_next_action', decision_id: decisionId, target_id: target } });

test('4-2 강조가 review-open이면 메뉴의 [주문 확인]에, order-submit이면 주문 확인의 [주문하기]에 고리를 두고 "아래 …를 눌러 주세요"를 함께 띄우며, 다음 누름에 함께 내린다', async () => {
  const session = 'ring-next-button';
  const steps = bootstrap(session); steps[2].body = cartResponse(session, 1, [iced()]);
  const { browser, page, errors, fixture } = await open(steps);
  try {
    let reply = highlighted(session, 'review-open', 'd0001');
    await answerFeatures(page, () => reply);
    await page.locator('[data-log-target="review-open"].hint-ring').waitFor();
    const reviewLine = page.locator('.popup-place .cart-notice:not([hidden])').filter({ hasText: "아래 '주문 확인'을 눌러 주세요" });
    await reviewLine.waitFor();
    assert.equal(await page.locator('.hint-ring').count(), 1, '[주문 확인] 하나');
    await screenshot(page, 'ring-review-open');
    // 다음 누름(누름을 받는 조작이 없는 매장 이름 줄)에 고리와 한 줄이 함께 내려갑니다.
    await page.locator('.header .store-name').click();
    await reviewLine.waitFor({ state: 'hidden' });
    assert.equal(await page.locator('.hint-ring').count(), 0);
    reply = highlighted(session, 'order-submit', 'd0002');
    await page.locator('[data-log-target="review-open"][data-armed="true"]').click();
    await page.locator('[data-log-target="simulate-payment"].hint-ring').waitFor();
    const submitLine = page.locator('.message-place .cart-notice:not([hidden])').filter({ hasText: "아래 '주문하기'를 눌러 주세요" });
    await submitLine.waitFor();
    assert.equal(await page.locator('.hint-ring').count(), 1, '[주문하기] 하나');
    await screenshot(page, 'ring-order-submit');
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('3-1 남은 단계 안내는 옵션 창이 열려 있는 동안 창 안 맨 위에도 보이고, 창을 닫으면 지금처럼 메뉴의 안내 자리에 보인다', async () => {
  const session = 'steps-in-sheet';
  const { browser, page, errors, fixture } = await open(bootstrap(session));
  try {
    await page.route('**/api/v1/sessions/*/features', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ session_id: session, ai_available: true, states: null, model_version: null, support: {
        preset: 'step_guide', requires_confirmation: false, decided_by: 'rule_placeholder', name: 'remaining_steps_notice',
        decision_id: 'd0001', steps_left: 2, target_id: 'cart_progress', message_id: 'steps_left_notice' } }) }));
    await page.locator('[data-log-target="product:americano"]').click();
    const inSheet = page.locator('dialog.option-sheet[open] .cart-notice:not([hidden])').filter({ hasText: '앞으로 2단계 남았어요' });
    await inSheet.waitFor({ timeout: 15000 });
    assert.match(await inSheet.innerText(), /천천히 하셔도 괜찮아요/);
    await screenshot(page, 'steps-left-in-option-sheet');
    await page.locator('[data-log-target="options-close"]').click();
    await page.locator('.popup-place .cart-notice:not([hidden])').filter({ hasText: '앞으로 2단계 남았어요' }).waitFor();
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('화면 도움이 가린 동안 backend가 붙잡은 크게 보기 묻기는, 그사이 손님이 낮은 화면을 켜면 창을 닫은 뒤에도 띄우지 않고, 낮은 화면을 끄면 띄운다', async () => {
  const session = 'mode-held-ask';
  const { browser, page, errors, fixture } = await open(bootstrap(session));
  try {
    await page.locator('[data-log-target="support-toggle"]').click();
    const bodies = await answerFeatures(page, () => decided(session, 'large_text', 'large_text', 'd0001'));
    await untilMore(page, bodies, 1);
    assert.equal(await askCard(page).count(), 0, '화면 도움이 열린 동안은 묻지 않음');
    await page.locator('[data-log-target="support:lowScreen"]').click();
    await page.locator('[data-log-target="support-close"]').click();
    await untilMore(page, bodies, 3);
    assert.equal(await askCard(page).count(), 0, '낮은 화면이 켜져 있어 크게 보기를 묻지 않음');
    assert.doesNotMatch(await page.locator('.kiosk').getAttribute('class'), /large-text|large-button/);
    await page.locator('[data-log-target="screen-position-pad"]').click();
    await askCard(page).getByText('글자와 버튼을 크게 해 드릴까요?').waitFor();
    assert.equal(fixture.reactions.length, 0);
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('음성 요청이 처리 중일 때 새 손님 결정(2-2)의 창이 열리고 그사이 서버의 장바구니가 바뀌면, [이어서 주문] 뒤에도 서버가 그 요청이 어떻게 끝났는지 답할 때까지 주문 조작을 받지 않고, 그 요청이 없다고 답하면 장바구니를 다시 읽어 바뀐 장바구니를 보인다', async () => {
  const session = 'voice-restart-cart';
  const steps = bootstrap(session); steps[2].body = cartResponse(session, 1, [iced()]);
  const { browser, page, errors, fixture } = await open([...steps, voicePost(session),
    { method: 'GET', path: `/api/v1/sessions/${session}/cart`, body: cartResponse(session, 2, [iced(2)]) }]);
  try {
    // 음성 요청은 받아들여졌고(202) 상태 조회는 답하지 않습니다. 풀어 주면 서버가 그 요청이 없다고 답합니다(404 voice_request_not_found).
    let end;
    const ended = new Promise(resolve => { end = resolve; });
    await page.route('**/voice/requests/voice-1', async route => {
      await ended;
      await route.fulfill({ status: 404, contentType: 'application/json',
        body: JSON.stringify({ code: 'voice_request_not_found', detail: '음성 요청을 찾을 수 없습니다.' }) }).catch(() => {});
    });
    let swap = false;
    const none = { session_id: session, ai_available: false, states: null, model_version: null,
      support: { preset: 'none', requires_confirmation: false, decided_by: 'rule_placeholder' } };
    await answerFeatures(page, () => swap ? decided(session, 'continue_or_new_order') : none);
    await page.locator('[data-log-target="voice-mode-toggle"]').click();
    await page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('듣고 있어요'));
    await page.evaluate(() => window.voiceFakes.at(-1).final('아이스 아메리카노 하나 더 주세요'));
    await page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('알아듣는 중이에요'));
    swap = true;
    const restart = page.locator('dialog[aria-labelledby="restart-title"][open]');
    await restart.waitFor();
    assert.match(await page.locator('.total').innerText(), /3,500원/, '창이 열린 때의 장바구니');
    await page.locator('[data-log-target="order-restart-cancel"][data-armed="true"]').click();
    await restart.waitFor({ state: 'hidden' });
    await page.waitForTimeout(600);
    assert.match(await page.locator('.total').innerText(), /3,500원/, '서버가 그 요청이 어떻게 끝났는지 답하기 전에는 장바구니를 다시 읽지 않음');
    assert.equal(await page.locator('[data-log-target="review-open"]').isDisabled(), true, '그때까지 주문 조작을 받지 않음');
    end();
    await page.locator('.total').getByText('7,000원').waitFor();
    await page.locator('[data-log-target="review-open"]:not([disabled])').waitFor();
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('주문 확인에서 backend가 담을지 물은 뒤의 "네"는 그 질문의 대답이라 주문하지 않고 지금처럼 서버에 보낸다', async () => {
  const session = 'voice-review-offer';
  const steps = bootstrap(session); steps[2].body = cartResponse(session, 1, [iced()]);
  const { browser, page, errors, fixture } = await open([...steps, voicePost(session), voiceGet(session, proposal), voicePost(session), voiceGet(session, voiceStatus('completed'))]);
  try {
    const listening = () => page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('듣고 있어요'));
    await page.locator('[data-log-target="voice-mode-toggle"]').click();
    await listening();
    await page.locator('[data-log-target="review-open"][data-armed="true"]').click();
    await page.waitForFunction(() => window.ttsFakes.utterances.some(utterance => utterance.text.includes('이대로 주문할까요?')));
    await listening();
    await page.evaluate(() => window.voiceFakes.at(-1).final('아이스 아메리카노 하나 더 주세요'));
    await page.waitForFunction(() => window.ttsFakes.utterances.some(utterance => utterance.text === '아이스 아메리카노 1잔 담을까요?'));
    await listening();
    await page.evaluate(() => window.voiceFakes.at(-1).final('네'));
    for (let i = 0; i < 50 && voicePosts(fixture).length < 2; i++) await page.waitForTimeout(100);
    assert.deepEqual(voicePosts(fixture).map(request => request.body.text), ['아이스 아메리카노 하나 더 주세요', '네'], '"네"는 담을지 묻는 질문의 대답으로 서버에 보냄');
    for (let i = 0; i < 30 && fixture.requests.length < steps.length + 4; i++) await page.waitForTimeout(100);
    assert.equal(fixture.requests.filter(request => request.path.endsWith('/orders')).length, 0, '주문하지 않음');
    assert.equal(await page.locator('main h1').innerText(), '주문 확인');
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('주문 확인에서 backend가 담을지 물은 뒤의 "아니요"는 그 질문의 대답이라 메뉴로 돌아가지 않고 지금처럼 서버에 보낸다', async () => {
  const session = 'voice-review-offer-no';
  const steps = bootstrap(session); steps[2].body = cartResponse(session, 1, [iced()]);
  const { browser, page, errors, fixture } = await open([...steps, voicePost(session), voiceGet(session, proposal), voicePost(session), voiceGet(session, voiceStatus('completed'))]);
  try {
    const listening = () => page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('듣고 있어요'));
    await page.locator('[data-log-target="voice-mode-toggle"]').click();
    await listening();
    await page.locator('[data-log-target="review-open"][data-armed="true"]').click();
    await page.waitForFunction(() => window.ttsFakes.utterances.some(utterance => utterance.text.includes('이대로 주문할까요?')));
    await listening();
    await page.evaluate(() => window.voiceFakes.at(-1).final('아이스 아메리카노 하나 더 주세요'));
    await page.waitForFunction(() => window.ttsFakes.utterances.some(utterance => utterance.text === '아이스 아메리카노 1잔 담을까요?'));
    await listening();
    await page.evaluate(() => window.voiceFakes.at(-1).final('아니요'));
    for (let i = 0; i < 50 && voicePosts(fixture).length < 2; i++) await page.waitForTimeout(100);
    assert.deepEqual(voicePosts(fixture).map(request => request.body.text), ['아이스 아메리카노 하나 더 주세요', '아니요'], '"아니요"는 담을지 묻는 질문의 대답으로 서버에 보냄');
    for (let i = 0; i < 30 && fixture.requests.length < steps.length + 4; i++) await page.waitForTimeout(100);
    assert.equal(await page.locator('main h1').innerText(), '주문 확인', '[메뉴 더 고르기]로 가지 않음');
    assert.equal(fixture.requests.filter(request => request.path.endsWith('/orders')).length, 0, '주문하지 않음');
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('주문 확인에서 말로 물은 뒤 수량을 바꾸면 바뀐 수와 금액으로 다시 묻고, 그 뒤의 "네"가 바뀐 장바구니로 주문한다', async () => {
  const session = 'voice-review-change';
  const before = cartResponse(session, 1, [iced()]), after = cartResponse(session, 2, [iced(2)]);
  const steps = bootstrap(session); steps[2].body = before;
  const { browser, page, errors, fixture } = await open([...steps,
    mutation(session, '/cart/items/item-iced', after, { method: 'PATCH' }), mutation(session, '/orders', orderResponse(after), { status: 201 })]);
  try {
    const listening = () => page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('듣고 있어요'));
    await page.locator('[data-log-target="voice-mode-toggle"]').click();
    await listening();
    await page.locator('[data-log-target="review-open"][data-armed="true"]').click();
    await page.waitForFunction(() => window.ttsFakes.utterances.some(utterance => utterance.text === '담은 메뉴 1개, 총 주문 금액 3,500원이에요. 이대로 주문할까요?'));
    await listening();
    await page.locator('[data-log-target="cart:americano:아이스:increase"]').click();
    // 앞의 질문은 바뀌기 전 장바구니의 것이라, 바뀐 수와 금액으로 다시 묻습니다.
    await page.waitForFunction(() => window.ttsFakes.utterances.some(utterance => utterance.text === '담은 메뉴 2개, 총 주문 금액 7,000원이에요. 이대로 주문할까요?'));
    await listening();
    await page.evaluate(() => window.voiceFakes.at(-1).final('네'));
    await page.locator('.order-number').getByText('DEMO-042').waitFor();
    assert.equal(fixture.requests.find(request => request.path.endsWith('/orders')).body.expected_version, 2, '다시 물은 장바구니로 주문');
    assert.equal(voicePosts(fixture).length, 0);
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('한 세션의 대답은 한 순서로 보낸다: 받아들임이 늦게 답해도 [원래대로]의 되돌림은 그 뒤에 나가고, 앞의 요청이 실패해도 다음 요청을 보낸다', async () => {
  const session = 'react-order';
  const { browser, page, errors, fixture } = await open(bootstrap(session));
  try {
    const arrivals = [];
    let answerFirst;
    const firstAnswered = new Promise(resolve => { answerFirst = resolve; });
    await page.route('**/support-reactions', async route => {
      arrivals.push(route.request().postDataJSON().reaction);
      // 첫 요청(받아들임)은 늦게, 실패로 답합니다.
      if (arrivals.length === 1) { await firstAnswered; return route.fulfill({ status: 500, contentType: 'application/json', body: '{"detail":"late"}' }); }
      await route.fulfill({ status: 204, body: '' });
    });
    await answerFeatures(page, () => decided(session, 'large_text', 'large_text', 'd0001'));
    await askCard(page).getByText('글자와 버튼을 크게 해 드릴까요?').waitFor();
    await page.locator('.support-confirm-actions[data-armed="true"]').waitFor();
    await page.locator('[data-log-target="support-confirm:accept"]').click();
    await page.locator('[data-log-target="support-undo"]').click();
    await page.waitForTimeout(500);
    assert.deepEqual(arrivals, ['accept'], '받아들임이 답하기 전에는 되돌림을 보내지 않음');
    assert.doesNotMatch(await page.locator('.kiosk').getAttribute('class'), /large-text/, '화면은 기다리지 않고 되돌림');
    answerFirst();
    for (let i = 0; i < 50 && arrivals.length < 2; i++) await page.waitForTimeout(100);
    assert.deepEqual(arrivals, ['accept', 'revert']);
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('대답하지 않은 1-1 카드 밖의 [처음으로]를 누르면 [아니요]로 닫고, 그 창을 [계속 주문하기]·Esc로 닫아도 말로 주문을 다시 켜지 않는다', async () => {
  for (const close of ['cancel', 'escape']) {
    const session = `voice-ask-restart-${close}`;
    const { browser, page, errors, fixture } = await open(bootstrap(session));
    try {
      await answerFeatures(page, () => decided(session, 'voice_order'));
      await askedAndListening(page);
      await page.locator('.support-confirm-actions[data-armed="true"]').waitFor();
      await page.locator('[data-log-target="order-restart"][data-armed="true"]').click();
      const restart = page.locator('dialog[aria-labelledby="restart-title"][open]');
      await restart.waitFor();
      assert.equal(await askCard(page).count(), 0);
      await page.locator('[data-log-target="order-restart-cancel"][data-armed="true"]').waitFor();
      if (close === 'cancel') await page.locator('[data-log-target="order-restart-cancel"]').click();
      else await page.keyboard.press('Escape');
      await restart.waitFor({ state: 'hidden' });
      await page.waitForTimeout(300);
      assert.equal(await voiceOn(page), 'false', `${close}: 거절한 말로 주문은 다시 켜지 않음`);
      assert.equal(await page.locator('.voice-mode-control').count(), 0);
      assert.equal(voicePosts(fixture).length, 0);
      fixture.verify(); assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  }
});

test('다음 동작 강조([주문 확인])는 말로 주문이 듣는 동안 띄우지 않고, 듣기가 끝난 뒤 backend가 아직 붙잡고 있으면 고리와 한 줄을 띄운다', async () => {
  const session = 'ring-while-listening';
  const steps = bootstrap(session); steps[2].body = cartResponse(session, 1, [iced()]);
  const { browser, page, errors, fixture } = await open(steps);
  try {
    let reply = null;
    const none = { session_id: session, ai_available: false, states: null, model_version: null,
      support: { preset: 'none', requires_confirmation: false, decided_by: 'rule_placeholder' } };
    const bodies = await answerFeatures(page, () => reply ?? none);
    await page.locator('[data-log-target="voice-mode-toggle"]').click();
    await page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('듣고 있어요'));
    reply = highlighted(session, 'review-open', 'd0001');
    await untilMore(page, bodies, 2);
    const line = page.locator('.popup-place .cart-notice:not([hidden])').filter({ hasText: "아래 '주문 확인'을 눌러 주세요" });
    assert.equal(await page.locator('.hint-ring').count(), 0, '듣는 동안은 고리 없음');
    assert.equal(await line.count(), 0, '듣는 동안은 한 줄 없음');
    await page.evaluate(() => window.voiceFakes.at(-1).fail('no-speech'));
    await page.locator('[data-log-target="review-open"].hint-ring').waitFor();
    await line.waitFor();
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('주문 확인의 질문을 읽지 못하면(재생 실패) 듣기는 하되 "네"로는 주문하지 않고 서버에 보내며, "주문해 주세요"는 주문한다', async () => {
  const session = 'voice-review-unplayed';
  const cart = cartResponse(session, 1, [iced()]);
  const steps = bootstrap(session); steps[2].body = cart;
  const { browser, page, errors, fixture } = await open([...steps, voicePost(session), voiceGet(session, voiceStatus('completed')),
    mutation(session, '/orders', orderResponse(cart), { status: 201 })], url, true);
  try {
    const listening = () => page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('듣고 있어요'));
    await page.locator('[data-log-target="voice-mode-toggle"]').click();
    await listening();
    await page.locator('[data-log-target="review-open"][data-armed="true"]').click();
    await page.waitForFunction(() => window.ttsFakes.playing?.text?.includes('이대로 주문할까요?'));
    // 재생이 실패합니다(음성 합성의 오류): 질문은 끝까지 들리지 않았습니다.
    await page.evaluate(() => { const utterance = window.ttsFakes.playing; window.ttsFakes.playing = null; utterance.onerror?.({ error: 'synthesis-failed' }); });
    await listening();
    await page.evaluate(() => window.voiceFakes.at(-1).final('네'));
    for (let i = 0; i < 50 && voicePosts(fixture).length < 1; i++) await page.waitForTimeout(100);
    assert.deepEqual(voicePosts(fixture).map(request => request.body.text), ['네'], '듣지 못한 질문의 "네"는 주문이 아니라 서버로');
    await page.locator('[data-log-target="voice-listen"]').click();
    await page.evaluate(() => window.voiceFakes.at(-1).final('주문해 주세요'));
    await page.locator('.order-number').getByText('DEMO-042').waitFor();
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('답이 오지 않는 대답 알림은 세션 요청의 시간 제한(ORDER_REQUEST_TIMEOUT_MS)이 지나면 끝으로 보고, 그 뒤의 되돌림을 보낸다', async () => {
  const session = 'react-hang';
  const { browser, page, errors, fixture } = await open(bootstrap(session));
  try {
    const arrivals = [];
    // 첫 요청(받아들임)에는 답하지 않습니다.
    await page.route('**/support-reactions', async route => {
      arrivals.push(route.request().postDataJSON().reaction);
      if (arrivals.length === 1) return;
      await route.fulfill({ status: 204, body: '' });
    });
    await answerFeatures(page, () => decided(session, 'large_text', 'large_text', 'd0001'));
    await askCard(page).getByText('글자와 버튼을 크게 해 드릴까요?').waitFor();
    await page.locator('.support-confirm-actions[data-armed="true"]').waitFor();
    await page.locator('[data-log-target="support-confirm:accept"]').click();
    await page.locator('[data-log-target="support-undo"]').click();
    await page.waitForTimeout(1000);
    assert.deepEqual(arrivals, ['accept'], '시간 제한 전에는 앞 요청을 기다림');
    for (let i = 0; i < 250 && arrivals.length < 2; i++) await page.waitForTimeout(100);
    assert.deepEqual(arrivals, ['accept', 'revert'], '시간 제한 뒤에는 되돌림을 보냄');
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('음성 요청이 처리 중일 때 열린 2-2 창을 [이어서 주문]으로 닫은 뒤 서버가 그 요청을 끝내 장바구니를 바꾸면, 누르지 않아도 바뀐 장바구니를 보이고 그때까지 주문 조작을 받지 않는다', async () => {
  const session = 'voice-restart-settle';
  const steps = bootstrap(session); steps[2].body = cartResponse(session, 1, [iced()]);
  const { browser, page, errors, fixture } = await open([...steps, voicePost(session),
    { method: 'GET', path: `/api/v1/sessions/${session}/cart`, body: cartResponse(session, 2, [iced(2)]) }]);
  try {
    // 음성 요청은 받아들여졌고(202), 서버는 아직 처리 중입니다(상태 조회가 풀어 줄 때까지 답하지 않음).
    let finish;
    const finished = new Promise(resolve => { finish = resolve; });
    await page.route('**/voice/requests/voice-1', async route => {
      await finished;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(voiceStatus('completed', { actions: ['cart_updated'] })) }).catch(() => {});
    });
    let swap = false;
    const none = { session_id: session, ai_available: false, states: null, model_version: null,
      support: { preset: 'none', requires_confirmation: false, decided_by: 'rule_placeholder' } };
    await answerFeatures(page, () => swap ? decided(session, 'continue_or_new_order') : none);
    await page.locator('[data-log-target="voice-mode-toggle"]').click();
    await page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('듣고 있어요'));
    await page.evaluate(() => window.voiceFakes.at(-1).final('아이스 아메리카노 하나 더 주세요'));
    await page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('알아듣는 중이에요'));
    swap = true;
    const restart = page.locator('dialog[aria-labelledby="restart-title"][open]');
    await restart.waitFor();
    await page.locator('[data-log-target="order-restart-cancel"][data-armed="true"]').click();
    await restart.waitFor({ state: 'hidden' });
    await page.waitForTimeout(500);
    assert.match(await page.locator('.total').innerText(), /3,500원/, '서버가 아직 처리 중');
    assert.equal(await page.locator('[data-log-target="review-open"]').isDisabled(), true, '그 요청이 끝날 때까지 주문 조작을 받지 않음');
    finish();
    await page.locator('.total').getByText('7,000원').waitFor();
    await page.locator('[data-log-target="review-open"]:not([disabled])').waitFor();
    await page.waitForFunction(() => document.querySelector('[data-log-target="voice-mode-toggle"]').getAttribute('aria-checked') === 'true');
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

// 음성 요청이 처리 중인 채 2-2 창을 [이어서 주문]으로 닫고(결과를 기다리는 이어 가기가 남음) [처음으로]로 창을 다시 엽니다.
async function settleThenReopen(page, session) {
  let finish;
  const finished = new Promise(resolve => { finish = resolve; });
  await page.route('**/voice/requests/voice-1', async route => {
    await finished;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(voiceStatus('completed', { actions: ['cart_updated'] })) }).catch(() => {});
  });
  let swap = false;
  const none = { session_id: session, ai_available: false, states: null, model_version: null,
    support: { preset: 'none', requires_confirmation: false, decided_by: 'rule_placeholder' } };
  await answerFeatures(page, () => swap ? decided(session, 'continue_or_new_order') : none);
  await page.locator('[data-log-target="voice-mode-toggle"]').click();
  await page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('듣고 있어요'));
  await page.evaluate(() => window.voiceFakes.at(-1).final('아이스 아메리카노 하나 더 주세요'));
  await page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('알아듣는 중이에요'));
  swap = true;
  const restart = page.locator('dialog[aria-labelledby="restart-title"][open]');
  await restart.waitFor();
  await page.locator('[data-log-target="order-restart-cancel"][data-armed="true"]').click();
  await restart.waitFor({ state: 'hidden' });
  await page.locator('[data-log-target="order-restart"][data-armed="true"]').click();
  await restart.waitFor();
  return { finish, restart };
}

test('결과를 기다리는 동안 [처음으로]를 다시 열어 [처음부터 주문하기]를 누르면, 앞의 이어 가기는 거두고 새 세션·빈 장바구니로 시작한다', async () => {
  const session = 'voice-settle-new-order';
  const steps = bootstrap(session); steps[2].body = cartResponse(session, 1, [iced()]);
  const { browser, page, errors, fixture } = await open([...steps, voicePost(session), ...bootstrap('voice-settle-next')]);
  try {
    const { finish } = await settleThenReopen(page, session);
    await page.locator('[data-log-target="order-restart-confirm"][data-armed="true"]').click();
    await page.waitForFunction(() => window.kioskTouchLogDraft.read().serverSessionId === 'voice-settle-next');
    assert.match(await page.locator('.total').innerText(), /^총 주문 금액\s*0원$/, '새 세션의 빈 장바구니');
    finish();
    await page.waitForTimeout(500);
    assert.equal(await voiceOn(page), 'false');
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('결과를 기다리는 동안 [처음으로]를 다시 열고 그 창이 열린 사이에 요청이 끝나면 말로 주문을 켜지 않고, 그 창을 [계속 주문하기]로 닫으면 켠다', async () => {
  const session = 'voice-settle-reopen';
  const steps = bootstrap(session); steps[2].body = cartResponse(session, 1, [iced()]);
  const { browser, page, errors, fixture } = await open([...steps, voicePost(session),
    { method: 'GET', path: `/api/v1/sessions/${session}/cart`, body: cartResponse(session, 2, [iced(2)]) }]);
  try {
    const { finish, restart } = await settleThenReopen(page, session);
    finish();
    await page.locator('.total').getByText('7,000원').waitFor();
    await page.waitForTimeout(300);
    assert.equal(await restart.count(), 1, '두 번째 창은 그대로 열려 있음');
    assert.equal(await voiceOn(page), 'false', '창이 열린 동안 말로 주문을 켜지 않음');
    await page.locator('[data-log-target="order-restart-cancel"][data-armed="true"]').click();
    await restart.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.querySelector('[data-log-target="voice-mode-toggle"]').getAttribute('aria-checked') === 'true');
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('처음으로 창이 끊은 음성 요청의 결과를 기다리는 동안에는 마이크 버튼을 누를 수 없고, 결과가 나오면 다시 누를 수 있다', async () => {
  const session = 'voice-settle-mic';
  const steps = bootstrap(session); steps[2].body = cartResponse(session, 1, [iced()]);
  const { browser, page, errors, fixture } = await open([...steps, voicePost(session),
    { method: 'GET', path: `/api/v1/sessions/${session}/cart`, body: cartResponse(session, 2, [iced(2)]) }]);
  try {
    const { finish, restart } = await settleThenReopen(page, session);
    await page.locator('[data-log-target="order-restart-cancel"][data-armed="true"]').click();
    await restart.waitFor({ state: 'hidden' });
    const toggle = page.locator('[data-log-target="voice-mode-toggle"]');
    assert.equal(await toggle.isDisabled(), true, '결과를 기다리는 동안');
    finish();
    await page.locator('.total').getByText('7,000원').waitFor();
    await page.locator('[data-log-target="voice-mode-toggle"]:not([disabled])').waitFor();
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('주문 확인의 질문을 중단한 뒤 "마지막 안내 다시 듣기"로 끝까지 들으면 그 질문에 한 "네"로 주문한다', async () => {
  const session = 'voice-review-replay';
  const cart = cartResponse(session, 1, [iced()]);
  const steps = bootstrap(session); steps[2].body = cart;
  const { browser, page, errors, fixture } = await open([...steps, mutation(session, '/orders', orderResponse(cart), { status: 201 })], url, true);
  try {
    const listening = () => page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('듣고 있어요'));
    await page.locator('[data-log-target="voice-mode-toggle"]').click();
    await listening();
    await page.locator('[data-log-target="review-open"][data-armed="true"]').click();
    await page.waitForFunction(() => window.ttsFakes.playing?.text?.includes('이대로 주문할까요?'));
    await page.locator('[data-log-target="voice-reply-stop"]').click();
    await page.locator('[data-log-target="voice-reply-replay"]').click();
    await page.waitForFunction(() => window.ttsFakes.playing?.text?.includes('이대로 주문할까요?'));
    await page.evaluate(() => window.ttsFakes.finish());
    await page.locator('[data-log-target="voice-listen"]').click();
    await listening();
    await page.evaluate(() => window.voiceFakes.at(-1).final('네'));
    await page.locator('.order-number').getByText('DEMO-042').waitFor();
    assert.equal(voicePosts(fixture).length, 0);
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('말로 담은 뒤(completed, cart_updated) 장바구니 반영을 소리로 알리고 다시 들어, [다시 말하기]를 누르지 않고 "주문 확인해 주세요"로 주문 확인에 간다', async () => {
  const session = 'voice-continue';
  const added = cartResponse(session, 1, [iced()]);
  const { browser, page, errors, fixture } = await open([...bootstrap(session), voicePost(session),
    voiceGet(session, voiceStatus('completed', { actions: ['cart_updated'], tool_calls: [{ tool: 'add_cart_item', arguments: { product_id: 'americano', temperature: 'iced', quantity: 1 } }] })),
    { method: 'GET', path: `/api/v1/sessions/${session}/cart`, body: added }]);
  try {
    const listening = () => page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('듣고 있어요'));
    await page.locator('[data-log-target="voice-mode-toggle"]').click();
    await listening();
    await page.evaluate(() => window.voiceFakes.at(-1).final('아이스 아메리카노 한 잔 주세요'));
    await page.waitForFunction(() => window.ttsFakes.utterances.some(utterance => utterance.text === '음성 주문을 장바구니에 반영했어요.'));
    await page.locator('.total').getByText('3,500원').waitFor();
    await listening();
    assert.deepEqual(await page.evaluate(() => window.ttsFakes.overlaps), [], '읽는 동안 마이크를 열지 않음');
    await page.evaluate(() => window.voiceFakes.at(-1).final('주문 확인해 주세요'));
    await page.locator('[data-log-target="simulate-payment"]').waitFor();
    assert.equal(await page.locator('main h1').innerText(), '주문 확인');
    assert.deepEqual(voicePosts(fixture).map(request => request.body.text), ['아이스 아메리카노 한 잔 주세요']);
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('음성 요청이 처리 중일 때 [주문 확인]으로 가도 그 요청을 끝까지 따라가고, 그동안 [주문하기]를 누를 수 없으며, 결과가 장바구니를 바꾸면 바뀐 수와 금액으로 한 번 묻는다', async () => {
  const session = 'voice-review-follow';
  const steps = bootstrap(session); steps[2].body = cartResponse(session, 1, [iced()]);
  // 준비한 흐름에 주문 요청이 없으므로, 요청이 끝나기 전에 주문이 나가면 fixture.verify()가 실패합니다.
  const { browser, page, errors, fixture } = await open([...steps, voicePost(session),
    { method: 'GET', path: `/api/v1/sessions/${session}/cart`, body: cartResponse(session, 2, [iced(2)]) }]);
  try {
    // 음성 요청은 받아들여졌고(202), 서버는 아직 처리 중입니다(상태 조회가 풀어 줄 때까지 답하지 않음).
    let finish;
    const finished = new Promise(resolve => { finish = resolve; });
    await page.route('**/voice/requests/voice-1', async route => {
      await finished;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(voiceStatus('completed', { actions: ['cart_updated'] })) }).catch(() => {});
    });
    const questions = async () => (await spoken(page)).filter(text => text.includes('이대로 주문할까요?'));
    await page.locator('[data-log-target="voice-mode-toggle"]').click();
    await page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('듣고 있어요'));
    await page.evaluate(() => window.voiceFakes.at(-1).final('아이스 아메리카노 하나 더 주세요'));
    await page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('알아듣는 중이에요'));
    await page.locator('[data-log-target="review-open"][data-armed="true"]').click();
    const submit = page.locator('[data-log-target="simulate-payment"]');
    await submit.waitFor();
    await page.waitForTimeout(600);
    assert.equal(await submit.isDisabled(), true, '그 요청이 끝날 때까지 [주문하기]를 누를 수 없음');
    await page.evaluate(() => document.querySelector('[data-log-target="simulate-payment"]').click());
    assert.match(await page.locator('.voice-state').innerText(), /알아듣는 중이에요/, '주문 확인에 와도 그 요청을 버리지 않음');
    assert.deepEqual(await questions(), [], '요청이 끝나기 전에는 묻지 않음');
    finish();
    const question = '담은 메뉴 2개, 총 주문 금액 7,000원이에요. 이대로 주문할까요?';
    await page.waitForFunction(text => window.ttsFakes.utterances.some(utterance => utterance.text === text), question);
    await page.locator('[data-log-target="simulate-payment"]:not([disabled])').waitFor();
    await page.locator('.total').getByText('7,000원').waitFor();
    await page.waitForTimeout(600);
    assert.deepEqual(await questions(), [question], '바뀐 장바구니로 한 번만 물음');
    assert.equal(fixture.requests.filter(request => request.path.endsWith('/orders')).length, 0, '주문 요청이 나가지 않음');
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

// 손님이 말로 주문을 끄는 세 길입니다: 마이크 버튼, 화면 도움의 [화면 읽기], 페이지 숨김(숨겼다가 다시 보임).
async function turnVoiceOff(page, off) {
  if (off === 'mic') await page.locator('[data-log-target="voice-mode-toggle"]').click();
  else if (off === 'read-aloud') {
    await page.locator('[data-log-target="support-toggle"]').click();
    await page.locator('[data-log-target="read-aloud-toggle"]').click();
    await page.locator('[data-log-target="support-close"]').click();
  } else {
    for (const state of ['hidden', 'visible']) {
      await page.evaluate(value => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value });
        document.dispatchEvent(new Event('visibilitychange'));
      }, state);
    }
  }
}

test('음성 요청이 처리 중일 때 손님이 말로 주문을 끄면(마이크 버튼·[화면 읽기]·페이지 숨김) 마이크는 바로 끄되 그 요청을 끝까지 따라가 결과를 반영할 때까지 주문하지 않고, 반영한 뒤에는 바뀐 장바구니 버전으로 주문한다', async () => {
  // 크게 보기(큰 글씨 + 큰 버튼)와 낮은 화면에서는 장바구니가 [담은 메뉴 보기] 뒤에 있어 그 창의 [주문 확인]도 봅니다.
  for (const [off, settings] of [['mic', []], ['read-aloud', []], ['hidden', []], ['mic', ['largeText', 'largeButton']], ['read-aloud', ['lowScreen']]]) {
    const name = [off, ...settings].join('+');
    const session = `voice-off-follow-${name.replaceAll('+', '-')}`;
    const steps = bootstrap(session); steps[2].body = cartResponse(session, 1, [iced()]);
    const after = cartResponse(session, 2, [iced(2)]);
    // 준비한 흐름의 주문 요청은 바뀐 장바구니를 읽은 뒤의 하나뿐이라, 요청이 끝나기 전에 주문이 나가면 fixture.verify()가 실패합니다.
    const { browser, page, errors, fixture } = await open([...steps, voicePost(session),
      { method: 'GET', path: `/api/v1/sessions/${session}/cart`, body: after }, mutation(session, '/orders', orderResponse(after), { status: 201 })]);
    try {
      // 음성 요청은 받아들여졌고(202), 서버는 아직 처리 중입니다(상태 조회가 풀어 줄 때까지 답하지 않음).
      let finish;
      const finished = new Promise(resolve => { finish = resolve; });
      await page.route('**/voice/requests/voice-1', async route => {
        await finished;
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(voiceStatus('completed', { actions: ['cart_updated'] })) }).catch(() => {});
      });
      if (settings.length) {
        await page.locator('[data-log-target="support-toggle"]').click();
        for (const setting of settings) await page.locator(`[data-log-target="support:${setting}"]`).click();
        await page.locator('[data-log-target="support-close"]').click();
      }
      await page.locator('[data-log-target="voice-mode-toggle"]').click();
      await page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('듣고 있어요'));
      await page.evaluate(() => window.voiceFakes.at(-1).final('아이스 아메리카노 하나 더 주세요'));
      await page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('알아듣는 중이에요'));
      await turnVoiceOff(page, off);
      assert.equal(await voiceOn(page), 'false', `${name}: 말로 주문은 바로 꺼짐`);
      await page.waitForTimeout(600);
      assert.equal(await page.locator('[data-log-target="review-open"]').isDisabled(), true, `${name}: 결과를 반영할 때까지 [주문 확인]을 누를 수 없음`);
      await page.evaluate(() => document.querySelector('[data-log-target="review-open"]').click());
      if (await page.locator('[data-log-target="cart-sheet-open"]').count()) {
        await page.locator('[data-log-target="cart-sheet-open"]').click();
        const sheetReview = page.locator('dialog[open] [data-log-target="cart-sheet-review"]');
        await sheetReview.waitFor();
        assert.equal(await sheetReview.isDisabled(), true, `${name}: 장바구니 창의 [주문 확인]도 누를 수 없음`);
        await page.evaluate(() => document.querySelector('dialog[open] [data-log-target="cart-sheet-review"]').click());
        await page.locator('[data-log-target="cart-sheet-close"]').click();
      }
      assert.equal(await page.locator('[data-log-target="simulate-payment"]').count(), 0, `${name}: 눌러도 주문 확인으로 가지 않음`);
      assert.equal(await page.locator('[data-log-target="voice-mode-toggle"]').isDisabled(), true, `${name}: 결과를 기다리는 동안 마이크 버튼을 누를 수 없음`);
      assert.equal(fixture.requests.filter(request => request.path.endsWith('/orders')).length, 0, `${name}: 결과 전 주문 요청 0건`);
      finish();
      // 결과가 장바구니를 바꾸면 장바구니를 다시 읽은 뒤에야 [주문 확인]을 누를 수 있습니다(fixture.verify()가 읽기 → 주문 순서를 확인).
      await page.locator('[data-log-target="review-open"][data-armed="true"]:not([disabled])').click();
      await page.locator('[data-log-target="simulate-payment"][data-armed="true"]:not([disabled])').click();
      await page.locator('.order-number').getByText('DEMO-042').waitFor();
      assert.equal(fixture.requests.find(request => request.path.endsWith('/orders')).body.expected_version, 2, `${name}: 다시 읽은 장바구니 버전으로 주문`);
      assert.deepEqual(voicePosts(fixture).map(request => request.body.text), ['아이스 아메리카노 하나 더 주세요'], name);
      fixture.verify(); assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  }
});

test('음성 요청이 처리 중일 때 터치 요청이 확인 대기(503)로 끝나 말로 주문이 꺼져도 그 요청을 끝까지 따라가, [주문 반영 확인]으로 터치 요청을 확인한 뒤에도 음성 결과를 반영할 때까지 주문하지 않는다', async () => {
  const session = 'voice-off-follow-uncertain';
  const steps = bootstrap(session); steps[2].body = cartResponse(session, 1, [iced()]);
  const touched = cartResponse(session, 2, [iced(2)]), after = cartResponse(session, 3, [iced(3)]);
  // 수량 [+]의 첫 응답은 503이라 확인 대기(uncertain)가 되고, [주문 반영 확인]이 같은 요청을 다시 보내 2개가 됩니다.
  // 준비한 흐름의 주문 요청은 음성 결과 뒤에 장바구니를 다시 읽은 다음의 하나뿐입니다.
  const { browser, page, errors, fixture } = await open([...steps, voicePost(session),
    mutation(session, '/cart/items/item-iced', { detail: 'unavailable' }, { method: 'PATCH', status: 503 }),
    mutation(session, '/cart/items/item-iced', touched, { method: 'PATCH' }),
    { method: 'GET', path: `/api/v1/sessions/${session}/cart`, body: after }, mutation(session, '/orders', orderResponse(after), { status: 201 })]);
  try {
    let finish;
    const finished = new Promise(resolve => { finish = resolve; });
    await page.route('**/voice/requests/voice-1', async route => {
      await finished;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(voiceStatus('completed', { actions: ['cart_updated'] })) }).catch(() => {});
    });
    await page.locator('[data-log-target="voice-mode-toggle"]').click();
    await page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('듣고 있어요'));
    await page.evaluate(() => window.voiceFakes.at(-1).final('아이스 아메리카노 하나 더 주세요'));
    await page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('알아듣는 중이에요'));
    await page.locator('[data-log-target="cart:americano:아이스:increase"]').click();
    await page.locator('[data-log-target="order-result-retry"]:not([disabled])').waitFor();
    assert.equal(await voiceOn(page), 'false', '확인 대기가 되면 말로 주문은 꺼짐');
    await page.locator('[data-log-target="order-result-retry"]').click();
    await page.locator('.total').getByText('7,000원').waitFor();
    await page.waitForTimeout(600);
    assert.equal(await page.locator('[data-log-target="review-open"]').isDisabled(), true, '터치 요청을 확인한 뒤에도 음성 결과를 반영할 때까지 [주문 확인]을 누를 수 없음');
    await page.evaluate(() => document.querySelector('[data-log-target="review-open"]').click());
    assert.equal(await page.locator('[data-log-target="simulate-payment"]').count(), 0);
    assert.equal(fixture.requests.filter(request => request.path.endsWith('/orders')).length, 0, '결과 전 주문 요청 0건');
    finish();
    await page.locator('[data-log-target="review-open"][data-armed="true"]:not([disabled])').click();
    await page.locator('[data-log-target="simulate-payment"][data-armed="true"]:not([disabled])').click();
    await page.locator('.order-number').getByText('DEMO-042').waitFor();
    assert.equal(fixture.requests.find(request => request.path.endsWith('/orders')).body.expected_version, 3, '다시 읽은 장바구니 버전으로 주문');
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

// 프론트 리뷰의 순서입니다: 아이스 아메리카노 1개가 담긴 채 "하나 더 주세요"가 202로 접수되고, 모의 서버가 상태 조회의 응답을 붙잡아 둡니다.
// 말로 주문을 끈 뒤 상태 조회가 요청의 시간 제한으로 끊겨도 접수된 요청은 끝난 것이 아니므로, 서버가 끝났다고 답할 때까지 주문을 받지 않습니다.
// menu: 메뉴에서 마이크 버튼으로 끕니다([주문 확인]). review: 말로 주문을 켠 채 주문 확인에 온 뒤 페이지를 숨겨 끕니다([주문하기]).
test('말로 주문을 끈 뒤 상태 조회가 요청의 시간 제한(VOICE_REQUEST_TIMEOUT_MS)을 넘겨 답하지 않는 동안에는 [주문 확인]도 [주문하기]도 누를 수 없고 주문 요청이 0건이며, 서버가 완료를 답하면 장바구니를 다시 읽어 그 버전으로 한 번 주문한다', async () => {
  for (const where of ['menu', 'review']) {
    const session = `voice-off-held-${where}`;
    const before = cartResponse(session, 1, [iced()]), after = cartResponse(session, 2, [iced(2)]);
    const steps = bootstrap(session); steps[2].body = before;
    const { browser, page, errors, fixture } = await open([...steps, voicePost(session), mutation(session, '/orders', orderResponse(after), { status: 201 })]);
    try {
      // 상태 조회는 풀어 줄 때까지 답하지 않고, 풀어 주면 완료(cart_updated)를 답합니다. 장바구니를 물으면 그때까지는 이전 장바구니(1개, 버전 1)로,
      // 풀어 준 뒤에는 바뀐 장바구니(2개, 버전 2)로 답합니다.
      let release, released = false, statusAsked = 0;
      const releasing = new Promise(resolve => { release = () => { released = true; resolve(); }; });
      await page.route('**/voice/requests/voice-1', async route => {
        statusAsked += 1;
        await releasing;
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(voiceStatus('completed', { actions: ['cart_updated'] })) }).catch(() => {});
      });
      const cartAnswers = [];
      await page.route(`**/api/v1/sessions/${session}/cart`, async route => {
        const cart = released ? after : before;
        cartAnswers.push(cart.version);
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(cart) });
      });
      const orders = () => fixture.requests.filter(request => request.path.endsWith('/orders'));
      const review = page.locator('[data-log-target="review-open"]'), submit = page.locator('[data-log-target="simulate-payment"]');
      await page.locator('[data-log-target="voice-mode-toggle"]').click();
      await page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('듣고 있어요'));
      await page.evaluate(() => window.voiceFakes.at(-1).final('하나 더 주세요'));
      await page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('알아듣는 중이에요'));
      if (where === 'review') { await page.locator('[data-log-target="review-open"][data-armed="true"]').click(); await submit.waitFor(); }
      await turnVoiceOff(page, where === 'menu' ? 'mic' : 'hidden');
      // 말로 주문은 바로 꺼집니다(메뉴: 마이크 버튼의 상태, 주문 확인: 말로 주문 영역이 사라짐).
      if (where === 'menu') assert.equal(await voiceOn(page), 'false', `${where}: 말로 주문은 바로 꺼짐`);
      else assert.equal(await page.locator('.voice-mode-control').count(), 0, `${where}: 말로 주문은 바로 꺼짐`);
      // 답이 없는 상태 조회는 요청의 시간 제한으로 끊기고, 화면은 조회 간격 뒤에 다시 묻습니다. 세 번째 조회가 올 때까지(앞의 두 조회가 시간
      // 제한으로 끊긴 뒤까지: 10초 + 1초가 두 번) 0.5초마다 봅니다. 화면이 다시 묻지 않으면 1분 뒤에 실패로 끝냅니다.
      let looks = 0;
      while (statusAsked < 3) {
        looks += 1;
        assert(looks <= 120, `${where}: 1분 안에 세 번째 상태 조회가 오지 않음(조회 ${statusAsked}번)`);
        if (where === 'menu') {
          assert.equal(await review.isDisabled(), true, `${where}: 접수된 요청이 끝났다는 답 전에는 [주문 확인]을 누를 수 없음(조회 ${statusAsked}번째)`);
          await page.evaluate(() => document.querySelector('[data-log-target="review-open"]').click());
          assert.equal(await submit.count(), 0, `${where}: 눌러도 주문 확인으로 가지 않음`);
        } else {
          assert.equal(await submit.isDisabled(), true, `${where}: 접수된 요청이 끝났다는 답 전에는 [주문하기]를 누를 수 없음(조회 ${statusAsked}번째)`);
          await page.evaluate(() => document.querySelector('[data-log-target="simulate-payment"]').click());
        }
        assert.equal(orders().length, 0, `${where}: 그동안 주문 요청 0건`);
        await page.waitForTimeout(500);
      }
      assert(looks > 1, `${where}: 여러 번 봄(${looks}번)`);
      assert.equal(orders().length, 0, `${where}: 상태 조회 두 번이 시간 제한으로 끊긴 뒤에도 주문 요청 0건`);
      release();
      // 완료를 답하면 장바구니를 다시 읽은 뒤에야 주문 조작을 받습니다.
      await page.locator('.total').getByText('7,000원').waitFor();
      if (where === 'menu') await page.locator('[data-log-target="review-open"][data-armed="true"]:not([disabled])').click();
      await page.locator('[data-log-target="simulate-payment"][data-armed="true"]:not([disabled])').click();
      await page.locator('.order-number').getByText('DEMO-042').waitFor();
      assert.deepEqual(orders().map(request => request.body.expected_version), [2], `${where}: 다시 읽은 장바구니 버전으로 한 번 주문`);
      assert.equal(cartAnswers.at(-1), 2, `${where}: 완료 뒤 장바구니를 다시 읽음`);
      assert.deepEqual(voicePosts(fixture).map(request => request.body.text), ['하나 더 주세요'], where);
      fixture.verify(); assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  }
});

test('말로 주문을 켠 채 주문 확인에 온 뒤 서버가 상태 조회마다 처리 중이라고 답하면, 그 답이 15초를 넘겨 이어져도 [주문하기]를 누를 수 없고 묻지도 않으며 주문 요청이 0건이고, 완료를 답하면 바뀐 장바구니로 한 번 물어 그 버전으로 한 번 주문한다', async () => {
  const session = 'voice-review-processing';
  const steps = bootstrap(session); steps[2].body = cartResponse(session, 1, [iced()]);
  const after = cartResponse(session, 2, [iced(2)]);
  // 준비한 흐름의 주문 요청은 바뀐 장바구니를 읽은 뒤의 하나뿐이라, 그 전에 주문이 나가면 fixture.verify()가 실패합니다.
  const { browser, page, errors, fixture } = await open([...steps, voicePost(session),
    { method: 'GET', path: `/api/v1/sessions/${session}/cart`, body: after }, mutation(session, '/orders', orderResponse(after), { status: 201 })]);
  try {
    // backend 리뷰의 순서입니다: 서버는 요청을 받았고(202) 상태 조회마다 처리 중이라고 답합니다. 끝내면 완료(cart_updated)를 답합니다.
    let polls = 0, finished = false;
    await page.route('**/voice/requests/voice-1', async route => {
      polls += 1;
      await route.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify(finished ? voiceStatus('completed', { actions: ['cart_updated'] }) : voiceStatus('processing')) });
    });
    const questions = async () => (await spoken(page)).filter(text => text.includes('이대로 주문할까요?'));
    const orders = () => fixture.requests.filter(request => request.path.endsWith('/orders'));
    await page.locator('[data-log-target="voice-mode-toggle"]').click();
    await page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('듣고 있어요'));
    await page.evaluate(() => window.voiceFakes.at(-1).final('하나 더 주세요'));
    await page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('알아듣는 중이에요'));
    await page.locator('[data-log-target="review-open"][data-armed="true"]').click();
    const submit = page.locator('[data-log-target="simulate-payment"]');
    await submit.waitFor();
    // 상태 조회 간격이 1초라 17번째 조회는 첫 조회 16초 뒤에 옵니다. 그때까지 0.5초마다 봅니다. 화면이 다시 묻지 않으면 1분 뒤에 실패로 끝냅니다.
    for (let looks = 1; polls < 17; looks++) {
      assert(looks <= 120, `1분 안에 17번째 상태 조회가 오지 않음(조회 ${polls}번)`);
      assert.equal(await submit.isDisabled(), true, `처리 중이라는 답이 이어지는 동안 [주문하기]를 누를 수 없음(조회 ${polls}번째)`);
      await page.evaluate(() => document.querySelector('[data-log-target="simulate-payment"]').click());
      assert.match(await page.locator('.voice-state').innerText(), /알아듣는 중이에요/, `그 요청을 버리지 않고 처리 중으로 보임(조회 ${polls}번째)`);
      assert.deepEqual(await questions(), [], '요청이 끝나기 전에는 묻지 않음');
      assert.equal(orders().length, 0, '그동안 주문 요청 0건');
      await page.waitForTimeout(500);
    }
    finished = true;
    const question = '담은 메뉴 2개, 총 주문 금액 7,000원이에요. 이대로 주문할까요?';
    await page.waitForFunction(text => window.ttsFakes.utterances.some(utterance => utterance.text === text), question);
    await page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('듣고 있어요'));
    assert.equal(orders().length, 0, '물은 뒤에도 대답 전에는 주문하지 않음');
    await page.evaluate(() => window.voiceFakes.at(-1).final('네'));
    await page.locator('.order-number').getByText('DEMO-042').waitFor();
    assert.deepEqual(orders().map(request => request.body.expected_version), [2], '바뀐 장바구니 버전으로 한 번 주문');
    assert.deepEqual(await questions(), [question], '바뀐 장바구니로 한 번만 물음');
    assert.deepEqual(voicePosts(fixture).map(request => request.body.text), ['하나 더 주세요']);
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('서버가 접수된 음성 요청이 끝났다고 답하지 않아 주문 조작이 잠긴 동안에도 [처음으로]의 [처음부터 주문하기]로 새 주문을 시작할 수 있고, 새 주문은 그 요청을 더 묻지 않는다', async () => {
  // menu-off: 메뉴에서 마이크 버튼으로 끈 뒤(주문 조작 전체가 잠김). review-on: 말로 주문을 켠 채 주문 확인에서([주문하기]가 잠김).
  for (const where of ['menu-off', 'review-on']) {
    const session = `voice-held-restart-${where}`, next = `${session}-next`;
    const steps = bootstrap(session); steps[2].body = cartResponse(session, 1, [iced()]);
    const { browser, page, errors, fixture } = await open([...steps, voicePost(session), ...bootstrap(next)]);
    try {
      // 음성 요청은 받아들여졌고(202) 상태 조회는 끝내 답하지 않습니다.
      let statusAsked = 0;
      await page.route('**/voice/requests/voice-1', () => { statusAsked += 1; });
      await page.locator('[data-log-target="voice-mode-toggle"]').click();
      await page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('듣고 있어요'));
      await page.evaluate(() => window.voiceFakes.at(-1).final('하나 더 주세요'));
      await page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('알아듣는 중이에요'));
      if (where === 'menu-off') {
        await page.locator('[data-log-target="voice-mode-toggle"]').click();
        assert.equal(await voiceOn(page), 'false');
        assert.equal(await page.locator('[data-log-target="review-open"]').isDisabled(), true, `${where}: [주문 확인]이 잠김`);
        assert.equal(await page.locator('[data-log-target="product:americano"]').isDisabled(), true, `${where}: 메뉴 담기도 잠김`);
      } else {
        await page.locator('[data-log-target="review-open"][data-armed="true"]').click();
        await page.locator('[data-log-target="simulate-payment"]').waitFor();
        assert.equal(await page.locator('[data-log-target="simulate-payment"]').isDisabled(), true, `${where}: [주문하기]가 잠김`);
      }
      const restart = page.locator('dialog[aria-labelledby="restart-title"][open]');
      await page.locator('[data-log-target="order-restart"][data-armed="true"]:not([disabled])').click();
      await restart.waitFor();
      await page.locator('[data-log-target="order-restart-confirm"][data-armed="true"]:not([disabled])').click();
      await page.waitForFunction(id => window.kioskTouchLogDraft.read().serverSessionId === id, next);
      await restart.waitFor({ state: 'hidden' });
      assert.match(await page.locator('.total').innerText(), /^총 주문 금액\s*0원$/, `${where}: 새 세션의 빈 장바구니`);
      await page.locator('[data-log-target="product:americano"]:not([disabled])').waitFor();
      await page.locator('[data-log-target="voice-mode-toggle"]:not([disabled])').waitFor();
      assert.equal(await voiceOn(page), 'false', `${where}: 말로 주문은 꺼진 채`);
      // 버린 요청은 더 묻지 않습니다(조회 간격 1초의 두 배 넘게 봄).
      const asked = statusAsked;
      await page.waitForTimeout(2500);
      assert.equal(statusAsked, asked, `${where}: 새 주문 뒤에는 앞 세션의 음성 요청을 묻지 않음`);
      fixture.verify(); assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  }
});

test('말한 주문의 접수 요청에 답이 오지 않으면 실패로 끝내지 않고 같은 키로 같은 요청을 다시 보내, 서버가 받은 뒤의 결과를 지금처럼 반영한다', async () => {
  const session = 'voice-submit-unanswered';
  const steps = bootstrap(session); steps[2].body = cartResponse(session, 1, [iced()]);
  // 첫 접수 요청은 연결이 끊겨 답이 없고(fail), 다시 보낸 요청을 서버가 받습니다(202).
  const { browser, page, errors, fixture } = await open([...steps,
    { method: 'POST', path: `/api/v1/sessions/${session}/voice/requests`, fail: true }, voicePost(session),
    voiceGet(session, voiceStatus('completed', { actions: ['cart_updated'] })),
    { method: 'GET', path: `/api/v1/sessions/${session}/cart`, body: cartResponse(session, 2, [iced(2)]) }]);
  try {
    await page.locator('[data-log-target="voice-mode-toggle"]').click();
    await page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('듣고 있어요'));
    await page.evaluate(() => window.voiceFakes.at(-1).final('하나 더 주세요'));
    await page.locator('.total').getByText('7,000원').waitFor();
    const posts = voicePosts(fixture);
    assert.equal(posts.length, 2, '답이 없던 접수 요청을 한 번 다시 보냄');
    assert(posts[0].key && posts[0].key === posts[1].key, '다시 보낼 때도 같은 Idempotency-Key');
    assert.deepEqual(posts[1].body, posts[0].body, '같은 본문');
    assert.doesNotMatch(await page.locator('.voice-mode-control').innerText(), /처리하지 못했어요/, '요청 실패 안내를 띄우지 않음');
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

// 접수 요청에 backend 앞의 프록시가 code로 답하는 모의 서버입니다(리뷰들의 경우를 화면에서 봄, 프론트 리뷰의 재현 방식은 voiceController.test.mjs의
// 모의 HTTP 응답). 모의 backend는 첫 접수 요청을 받아 접수해 두고(voice-1), 프록시는 그 202 대신 code의 HTML 오류 페이지를 화면에 넘깁니다.
// 첫 요청은 release 전까지 붙잡고, accepted 전에는 다시 보낸 요청에도 code로 답하며, 그 뒤에는 같은 키의 재전송에 처음 접수(202)를 돌려줍니다.
// 상태 조회는 완료(cart_updated)를 답합니다.
async function gatewayServer(page, code) {
  const text = { 502: 'Bad Gateway', 503: 'Service Temporarily Unavailable', 504: 'Gateway Time-out' }[code];
  const gateway = { status: code, contentType: 'text/html',
    body: `<html><head><title>${code} ${text}</title></head><body><center><h1>${code} ${text}</h1></center><hr><center>nginx</center></body></html>` };
  let release;
  const firstHeld = new Promise(resolve => { release = resolve; });
  const server = { posts: [], statusAsked: 0, accepted: false, acceptedKey: null, release };
  await page.route('**/voice/requests', async route => {
    const request = route.request();
    const key = request.headers()['idempotency-key'];
    server.posts.push({ key, body: request.postData() });
    server.acceptedKey ??= key;
    if (server.posts.length === 1) await firstHeld;
    await route.fulfill(server.accepted && key === server.acceptedKey ? { status: 202, contentType: 'application/json',
      body: JSON.stringify({ request_id: 'voice-1', status: 'accepted', accepted_at: '2026-12-04T00:00:00Z' }) } : gateway).catch(() => {});
  });
  await page.route('**/voice/requests/voice-1', async route => {
    server.statusAsked += 1;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(voiceStatus('completed', { actions: ['cart_updated'] })) });
  });
  return server;
}

// 준비한 흐름은 첫 장바구니(1개), 완료 뒤 다시 읽은 장바구니(2개, 버전 2), 그 버전의 주문입니다. 그 전에 주문이 나가면 fixture.verify()가 실패합니다.
function openGateway(session) {
  const after = cartResponse(session, 2, [iced(2)]);
  const steps = bootstrap(session); steps[2].body = cartResponse(session, 1, [iced()]);
  return open([...steps, { method: 'GET', path: `/api/v1/sessions/${session}/cart`, body: after }, mutation(session, '/orders', orderResponse(after), { status: 201 })]);
}

// 접수 요청이 네 번(첫 요청과 다시 보낸 세 번) 갈 때까지 0.5초마다 check를 부릅니다. 다시 보내는 간격은 조회 간격(1초)이고, 화면이 다시 보내지
// 않으면 20초 뒤에 실패로 끝냅니다.
async function whileResent(page, server, check) {
  let looks = 0;
  while (server.posts.length < 4) {
    looks += 1;
    assert(looks <= 40, `20초 안에 네 번째 접수 요청이 오지 않음(${server.posts.length}번)`);
    await check(server.posts.length);
    await page.waitForTimeout(500);
  }
  assert(looks > 1, `여러 번 봄(${looks}번)`);
  assert(server.posts[0].key, 'Idempotency-Key가 있음');
  assert.deepEqual([...new Set(server.posts.map(post => post.key))], [server.posts[0].key], '다시 보낼 때도 같은 Idempotency-Key');
  assert.deepEqual([...new Set(server.posts.map(post => post.body))], [server.posts[0].body], '같은 본문');
  assert.equal(server.statusAsked, 0, '접수 응답을 받기 전에는 상태를 묻지 않음');
}

const gatewayParticles = { 502: ['로', '가'], 503: ['으로', '이'], 504: ['로', '가'] };
// 백엔드 리뷰의 재현은 아래 504의 '끈 뒤' 경우입니다: backend가 첫 접수 요청을 실제로 접수했는데 프록시가 그 202 대신 504를 화면에 넘깁니다.
for (const code of [502, 503, 504]) {
  const [ro, ga] = gatewayParticles[code];
  test(`말로 주문을 끈 뒤 첫 접수 요청에 프록시가 ${code}${ro} 답하면 같은 키와 본문으로 다시 보내고, ${code}${ga} 이어지는 동안 주문 조작을 받지 않고 장바구니도 다시 읽지 않으며, 서버가 접수(202)하고 완료(cart_updated)를 답하면 장바구니를 다시 읽은 뒤에 그 버전으로 주문한다`, async () => {
    const { browser, page, errors, fixture } = await openGateway(`voice-submit-gateway-off-${code}`);
    try {
      const server = await gatewayServer(page, code);
      const carts = () => fixture.requests.filter(request => request.path.endsWith('/cart')).length;
      const orders = () => fixture.requests.filter(request => request.path.endsWith('/orders'));
      const review = page.locator('[data-log-target="review-open"]');
      await page.locator('[data-log-target="voice-mode-toggle"]').click();
      await page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('듣고 있어요'));
      await page.evaluate(() => window.voiceFakes.at(-1).final('하나 더 주세요'));
      await page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('알아듣는 중이에요'));
      for (let i = 0; i < 50 && server.posts.length < 1; i++) await page.waitForTimeout(100);
      assert.equal(server.posts.length, 1, '접수 요청이 서버에 가 있음');
      await turnVoiceOff(page, 'mic');
      assert.equal(await voiceOn(page), 'false', '말로 주문은 바로 꺼짐');
      server.release();
      await whileResent(page, server, async sent => {
        assert.equal(await review.isDisabled(), true, `${code}${ga} 이어지는 동안 [주문 확인]을 누를 수 없음(접수 요청 ${sent}번)`);
        await page.evaluate(() => document.querySelector('[data-log-target="review-open"]').click());
        assert.equal(await page.locator('[data-log-target="simulate-payment"]').count(), 0, '눌러도 주문 확인으로 가지 않음');
        assert.equal(await page.locator('[data-log-target="voice-mode-toggle"]').isDisabled(), true, '결과를 기다리는 동안 마이크 버튼을 누를 수 없음');
        assert.equal(carts(), 1, '결과 없이 끝난 것이 아니므로 장바구니를 다시 읽지 않음');
        assert.equal(orders().length, 0, `그동안 주문 요청 0건(접수 요청 ${sent}번)`);
      });
      assert.match(await page.locator('.total').innerText(), /3,500원/, '이전 장바구니 그대로');
      server.accepted = true;
      // 서버가 접수하고 완료를 답하면 장바구니를 다시 읽은 뒤에야 주문 조작을 받습니다(fixture.verify()가 읽기 → 주문 순서를 확인).
      await page.locator('.total').getByText('7,000원').waitFor();
      await page.locator('[data-log-target="review-open"][data-armed="true"]:not([disabled])').click();
      await page.locator('[data-log-target="simulate-payment"][data-armed="true"]:not([disabled])').click();
      await page.locator('.order-number').getByText('DEMO-042').waitFor();
      assert.deepEqual(orders().map(request => request.body.expected_version), [2], '다시 읽은 장바구니 버전으로 한 번 주문');
      assert.equal(server.statusAsked, 1, '접수된 뒤 상태를 물어 완료를 받음');
      fixture.verify(); assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });

  test(`말로 주문을 켠 채 주문 확인에서 첫 접수 요청에 프록시가 ${code}${ro} 답하면 같은 키와 본문으로 다시 보내고, ${code}${ga} 이어지는 동안 [주문하기]를 누를 수 없고 주문 요청이 0건이며, 서버가 접수(202)하고 완료(cart_updated)를 답하면 바뀐 장바구니 버전으로 한 번 주문한다`, async () => {
    const { browser, page, errors, fixture } = await openGateway(`voice-submit-gateway-on-${code}`);
    try {
      const server = await gatewayServer(page, code);
      const orders = () => fixture.requests.filter(request => request.path.endsWith('/orders'));
      const submit = page.locator('[data-log-target="simulate-payment"]');
      await page.locator('[data-log-target="voice-mode-toggle"]').click();
      await page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('듣고 있어요'));
      await page.evaluate(() => window.voiceFakes.at(-1).final('하나 더 주세요'));
      await page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('알아듣는 중이에요'));
      await page.locator('[data-log-target="review-open"][data-armed="true"]').click();
      await submit.waitFor();
      assert.equal(server.posts.length, 1, '접수 요청이 서버에 가 있음');
      server.release();
      await whileResent(page, server, async sent => {
        assert.equal(await submit.isDisabled(), true, `${code}${ga} 이어지는 동안 [주문하기]를 누를 수 없음(접수 요청 ${sent}번)`);
        await page.evaluate(() => document.querySelector('[data-log-target="simulate-payment"]').click());
        assert.match(await page.locator('.voice-state').innerText(), /알아듣는 중이에요/, `그 요청을 버리지 않고 처리 중으로 보임(접수 요청 ${sent}번)`);
        assert.equal(orders().length, 0, `그동안 주문 요청 0건(접수 요청 ${sent}번)`);
      });
      server.accepted = true;
      // 서버가 접수하고 완료를 답하면 장바구니를 다시 읽은 뒤에야 [주문하기]를 누를 수 있습니다(fixture.verify()가 읽기 → 주문 순서를 확인).
      await page.locator('.total').getByText('7,000원').waitFor();
      await page.locator('[data-log-target="simulate-payment"][data-armed="true"]:not([disabled])').click();
      await page.locator('.order-number').getByText('DEMO-042').waitFor();
      assert.deepEqual(orders().map(request => request.body.expected_version), [2], '바뀐 장바구니 버전으로 한 번 주문');
      assert.equal(server.statusAsked, 1, '접수된 뒤 상태를 물어 완료를 받음');
      fixture.verify(); assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

// Frontend-local rehearsal, not an invented voice API payload. Keep the production response unwired.
async function prepareSettings(page) {
  return page.evaluate(() => {
    window.finishVoiceSettings = window.kioskVoiceSettingsDraft.prepare();
    return typeof window.finishVoiceSettings === 'function';
  });
}
const finishSettings = (page, changes) => page.evaluate(value => window.finishVoiceSettings?.(value) ?? false, changes);

for (const large of [false, true]) {
  test(`음성 설정 적용부: ${large ? '큰 글씨·큰 버튼·낮은 화면' : '기본 글씨·낮은 화면'} 적용·해제·복귀에도 Cart와 수동 설정을 유지한다`, async () => {
    const session = `voice-settings-${large}`;
    const cart = cartResponse(session, 2, [iced(2)]);
    const { browser, page, errors, fixture } = await open([
      ...bootstrap(session).slice(0, 2), { method: 'GET', path: `/api/v1/sessions/${session}/cart`, body: cart },
      voicePost(session), voiceGet(session, voiceStatus('completed', { actions: ['ui_changed'] })),
    ]);
    try {
      const before = await page.evaluate(() => localStorage.getItem('kiosk-ui-settings-v1'));
      await page.locator('[data-log-target="voice-mode-toggle"]').click();
      assert(await prepareSettings(page));
      await page.evaluate(() => window.voiceFakes.at(-1).final('화면을 아래로 내려줘'));
      await page.locator('[data-log-target="voice-listen"]').waitFor();
      assert.equal(await page.locator('.kiosk.low-screen').count(), 0, 'ui_changed 이름만으로 적용 내용을 추측하지 않는다');
      const changes = large ? { largeText: true, largeButton: true, lowScreen: true } : { lowScreen: true };
      assert(await finishSettings(page, changes));
      await page.locator(large ? '.kiosk.large-text.large-button.low-screen' : '.kiosk.low-screen').waitFor();
      assert.equal(await finishSettings(page, changes), false, '같은 응답은 다시 적용하지 않는다');
      assert.equal(await page.locator('[data-log-target="voice-mode-toggle"]').getAttribute('aria-checked'), 'true');
      assert.equal(await page.evaluate(() => localStorage.getItem('kiosk-ui-settings-v1')), before);
      const box = await page.locator('[data-log-target="support-undo"]').boundingBox();
      assert(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= 1080 && box.y + box.height <= 1920, '복귀 버튼을 화면 안에서 조작한다');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      await page.evaluate(() => document.fonts.ready);
      await page.locator('.voice-state').scrollIntoViewIfNeeded();
      const voiceBox = await page.locator('.voice-state').boundingBox();
      await screenshot(page, large ? 'voice-settings-large-low' : 'voice-settings-default-low');
      assert(voiceBox && voiceBox.y >= 768 && voiceBox.y + voiceBox.height <= 1920, `낮은 화면에서도 음성 상태에 접근한다: ${JSON.stringify(voiceBox)}`);
      assert(await prepareSettings(page));
      assert(await finishSettings(page, { lowScreen: false }));
      await page.waitForFunction(() => !document.querySelector('.kiosk').classList.contains('low-screen'));
      assert.equal(await page.locator('.kiosk.large-text').count(), large ? 1 : 0, '높이 해제는 다른 음성 설정을 유지');
      const undo = page.locator('[data-log-target="support-undo"]');
      assert.equal(await undo.count(), large ? 1 : 0, '음성으로 바꾼 설정이 남을 때만 복귀 버튼 표시');
      if (large) await undo.click();
      await page.waitForFunction(() => !document.querySelector('.kiosk').classList.contains('large-text'));
      assert.equal(await undo.count(), 0);
      assert.equal(await page.locator('.cart-row').count(), 1);
      assert.match(await page.locator('.cart-row').innerText(), /아메리카노/);
      assert.equal(fixture.requests.filter(request => request.path.endsWith('/cart')).length, 1);
      assert.equal(fixture.requests.filter(request => request.method === 'POST' && /\/cart|\/orders/.test(request.path)).length, 0);
      const log = await page.evaluate(() => window.kioskTouchLogDraft.read());
      assert(log.events.some(event => event.kind === 'ui_settings_change' && event.data.after.lowScreen === true));
      fixture.verify(); assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

test('음성 설정 적용부: 서버 지원 수락은 같은 설정의 음성 끄기를 해제한다', async () => {
  const session = 'voice-settings-support-accept';
  const { browser, page, errors, fixture } = await open(bootstrap(session));
  try {
    await page.locator('[data-log-target="support-toggle"]').click();
    await page.locator('[data-log-target="support:largeText"]').click();
    await page.locator('[data-log-target="support-close"]').click();
    await page.locator('.kiosk.large-text').waitFor();
    await page.locator('[data-log-target="voice-mode-toggle"]').click();
    assert(await prepareSettings(page));
    assert(await finishSettings(page, { largeText: false, highContrast: true }));
    await page.locator('.kiosk.high-contrast:not(.large-text)').waitFor();
    await page.locator('[data-log-target="voice-mode-toggle"]').click();
    assert(await page.evaluate(id => window.kioskSupportDraft.receive({ session_id: id, ai_available: true,
      support: { preset: 'large_text', requires_confirmation: true, decided_by: 'rule_placeholder' },
    }), session));
    const offer = page.locator('.support-confirm-sheet');
    await offer.getByRole('heading', { name: '글씨를 크게 바꿀까요?' }).waitFor();
    await offer.locator('.support-confirm-actions[data-armed="true"]').waitFor();
    await offer.locator('[data-log-target="support-confirm:accept"]').click();
    await offer.waitFor({ state: 'hidden' });
    assert.equal(await page.locator('.kiosk.large-text.high-contrast').count(), 1, '수락한 큰 글씨를 켜고 음성 고대비는 유지');
    await page.locator('[data-log-target="support-undo"]').click();
    await page.locator('.kiosk.large-text:not(.high-contrast)').waitFor();
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('음성 설정 적용부: 원래대로는 음성 변경을 먼저 해제하고 다음 누름에서 수락한 서버 지원을 해제한다', async () => {
  const session = 'voice-undo-over-server';
  const { browser, page, fixture, errors } = await open(bootstrap(session));
  try {
    const undo = page.locator('[data-log-target="support-undo"]');
    assert.equal(await undo.count(), 0);
    const stored = await page.evaluate(() => localStorage.getItem('kiosk-ui-settings-v1'));
    assert(await page.evaluate(id => window.kioskSupportDraft.receive({ session_id: id, ai_available: true,
      support: { preset: 'large_text', requires_confirmation: true, decided_by: 'rule_placeholder' },
    }), session));
    await page.locator('.support-confirm-actions[data-armed="true"]').waitFor();
    await page.locator('[data-log-target="support-confirm:accept"]').click();
    await page.locator('.kiosk.large-text').waitFor();
    await page.locator('[data-log-target="voice-mode-toggle"]').click();
    assert(await prepareSettings(page));
    assert(await finishSettings(page, { largeText: false, highContrast: true }));
    await page.locator('.kiosk.high-contrast:not(.large-text)').waitFor();
    await undo.click();
    await page.locator('.kiosk.large-text:not(.high-contrast)').waitFor();
    await page.getByText('음성으로 바꾸기 전 화면으로 돌아갔어요.', { exact: true }).waitFor();
    await screenshot(page, 'voice-undo-restores-server');
    await undo.click();
    await page.locator('.kiosk:not(.large-text):not(.high-contrast)').waitFor();
    await page.getByText('바꾸기 전 화면으로 돌아갔어요.', { exact: true }).waitFor();
    assert.equal(await undo.count(), 0);
    assert.equal(await page.evaluate(() => localStorage.getItem('kiosk-ui-settings-v1')), stored);
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('음성 설정 적용부: 주문 오류 중에 적용한 설정의 알림이 나중에 나타나지 않는다', async () => {
  const session = 'voice-settings-order-error';
  const steps = bootstrap(session);
  steps[2].body = cartResponse(session, 1, [iced()]);
  const { browser, page, errors, fixture } = await open([
    ...steps,
    mutation(session, '/cart/items/item-iced', { code: 'quantity_limit_exceeded' }, { method: 'PATCH', status: 409 }),
    mutation(session, '/cart/items/item-iced', cartResponse(session, 2, [iced(2)]), { method: 'PATCH' }),
  ]);
  try {
    await page.locator('[data-log-target="voice-mode-toggle"]').click();
    const increase = page.locator('[data-log-target="cart:americano:아이스:increase"]');
    await increase.click();
    const orderError = page.locator('.order-feedback');
    await orderError.waitFor();
    assert(await prepareSettings(page));
    assert(await finishSettings(page, { highContrast: true }));
    await page.locator('.kiosk.high-contrast').waitFor();
    assert(await orderError.isVisible());

    await increase.click();
    await orderError.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.querySelector('.total')?.textContent.includes('7,000원'));
    assert.equal(await page.getByText('화면 설정을 바꿨어요.', { exact: true }).count(), 0);
    await page.getByText('수량을 바꿨어요.', { exact: true }).waitFor();
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

for (const input of ['click', 'tap']) {
  test(`음성 설정 적용부: 적용 안내 중 원래대로를 누르면 복귀 안내가 남는다 (${input})`, async () => {
    const { browser, page, errors, fixture } = await open(bootstrap('voice-settings-undo-notice'), url, false, input === 'tap');
    try {
      const toggle = page.locator('[data-log-target="voice-mode-toggle"]');
      await toggle[input]();
      assert(await prepareSettings(page));
      assert(await finishSettings(page, { largeText: true, largeButton: true }));
      await page.getByText('화면 설정을 바꿨어요.', { exact: true }).waitFor();
      await page.locator('[data-log-target="support-undo"]')[input]();
      // pointerup이 예약한 안내 닫기가 실행된 뒤에도 새 안내는 남아야 합니다.
      await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 0)));
      const restored = page.getByText('음성으로 바꾸기 전 화면으로 돌아갔어요.', { exact: true });
      assert.equal(await restored.count(), 1, '이전 안내를 닫는 터치가 복귀 안내를 지우지 않음');
      assert.equal(await page.locator('.kiosk.large-text, .kiosk.large-button').count(), 0);
      if (input === 'tap') await screenshot(page, 'voice-settings-undo-notice');
      await toggle[input]();
      await restored.waitFor({ state: 'hidden', timeout: 1000 });
      fixture.verify(); assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

test('음성 설정 적용부: 터치로 바꾼 키가 우선하고 원래대로·초기화·새로고침은 기존 수동 설정을 지킨다', async () => {
  const session = 'voice-settings-manual';
  const { browser, page, errors, fixture } = await open([...bootstrap(session), ...bootstrap('voice-settings-reload')]);
  try {
    await page.locator('[data-log-target="support-toggle"]').click();
    await page.locator('[data-log-target="support:highContrast"]').click();
    await page.locator('[data-log-target="support-close"]').click();
    await page.locator('[data-log-target="voice-mode-toggle"]').click();
    assert(await prepareSettings(page));
    assert(await finishSettings(page, { largeText: true, largeButton: true, lowScreen: true }));
    await page.locator('.kiosk.large-text.large-button.low-screen.high-contrast').waitFor();
    await page.locator('[data-log-target="support-toggle"]').click();
    await page.locator('[data-log-target="support:largeText"]').click();
    await page.locator('[data-log-target="support-close"]').click();
    await page.locator('[data-log-target="support-undo"]').click();
    await page.waitForFunction(() => !document.querySelector('.kiosk').classList.contains('large-button'));
    assert.equal(await page.locator('.kiosk.high-contrast').count(), 1);
    assert.equal(await page.locator('.kiosk.large-text,.kiosk.low-screen').count(), 0);
    assert(await prepareSettings(page));
    assert(await finishSettings(page, { largeText: true }));
    await page.locator('.kiosk.large-text').waitFor();
    await page.locator('[data-log-target="support-toggle"]').click();
    await page.locator('[data-log-target="support-reset"]').click();
    await page.waitForFunction(() => !document.querySelector('.kiosk').classList.contains('large-text'));
    assert.equal(await page.locator('.kiosk.high-contrast').count(), 0, '기본 화면으로는 음성·수동 설정을 함께 해제');
    await page.locator('[data-log-target="support:highContrast"]').click();
    await page.locator('[data-log-target="support-close"]').click();
    assert(await prepareSettings(page));
    assert(await finishSettings(page, { largeText: true }));
    await page.locator('.kiosk.large-text').waitFor();
    await page.reload();
    await page.locator('[data-log-target="voice-mode-toggle"]:not([disabled])').waitFor();
    assert.equal(await page.locator('.kiosk.high-contrast').count(), 1);
    assert.equal(await page.locator('.kiosk.large-text').count(), 0, '음성 시안의 설정은 영구 저장하지 않는다');
    assert.equal(await page.locator('[data-log-target="support-undo"]').count(), 0);
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

for (const interruption of ['modal', 'manual', 'screen', 'hidden', 'session']) {
  test(`음성 설정 적용부: ${interruption} 전에 준비한 응답은 늦게 도착해도 버린다`, async () => {
    const session = `voice-settings-late-${interruption}`;
    const steps = [...bootstrap(session).slice(0, 2), { method: 'GET', path: `/api/v1/sessions/${session}/cart`, body: cartResponse(session, 1, [iced()]) }];
    if (interruption === 'session') steps.push(...bootstrap('voice-settings-new'));
    const { browser, page, errors, fixture } = await open(steps);
    try {
      assert.equal(await page.evaluate(() => window.kioskVoiceSettingsDraft.prepare()), null, '음성 모드를 켜기 전에는 적용하지 않는다');
      await page.locator('[data-log-target="voice-mode-toggle"]').click();
      assert(await prepareSettings(page));
      if (interruption === 'modal' || interruption === 'manual') {
        await page.locator('[data-log-target="support-toggle"]').click();
        assert.equal(await page.evaluate(() => window.kioskVoiceSettingsDraft.prepare()), null);
        if (interruption === 'manual') await page.locator('[data-log-target="support:highContrast"]').click();
        await page.locator('[data-log-target="support-close"]').click();
      } else if (interruption === 'screen') {
        await page.locator('[data-log-target="review-open"][data-armed="true"]').waitFor();
        await page.locator('[data-log-target="review-open"]').click();
        await page.locator('[data-log-target="review-back"]').click();
        // 말로 주문은 주문 확인을 오가도 이어지므로 다시 켜지 않습니다. 켜진 채 메뉴로 돌아와도 앞서 준비한 응답은 버립니다.
        assert.equal(await voiceOn(page), 'true');
      } else if (interruption === 'hidden') {
        await page.evaluate(() => { window.dispatchEvent(new Event('pagehide')); window.dispatchEvent(new Event('pageshow')); });
        await page.locator('[data-log-target="voice-mode-toggle"]').click();
      } else {
        await page.locator('[data-log-target="order-restart"][data-armed="true"]').waitFor();
        await page.locator('[data-log-target="order-restart"]').click();
        await page.locator('[data-log-target="order-restart-confirm"][data-armed="true"]').click();
        await page.locator('[data-log-target="voice-mode-toggle"]:not([disabled])').waitFor();
        await page.locator('[data-log-target="voice-mode-toggle"]').click();
      }
      assert.equal(await finishSettings(page, { largeText: true }), false);
      assert.equal(await page.locator('.kiosk.large-text').count(), 0);
      fixture.verify(); assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}
