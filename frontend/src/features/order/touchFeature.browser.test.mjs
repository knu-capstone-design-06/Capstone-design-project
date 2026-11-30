import assert from 'node:assert/strict';
import test from 'node:test';
import { bootstrap, cartResponse, iced, installOrderResponses } from './orderApiFixture.mjs';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
const url = process.env.TOUCH_LOG_BROWSER_URL ?? 'http://127.0.0.1:5173';
const channel = process.env.PLAYWRIGHT_CHANNEL ?? 'msedge';
const launch = () => chromium.launch({ headless: true, ...(channel === 'default' ? {} : { channel }) });

test('periodic aggregate upload works at kiosk size with normal and enlarged low-screen settings', async t => {
  const browser = await launch();
  try {
    for (const enlarged of [false, true]) await t.test(enlarged ? 'large-low' : 'normal', async () => {
      const page = await browser.newPage({ viewport: { width: 1080, height: 1920 } });
      try {
        await page.route('https://fonts.googleapis.com/**', route => route.abort());
        await page.addInitScript(value => localStorage.setItem('kiosk-ui-settings-v1', JSON.stringify({ largeText: value, largeButton: value, lowScreen: value })), enlarged);
        const fixture = await installOrderResponses(page, bootstrap('telemetry-session'));
        await page.goto(url);
        await page.waitForFunction(() => window.kioskTouchLogDraft?.transmission()?.sent > 0);
        assert(fixture.featureRequests.length > 0);
        const first = fixture.featureRequests[0].body;
        assert.equal(first.touch.interaction.schema_version, 'touch-interaction-pilot-v1');
        assert.equal(first.touch.interaction.ui_settings.large_text, enlarged);
        assert.equal(first.touch.interaction.ui_settings.low_screen, enlarged);
        assert.equal(first.touch.tap_count, 0); assert.equal(first.touch.interaction.outside_tap_ratio, null);
        assert.equal(first.vision, null);
        await page.locator('[data-log-target="product:americano"]').click();
        // options_open is the selection state at a window's end: wait for the window that holds the opening, not the next one.
        const openedAt = await (await page.waitForFunction(() => {
          const events = window.kioskTouchLogDraft.read().events;
          const opened = events.findLast(event => event.kind === 'options_open');
          const selected = events.findLast(event => event.kind === 'selection_state_change' && event.data.after !== null);
          return opened && selected ? Math.max(Date.parse(opened.occurredAt), Date.parse(selected.occurredAt)) : null;
        })).jsonValue();
        await page.waitForFunction(time => Date.parse(window.kioskTouchLogDraft.transmission().lastWindowEnd) >= time, openedAt);
        const windows = fixture.featureRequests.map(request => request.body);
        assert(windows.some(window => window.touch.interaction?.options_open === true));
        windows.forEach((window, index) => {
          assert.equal(window.touch.interaction.window_sequence, index + 1);
          if (index) assert.equal(window.window_start, windows[index - 1].window_end);
        });
        assert(!JSON.stringify(fixture.featureRequests.map(r => r.body)).includes('"events"'));
        fixture.verify();
      } finally { await page.close(); }
    });
  } finally { await browser.close(); }
});

test('page suspension stops samples; a new server session restarts sequence without old records', async () => {
  const browser = await launch(); const page = await browser.newPage({ viewport: { width: 1080, height: 1920 } });
  try {
    await page.route('https://fonts.googleapis.com/**', route => route.abort());
    const fixture = await installOrderResponses(page, [...bootstrap('before'), ...bootstrap('after')]);
    await page.goto(url);
    await page.waitForFunction(() => window.kioskTouchLogDraft?.transmission()?.sent > 0);
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
    const before = fixture.featureRequests.length;
    await page.waitForTimeout(2300);
    assert.equal(fixture.featureRequests.length, before);
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await page.locator('[data-log-target="order-restart"]').click();
    await page.locator('[data-log-target="order-restart-confirm"][data-armed="true"]').click();
    await page.waitForFunction(() => window.kioskTouchLogDraft?.read().serverSessionId === 'after' && window.kioskTouchLogDraft.transmission()?.sent > 0);
    const after = fixture.featureRequests.find(r => r.path.includes('/after/'));
    assert.equal(after.body.touch.interaction.window_sequence, 1);
    assert.equal(after.body.touch.tap_count, 0);
    fixture.verify();
  } finally { await page.close(); await browser.close(); }
});

