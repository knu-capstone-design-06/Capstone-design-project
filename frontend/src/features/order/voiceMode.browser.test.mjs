// Vite와 외부 Playwright로 주문 화면의 음성 연결을 확인합니다. 실제 마이크·백엔드는 사용하지 않습니다.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { bootstrap, cartResponse, iced, installOrderResponses, mutation } from './orderApiFixture.mjs';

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
    await page.locator('[data-log-target="review-open"]').click();
    assert.equal(await page.evaluate(() => window.voiceFakes.at(-1).aborted), true);
    await page.locator('[data-log-target="review-back"]').click();
    assert.equal(await toggle.getAttribute('aria-checked'), 'false');
    assert.equal(await page.locator('.voice-mode-transcript').count(), 0);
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
      assert.equal(await page.locator('[data-log-target="voice-mode-toggle"]').getAttribute('aria-checked'), 'false');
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
  const { browser, page, fixture, errors } = await open([
    ...bootstrap(session), voicePost(session), voiceGet(session, voiceStatus('failed', { reply_text: failure })),
    { method: 'POST', path: `/api/v1/sessions/${session}/voice/requests`, status: 503, body: { detail: 'unavailable' } },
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

test('메뉴에서 마이크·질문·해석 결과를 표시하고 주문 확인으로 이동하면 듣기를 중단한다', async () => {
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
    assert.equal(await page.locator('.voice-mode-control').count(), 0);
    assert.equal(await page.evaluate(() => window.voiceFakes.at(-1).aborted), true);
    await page.locator('[data-log-target="review-back"]').click();
    assert.equal(await toggle.getAttribute('aria-checked'), 'false');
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
        await page.locator('[data-log-target="voice-mode-toggle"]').click();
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