test('a settings toggle is reflected in consecutive uploads without another touch', async () => {
  const browser = await launch();
  const page = await browser.newPage({ viewport: { width: 1080, height: 1920 } });
  try {
    const fixture = await installOrderResponses(page, bootstrap('settings-change'));
    await page.goto(url);
    await page.waitForFunction(() => window.kioskTouchLogDraft?.transmission()?.sent > 0);
    assert.equal(fixture.featureRequests[0].body.touch.interaction.ui_settings.large_button, false);
    await page.locator('[data-log-target="support-toggle"]').click();
    await page.locator('[data-log-target="support:largeButton"]').click();
    const changedAt = await page.evaluate(() => Date.parse(window.kioskTouchLogDraft.read().events
      .findLast(event => event.kind === 'ui_settings_change').occurredAt));
    await page.waitForFunction(time => Date.parse(window.kioskTouchLogDraft.transmission().lastWindowEnd) >= time + 1000, changedAt);
    const afterChange = fixture.featureRequests.map(r => r.body).filter(w => Date.parse(w.window_end) >= changedAt);
    assert.equal(afterChange.length, 2);
    assert(afterChange.every(w => w.touch.interaction.ui_settings.large_button));
    assert.equal(afterChange.at(-1).touch.tap_count, 0);
    fixture.verify();
  } finally { await page.close(); await browser.close(); }
});

test('a 2.6-second hold is counted once and its late release does not replace the review visit', async () => {
  const browser = await launch();
  const page = await browser.newPage({ viewport: { width: 1080, height: 1920 } });
  try {
    const session = 'long-press';
    const steps = bootstrap(session);
    steps[2].body = cartResponse(session, 1, [iced()]);
    const fixture = await installOrderResponses(page, steps);
    await page.goto(url);
    await page.waitForFunction(() => window.kioskTouchLogDraft?.transmission()?.sent > 0);
    const dispatch = type => page.locator('.kiosk').evaluate((element, eventType) => {
      element.dispatchEvent(new PointerEvent(eventType, {
        bubbles: true, pointerType: 'touch', pointerId: 101, clientX: 6, clientY: 150, isPrimary: true,
      }));
    }, type);
    await dispatch('pointerdown');
    await page.waitForTimeout(2100);
    await page.locator('[data-log-target="review-open"]').click();
    await page.waitForTimeout(500);
    await dispatch('pointerup');
    const records = await page.evaluate(() => window.kioskTouchLogDraft.read().events);
    const start = records.find(event => event.kind === 'pointer_start' && event.data.pointerId === 101);
    const end = records.find(event => event.kind === 'pointer_end' && event.data.inputId === start.id);
    const review = records.find(event => event.kind === 'screen_enter' && event.screen === 'review');
    assert(end.data.durationMs >= 2600);
    assert.equal(start.screen, 'menu');
    assert.equal(end.visitId, start.visitId);
    assert.notEqual(review.visitId, end.visitId);
    await page.waitForFunction(time => Date.parse(window.kioskTouchLogDraft.transmission().lastWindowEnd) >= time, Date.parse(end.occurredAt));
    const windows = fixture.featureRequests.map(r => r.body);
    const held = windows.filter(w => w.window_start < start.occurredAt && start.occurredAt <= w.window_end);
    assert.equal(held.length, 1);
    assert(held[0].window_end < end.occurredAt);
    assert.equal(held[0].touch.tap_count, 1);
    assert.equal(windows.reduce((sum, w) => sum + w.touch.tap_count, 0), 2);
    assert(windows.slice(1).every((w, i) => w.window_start === windows[i].window_end));
    const latest = windows.at(-1);
    assert.equal(latest.screen_id, 'review');
    assert.equal(latest.touch.interaction.visit_id, review.visitId);
    fixture.verify();
  } finally { await page.close(); await browser.close(); }
});

test('uploads recover after more than 1,000 scroll records evict local state events', async () => {
  const browser = await launch();
  const page = await browser.newPage({ viewport: { width: 1080, height: 1920 } });
  try {
    const fixture = await installOrderResponses(page, bootstrap('scroll-pressure'));
    await page.goto(url);
    await page.waitForFunction(() => window.kioskTouchLogDraft?.transmission()?.sent > 0);
    const raw = await page.locator('[data-log-scroll="order-main"]').evaluate(element => {
      element.style.maxHeight = '100px';
      element.style.overflowY = 'auto';
      for (let i = 0; i < 1050; i++) {
        element.scrollTop = 1 + i % 2;
        element.dispatchEvent(new Event('scroll'));
      }
      return window.kioskTouchLogDraft.read().events.map(event => event.kind);
    });
    assert.equal(raw.length, 1000);
    assert(raw.every(kind => kind === 'scroll'));
    const sent = fixture.featureRequests.length;
    await page.waitForFunction(count => window.kioskTouchLogDraft.transmission().sent >= count + 2, sent);
    const first = fixture.featureRequests[0].body;
    const latest = fixture.featureRequests.at(-1).body;
    assert.equal(latest.screen_id, 'menu');
    assert.equal(latest.touch.interaction.visit_id, first.touch.interaction.visit_id);
    assert.equal(latest.touch.interaction.scroll_event_count, 0);
    assert.equal(latest.touch.interaction.order_busy, false);
    fixture.verify();
  } finally { await page.close(); await browser.close(); }
});

test('feature endpoint failure does not prevent menu and option interactions', async () => {
  const browser = await launch(); const page = await browser.newPage({ viewport: { width: 1080, height: 1920 } });
  try {
    const fixture = await installOrderResponses(page, bootstrap('failed-upload'));
    await page.route('**/features', route => route.fulfill({ status: 503, contentType: 'application/json', body: '{"detail":"unavailable"}' }));
    await page.goto(url);
    await page.waitForFunction(() => window.kioskTouchLogDraft?.transmission()?.state === 'error');
    await page.locator('[data-log-target="product:americano"]').click();
    await page.locator('dialog[open]').waitFor();
    assert(await page.locator('[data-log-target="cart-add"]').isEnabled());
    fixture.verify();
  } finally { await page.close(); await browser.close(); }
});

test('an open options dialog keeps can_offer false while a 크게 보기 ask shows inside it', async () => {
  const browser = await launch(); const page = await browser.newPage({ viewport: { width: 1080, height: 1920 } });
  try {
    await page.route('https://fonts.googleapis.com/**', route => route.abort());
    const fixture = await installOrderResponses(page, bootstrap('sheet-session'));
    let ask = false; const bodies = [];
    await page.route('**/api/v1/sessions/*/features', async route => {
      bodies.push(route.request().postDataJSON());
      const support = ask ? { preset: 'large_button', requires_confirmation: true, decided_by: 'rule_placeholder', name: 'large_button',
        decision_id: 'd0001', steps_left: 2 } : { preset: 'none', requires_confirmation: false, decided_by: 'rule_placeholder' };
      await route.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ session_id: 'sheet-session', ai_available: false, states: null, model_version: null, support }) }).catch(() => {});
    });
    await page.goto(url);
    await page.waitForFunction(() => window.kioskTouchLogDraft?.transmission()?.sent > 0);
    await page.locator('[data-log-target="product:americano"]').click();
    await page.locator('dialog.option-sheet[open]').waitFor();
    ask = true;
    await page.locator('dialog.option-sheet[open] section.support-confirm-sheet').waitFor();
    const shownAt = bodies.length;
    for (let i = 0; i < 60 && bodies.length < shownAt + 2; i++) await page.waitForTimeout(100);
    const open = bodies.filter(body => body.touch.interaction?.options_open === true);
    assert(open.length >= 2, 'windows that end with the options dialog open');
    assert(open.every(body => body.touch.scene_signals?.can_offer === false), 'can_offer stays false while the dialog is open');
    assert(bodies.some(body => body.touch.interaction?.options_open === false && body.touch.scene_signals?.can_offer === true),
      'before the dialog the screen could ask');
    fixture.verify();
  } finally { await browser.close(); }
});

test('actual feature endpoint responds to the request; extension forwarding requires separate verification', { skip: !process.env.TOUCH_FEATURE_LIVE_URL }, async () => {
  const browser = await launch(); const page = await browser.newPage({ viewport: { width: 1080, height: 1920 } });
  try {
    const response = page.waitForResponse(r => r.url().endsWith('/features') && r.status() === 200);
    await page.goto(process.env.TOUCH_FEATURE_LIVE_URL);
    const received = await response, payload = received.request().postDataJSON(), result = await received.json();
    assert.equal(result.ai_available, true);
    assert.equal(result.support.preset, 'none');
    assert.equal(payload.touch.interaction.schema_version, 'touch-interaction-pilot-v1');
    assert.equal(payload.touch.interaction.outside_tap_ratio, null);
    assert.equal(result.session_id, await page.evaluate(() => window.kioskTouchLogDraft.read().serverSessionId));
  } finally { await page.close(); await browser.close(); }
});

test('default API mode sends the five base fields on one stream', { skip: !process.env.TOUCH_FEATURE_DEFAULT_URL }, async () => {
  const browser = await launch(); const page = await browser.newPage({ viewport: { width: 1080, height: 1920 } });
  try {
    const fixture = await installOrderResponses(page, bootstrap('default-off'));
    await page.goto(process.env.TOUCH_FEATURE_DEFAULT_URL);
    await page.locator('[data-log-target="product:americano"]').waitFor();
    await page.waitForFunction(() => window.kioskTouchLogDraft.transmission()?.sent >= 2);
    const windows = fixture.featureRequests.map(request => request.body);
    for (const window of windows) assert.deepEqual(Object.keys(window.touch).sort(),
      ['back_count', 'dwell_ms', 'miss_tap_count', 'repeat_tap_count', 'tap_count']);
    assert.equal(windows[1].window_start, windows[0].window_end);
    fixture.verify();
  } finally { await page.close(); await browser.close(); }
});

test('development sample never uploads telemetry', { skip: !process.env.TOUCH_FEATURE_SAMPLE_URL }, async () => {
  const browser = await launch(); const page = await browser.newPage({ viewport: { width: 1080, height: 1920 } });
  try {
    const requests = [];
    page.on('request', request => { if (request.url().includes('/backend/')) requests.push(request.url()); });
    await page.goto(process.env.TOUCH_FEATURE_SAMPLE_URL);
    await page.locator('[data-log-target="product:americano"]').click();
    await page.waitForTimeout(4300);
    assert.deepEqual(requests, []);
    assert.equal(await page.evaluate(() => window.kioskTouchLogDraft.transmission()), null);
  } finally { await page.close(); await browser.close(); }
});

test('local scroll records distinguish low-screen main, support panel and options dialog', async () => {
  const browser = await launch();
  const page = await browser.newPage({ viewport: { width: 1080, height: 1920 } });
  try {
    await page.route('https://fonts.googleapis.com/**', route => route.abort());
    await page.addInitScript(() => localStorage.setItem('kiosk-ui-settings-v1', JSON.stringify({ largeText: true, largeButton: true, lowScreen: true })));
    const fixture = await installOrderResponses(page, bootstrap('scroll-areas'));
    await page.goto(url);
    await page.locator('[data-log-target="product:americano"]').waitFor();
    const scroll = async name => {
      await page.locator(`[data-log-scroll="${name}"]`).evaluate(element => {
        element.style.maxHeight = '100px'; element.style.overflowY = 'auto';
        element.scrollTop = 50;
        element.dispatchEvent(new Event('scroll'));
      });
      await page.waitForFunction(area => window.kioskTouchLogDraft.read().events.some(e => e.kind === 'scroll' && e.data.container === area && e.data.after.y > 0), name);
    };
    await scroll('order-main');
    await page.locator('[data-log-target="support-toggle"]').click();
    await scroll('support-panel');
    await page.locator('[data-log-target="support-close"]').click();
    await page.locator('[data-log-target="product:americano"]').click();
    await scroll('options-dialog');
    fixture.verify();
  } finally { await page.close(); await browser.close(); }
});

test('utterances the screen handled itself go out as touch.interaction.voice_command_ids, one new id each, and the list only grows', async () => {
  const browser = await launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1080, height: 1920 } });
    await page.route('https://fonts.googleapis.com/**', route => route.abort());
    // Stand-ins for the browser's recognition and synthesis (nothing is heard or played).
    await page.addInitScript(() => {
      let active = null;
      window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
      Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: {
        getVoices: () => [{ lang: 'ko-KR', localService: true }], cancel() {},
        speak(utterance) { setTimeout(() => utterance.onend?.(), 20); },
      } });
      class FakeRecognition {
        constructor() { window.voiceFakes.push(this); }
        start() { active = this; }
        stop() { setTimeout(() => { if (active === this) active = null; this.onend?.(); }, 30); }
        abort() { this.stop(); }
        final(text) { this.onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript: text, confidence: .9 }], { isFinal: true })] }); }
      }
      window.voiceFakes = [];
      window.SpeechRecognition = FakeRecognition;
      window.webkitSpeechRecognition = FakeRecognition;
    });
    const steps = bootstrap('command-session'); steps[2].body = cartResponse('command-session', 1, [iced()]);
    const fixture = await installOrderResponses(page, steps);
    await page.goto(url);
    const listening = () => page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('듣고 있어요'));
    await page.locator('[data-log-target="voice-mode-toggle"]:not([disabled])').click();
    await listening();
    await page.evaluate(() => window.voiceFakes.at(-1).final('주문 확인'));
    await page.locator('[data-log-target="simulate-payment"]').waitFor();
    await listening();
    const firstCount = fixture.featureRequests.length;
    for (let i = 0; i < 60 && !fixture.featureRequests.slice(firstCount).some(r => r.body.touch.interaction?.voice_command_ids?.length === 1); i++) await page.waitForTimeout(100);
    await page.evaluate(() => window.voiceFakes.at(-1).final('메뉴 더 고를게요'));
    await page.locator('[data-log-target="review-open"]').waitFor();
    const secondCount = fixture.featureRequests.length;
    for (let i = 0; i < 60 && !fixture.featureRequests.slice(secondCount).some(r => r.body.touch.interaction?.voice_command_ids?.length === 2); i++) await page.waitForTimeout(100);
    const lists = fixture.featureRequests.map(request => request.body.touch.interaction?.voice_command_ids ?? []);
    const one = lists.find(list => list.length === 1), two = lists.find(list => list.length === 2);
    assert(one && two, 'one id after the first handled utterance, two after the second');
    assert.equal(two[0], one[0], 'the list only grows');
    assert.notEqual(two[1], two[0]);
    assert(lists.every((list, index) => index === 0 || list.length >= lists[index - 1].length), 'never shrinks');
    assert.equal(fixture.requests.filter(request => request.path.endsWith('/voice/requests')).length, 0, 'neither utterance went to the voice API');
    fixture.verify();
  } finally { await browser.close(); }
});
