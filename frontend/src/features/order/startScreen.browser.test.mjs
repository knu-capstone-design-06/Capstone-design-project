// 첫 화면(매장 이름과 시작 안내로 주문 화면을 덮는 화면) 검사입니다. 첫 화면을 켠(VITE_START_SCREEN 없음) 공동 파일럿 서버
// (VITE_TOUCH_INTERACTION_DRAFT=true, touch.scene_signals를 보냄)의 주소를 START_SCREEN_BROWSER_URL에 주면 실행하고, 없으면 건너뜁니다.
// 다른 브라우저 검사는 첫 화면을 끈 서버(VITE_START_SCREEN=false)로 실행합니다.
import assert from 'node:assert/strict';
import test from 'node:test';
import { bootstrap, cartResponse, iced, installOrderResponses, mutation, orderResponse } from './orderApiFixture.mjs';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
const url = process.env.START_SCREEN_BROWSER_URL;
const channel = process.env.PLAYWRIGHT_CHANNEL ?? 'msedge';
const options = { headless: true, ...(channel === 'default' ? {} : { channel }) };
const skip = !url;
const cover = page => page.locator('dialog.start-screen[open]');
const target = (page, name) => page.locator(`[data-log-target="${name}"]:not([data-armed="false"])`);
// 첫 화면이 내려간 뒤 두 번 클릭 간격 동안 주문 화면은 누름을 받지 않으므로, 화면의 보호가 끝난 뒤 고릅니다.
async function pick(page, product) {
  await page.locator('.kiosk[data-armed="true"]').waitFor();
  await target(page, `product:${product}`).click();
}
const none = session => ({ session_id: session, ai_available: false, states: null, model_version: null,
  support: { preset: 'none', requires_confirmation: false, decided_by: 'rule_placeholder' } });
// 시연 스위치를 켠 backend의 결정(이름과 결정 ID가 있는 응답)입니다: 1-1 voice_order·1-2 lower_screen 묻기와 3-1 남은 단계 안내
// (voiceMode.browser.test.mjs의 응답과 같은 모양).
const asked = (session, name) => ({ ...none(session),
  support: { preset: 'none', requires_confirmation: true, decided_by: 'rule_placeholder', name, decision_id: 'd0001', steps_left: 2 } });
const stepsNotice = session => ({ ...none(session), ai_available: true, support: { preset: 'step_guide', requires_confirmation: false,
  decided_by: 'rule_placeholder', name: 'remaining_steps_notice', decision_id: 'd0001', steps_left: 2, target_id: 'cart_progress', message_id: 'steps_left_notice' } });
// 말로 주문을 물을 수 있도록 브라우저의 음성 인식과 음성 합성을 대신합니다(듣지 않고 소리 내지 않음). 읽은 문장은 window.spoken에 남습니다.
// speech: false면 음성 인식이 없는 브라우저입니다(말로 주문을 물을 수 없음).
const speechStandIns = (speech = true) => page => page.addInitScript(on => {
  window.spoken = [];
  window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
  Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: { getVoices: () => [{ lang: 'ko-KR', localService: true }],
    cancel() {}, speak(utterance) { window.spoken.push(utterance.text); setTimeout(() => utterance.onend?.(), 20); } } });
  class StandIn { start() {} stop() { setTimeout(() => this.onend?.(), 0); } abort() { this.stop(); } }
  if (on) { window.SpeechRecognition = StandIn; window.webkitSpeechRecognition = StandIn; }
  else { delete window.SpeechRecognition; delete window.webkitSpeechRecognition; }
  // 첫 화면의 1-1 차례가 보이는 때(performance.now): 알림이 뜬 때, 첫 화면이 내려간 때, 알림이 사라진 때, 카드가 뜬 때, 누른 때.
  // 알림이 뜬 때와 첫 화면이 내려간 때의 모습(window.seen)도 그 순간에 적습니다(첫 화면 위의 알림은 400 ms만 있어 검사가 따로 묻기에 짧음).
  window.marks = {}; window.seen = {};
  const mark = (name, now) => { if (now && !(name in window.marks)) window.marks[name] = performance.now(); return now; };
  const box = selector => document.querySelector(selector)?.getBoundingClientRect().toJSON() ?? null;
  const look = () => { const element = document.querySelector('.aid-notice');
    return { inCover: Boolean(element.closest('dialog.start-screen[open]')), inSlot: Boolean(element.closest('.support-confirm-slot')),
      role: element.getAttribute('role'), text: element.innerText, pointer: getComputedStyle(element).pointerEvents, box: box('.aid-notice'),
      prompt: box('.start-prompt'), actions: box('.order-actions'), card: Boolean(document.querySelector('section.support-confirm-sheet')) }; };
  new MutationObserver(() => {
    if (!('notice' in window.marks) && mark('notice', document.querySelector('.aid-notice'))) window.seen.start = look();
    if (!('lifted' in window.marks) && mark('lifted', 'notice' in window.marks && !document.querySelector('dialog.start-screen[open]'))
      && document.querySelector('.aid-notice')) window.seen.menu = look();
    mark('gone', 'notice' in window.marks && !document.querySelector('.aid-notice'));
    mark('card', document.querySelector('section.support-confirm-sheet'));
  }).observe(document, { subtree: true, childList: true, attributes: true });
  addEventListener('pointerdown', () => mark('press', true), true);
}, speech);

async function open(browser, steps, reply = null, prepare = null) {
  const page = await browser.newPage({ viewport: { width: 1080, height: 1920 }, deviceScaleFactor: 1 });
  const errors = [], features = [];
  page.on('pageerror', error => errors.push(error.message));
  if (prepare) await prepare(page);
  const fixture = await installOrderResponses(page, steps);
  if (reply) await page.route('**/api/v1/sessions/*/features', async route => {
    const body = route.request().postDataJSON(); features.push(body);
    const session = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-2));
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(reply(session, features.length)) }).catch(() => {});
  });
  await page.goto(url);
  await cover(page).waitFor();
  // 덮여 있는 동안에도 세션을 만들고 주문을 준비합니다.
  await page.waitForFunction(() => document.querySelector('[data-log-target="product:americano"]')?.disabled === false);
  return { page, errors, fixture, features };
}
async function until(check, what) {
  for (let i = 0; i < 100; i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 100)); }
  assert.fail(`기다린 조건: ${what}`);
}

test('열 때 매장 이름과 시작 안내가 화면 전체를 덮고, 누르면 메뉴 선택이 보인다', { skip }, async () => {
  const browser = await chromium.launch(options);
  try {
    const { page, errors, fixture } = await open(browser, bootstrap('start-session'));
    const press = page.getByRole('button', { name: '온기 카페 시작하려면 화면을 눌러 주세요' });
    assert.equal(await press.count(), 1, '접근성 이름이 있는 버튼 하나');
    assert.equal(await page.locator(':modal').count(), 1, '아래의 주문 화면은 누를 수도 초점을 받을 수도 없음');
    assert.deepEqual(await press.boundingBox(), { x: 0, y: 0, width: 1080, height: 1920 }, '화면 전체가 누름 자리');
    assert.equal(await press.evaluate(element => element === document.activeElement), true, '키보드 초점이 누름 자리에 있음');
    const size = selector => page.locator(selector).evaluate(element => parseFloat(getComputedStyle(element).fontSize));
    assert(await size('.start-store') > await size('.start-prompt'), '매장 이름이 가장 큼');
    assert.equal(await page.locator('.start-screen').getByRole('button').count(), 1, '포장·매장 같은 다른 선택지 없음');
    await page.mouse.click(540, 1500);
    await cover(page).waitFor({ state: 'hidden' });
    assert.equal(await page.locator('main h1').innerText(), '메뉴 선택');
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'H1', '화면 제목으로 초점을 옮김');
    await pick(page, 'americano');
    await page.locator('dialog.option-sheet[open]').waitFor();
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('[처음으로]를 확인하면 첫 화면으로 돌아가고, 주문 완료의 [새 주문 시작]도 첫 화면으로 간다', { skip }, async () => {
  const browser = await chromium.launch(options);
  try {
    const cart = cartResponse('start-2', 1, [iced()]);
    const { page, errors, fixture } = await open(browser, [...bootstrap('start-1'), ...bootstrap('start-2'),
      mutation('start-2', '/cart/items', cart), mutation('start-2', '/orders', orderResponse(cart), { status: 201 }), ...bootstrap('start-3')]);
    await page.mouse.click(540, 960);
    await cover(page).waitFor({ state: 'hidden' });
    await page.locator('.kiosk[data-armed="true"]').waitFor();   // 첫 화면이 내려간 뒤 화면 전체의 보호가 끝난 뒤 누릅니다
    await target(page, 'order-restart').click();
    await target(page, 'order-restart-confirm').click();
    await cover(page).waitFor();
    await page.waitForFunction(() => window.kioskTouchLogDraft.read().serverSessionId === 'start-2');
    assert.equal(await page.locator('dialog[open]').count(), 1, '처음으로 확인 창은 닫히고 첫 화면만 열림');
    await page.mouse.click(540, 960);
    await cover(page).waitFor({ state: 'hidden' });
    await pick(page, 'americano');
    await target(page, 'cart-add').click();
    await page.locator('dialog.option-sheet[open]').waitFor({ state: 'hidden' });
    await target(page, 'review-open').click();
    await target(page, 'simulate-payment').click();
    await page.locator('.order-number').waitFor();
    await target(page, 'new-order').click();
    await cover(page).waitFor();
    await page.waitForFunction(() => window.kioskTouchLogDraft.read().serverSessionId === 'start-3');
    assert.equal(await page.locator('main h1').innerText(), '메뉴 선택', '덮개 아래는 메뉴 선택');
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('첫 화면을 연달아 누른 두 번째 누름은 화면의 어느 조작([처음으로]·상품·마이크·분류 탭·[화면 도움])도 누르지 않고 보통 누름으로 남으며, 두 번 클릭 간격 뒤에는 누를 수 있다', { skip }, async () => {
  const browser = await chromium.launch(options);
  try {
    const sessions = ['start-1', 'start-2', 'start-3', 'start-4', 'start-5'];
    const page = await browser.newPage({ viewport: { width: 1080, height: 1920 }, deviceScaleFactor: 1 });
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    // 마이크 버튼이 서도록 브라우저의 음성 인식을 대신합니다(듣지 않고, 아무것도 보내지 않음).
    await page.addInitScript(() => {
      class StandIn { start() {} stop() { setTimeout(() => this.onend?.(), 0); } abort() { this.stop(); } }
      window.SpeechRecognition = StandIn; window.webkitSpeechRecognition = StandIn;
    });
    const fixture = await installOrderResponses(page, sessions.flatMap(bootstrap));
    await page.goto(url);
    const center = async name => { const box = await page.locator(`[data-log-target="${name}"]`).boundingBox(); return [box.x + box.width / 2, box.y + box.height / 2]; };
    const restartDialog = page.locator('dialog[aria-labelledby="restart-title"][open]');
    const cases = [
      ['order-restart', async () => restartDialog.count(), 0, async () => { await target(page, 'order-restart').click(); await restartDialog.waitFor(); }],
      ['product:americano', async () => page.locator('dialog.option-sheet[open]').count(), 0,
        async () => { await target(page, 'product:americano').click(); await page.locator('dialog.option-sheet[open]').waitFor(); await target(page, 'options-close').click(); }],
      ['voice-mode-toggle', async () => page.locator('[data-log-target="voice-mode-toggle"]').getAttribute('aria-checked'), 'false',
        async () => { await target(page, 'voice-mode-toggle').click(); await page.locator('[data-log-target="voice-mode-toggle"][aria-checked="true"]').waitFor(); await target(page, 'voice-mode-toggle').click(); }],
      ['category:커피', async () => page.locator('[data-log-target="category:커피"]').getAttribute('aria-pressed'), 'false',
        async () => { await target(page, 'category:커피').click(); await page.locator('[data-log-target="category:커피"][aria-pressed="true"]').waitFor(); }],
      ['support-toggle', async () => page.locator('dialog.help-sheet[open]').count(), 0,
        async () => { await target(page, 'support-toggle').click(); await page.locator('dialog.help-sheet[open]').waitFor(); await target(page, 'support-close').click(); }],
    ];
    for (const [index, [name, state, before, works]] of cases.entries()) {
      await cover(page).waitFor();
      await page.waitForFunction(id => window.kioskTouchLogDraft.read().serverSessionId === id
        && document.querySelector('[data-log-target="product:americano"]')?.disabled === false, sessions[index]);
      const [x, y] = await center(name);
      await page.mouse.click(x, y); await page.mouse.click(x, y);
      await cover(page).waitFor({ state: 'hidden' });
      assert.equal(await state(), before, `두 번째 누름이 ${name}을(를) 누르지 않음`);
      const log = await page.evaluate(() => window.kioskTouchLogDraft.read());
      const presses = log.events.filter(event => event.sessionId === log.sessionId && event.kind === 'pointer_start').map(event => event.data.target?.id ?? null);
      assert.deepEqual(presses, ['order-start', name], '두 누름 모두 보통 누름으로 기록');
      await page.locator('.kiosk[data-armed="true"]').waitFor();
      await works();
      if (index < cases.length - 1) {
        if (name !== 'order-restart') await target(page, 'order-restart').click();
        await target(page, 'order-restart-confirm').click();
      }
    }
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('첫 화면이 떠 있는 동안 특징 창은 그대로 가고, 1-1을 물을 수 있으니 can_offer는 true이지만 1-1이 아닌 묻기 카드는 띄우지 않는다', { skip }, async () => {
  const browser = await chromium.launch(options);
  try {
    const ask = id => ({ ...none(id), ai_available: true, support: { preset: 'large_text', requires_confirmation: true, decided_by: 'jev' } });
    const { page, errors, fixture, features } = await open(browser, bootstrap('start-session'), ask, speechStandIns());
    await until(() => features.length >= 2, '첫 화면이 떠 있는 동안 /features 창 두 개');
    assert.equal(await cover(page).count(), 1);
    for (const body of features) {
      assert.equal(body.screen_id, 'menu');
      assert.equal(body.touch.tap_count, 0);
      assert.equal(body.touch.scene_signals?.can_offer, true, '서버에 VITE_TOUCH_INTERACTION_DRAFT=true가 필요함');
    }
    assert.equal(await page.locator('section.support-confirm-sheet').count(), 0, '묻기 카드 없음(덮개 아래에도)');
    assert.equal(await page.locator('.aid-notice').count(), 0, '보조기구 알림 없음');
    assert.equal(await page.evaluate(() => window.kioskSupportDraft.receive({ session_id: 'start-session', ai_available: true,
      support: { preset: 'large_button', requires_confirmation: true, decided_by: 'rule_placeholder' } })), false, '개발용 고정 응답도 받지 않음');
    const before = features.length;
    await page.mouse.click(540, 960);
    await cover(page).waitFor({ state: 'hidden' });
    await page.locator('section.support-confirm-sheet').waitFor();
    await until(() => features.slice(before).some(body => body.touch.tap_count > 0), '누름이 든 창');
    const pressed = features.slice(before).find(body => body.touch.tap_count > 0);
    assert.equal(pressed.touch.scene_signals.can_offer, true, '첫 화면이 내려간 뒤의 창은 묻기를 띄울 수 있음');
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('첫 화면이 떠 있는 동안 받은 강조 결정은 쓰지 않고, 내려간 뒤 같은 결정으로 띄운다', { skip }, async () => {
  const browser = await chromium.launch(options);
  try {
    const highlight = id => ({ ...none(id), support: { preset: 'none', requires_confirmation: false, decided_by: 'rule_placeholder',
      name: 'highlight_next_action', decision_id: 'd0001', target_id: 'support-toggle' } });
    const { page, errors, fixture, features } = await open(browser, bootstrap('start-session'), highlight);
    await until(() => features.length >= 2, '첫 화면이 떠 있는 동안 강조 결정을 실은 응답 두 개');
    await page.waitForTimeout(300);
    assert.equal(await page.locator('.hint-ring').count(), 0, '덮개 아래에도 강조 없음');
    await page.mouse.click(540, 960);
    await cover(page).waitFor({ state: 'hidden' });
    await page.locator('[data-log-target="support-toggle"].hint-ring').waitFor();
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

// 첫 화면의 1-1 차례(장면 1-1, 누름 없음): 알림 → 첫 화면이 스스로 내려감 → 알림이 사라짐 → 카드와 소리로 묻기입니다.
const notice = page => page.locator('.aid-notice');
const askCard = page => page.locator('section.support-confirm-sheet');
const pressesOf = page => page.evaluate(() => { const log = window.kioskTouchLogDraft.read();
  return log.events.filter(event => event.sessionId === log.sessionId && event.kind === 'pointer_start').map(event => event.data.target?.id ?? null); });
// 소리로 물은 뒤 듣기까지(질문을 한 번 읽고, 말로 주문이 켜지고, 마이크가 들음)를 기다립니다.
async function askedAloud(page) {
  await askCard(page).waitFor();
  assert.match(await askCard(page).innerText(), /말로 주문하시겠어요\?/);
  await page.waitForFunction(() => document.querySelector('.voice-state')?.textContent.includes('듣고 있어요'));
  assert.equal(await page.locator('[data-log-target="voice-mode-toggle"]').getAttribute('aria-checked'), 'true', '말로 주문이 켜짐');
}

test('첫 화면이 떠 있는 동안 1-1 말로 주문 묻기가 오면 아래쪽에 "보조기구 인식됨"을 띄우고, 누르지 않아도 첫 화면을 내린 뒤 알림이 사라지면 카드를 띄워 소리로 한 번 묻는다', { skip }, async () => {
  const browser = await chromium.launch(options);
  try {
    // backend는 이 검사가 첫 화면과 아래 묶음의 자리를 잰 뒤부터 1-1을 엽니다(그 전에는 결정 없음).
    let asking = false;
    const { page, errors, fixture, features } = await open(browser, bootstrap('aid-session'), id => asking ? asked(id, 'voice_order') : none(id), speechStandIns());
    const prompt = await page.locator('.start-prompt').evaluate(element => element.getBoundingClientRect().toJSON());
    const actions = await page.locator('.order-actions').evaluate(element => element.getBoundingClientRect().toJSON());
    asking = true;
    // 알림은 열린 첫 화면 안, 시작 안내 아래의 카드 자리에 서고 누름을 받지 않습니다. 첫 화면은 누르지 않아도 내려가고, 알림은 메뉴 화면의
    // 같은 자리(카드 자리)에 남습니다.
    await cover(page).waitFor({ state: 'hidden', timeout: 15000 });
    assert(features.every(body => body.touch.scene_signals?.can_offer === true), '첫 화면에서 1-1을 물을 수 있음(can_offer true)');
    const { start, menu } = await page.evaluate(() => window.seen);
    assert.deepEqual([start.inCover, start.role, start.text, start.pointer, start.card], [true, 'status', '보조기구 인식됨', 'none', false],
      '첫 화면 안의 상태 알림, 누름을 받지 않음, 카드는 아직 없음');
    assert(start.box.y > prompt.y + prompt.height && start.box.y + start.box.height <= 1920, '시작 안내를 덮지 않고 화면 안');
    assert.deepEqual(start.prompt, prompt, '첫 화면의 배치가 움직이지 않음');
    assert.deepEqual([menu.inCover, menu.inSlot, menu.role, menu.text, menu.card], [false, true, 'status', '보조기구 인식됨', false], '메뉴 화면 위에 남음');
    for (const key of ['x', 'y', 'width', 'height']) assert(Math.abs(menu.box[key] - start.box[key]) <= 1, `알림이 같은 자리(${key})`);
    assert.deepEqual(menu.actions, actions, '메뉴 화면의 배치가 움직이지 않음');
    assert.deepEqual(await pressesOf(page), [], '누름 없이 내려감');
    assert.equal(await page.locator('main h1').innerText(), '메뉴 선택');
    // 알림이 사라진 뒤 카드가 뜨고, 질문을 한 번 소리로 읽고 듣습니다.
    await askedAloud(page);
    assert.equal(await notice(page).count(), 0, '카드가 뜰 때 알림은 사라짐');
    const marks = await page.evaluate(() => window.marks);
    assert(marks.lifted - marks.notice >= 400 - 20, `알림 뒤 400 ms에 첫 화면을 내림(${marks.lifted - marks.notice} ms)`);
    assert(marks.gone - marks.notice >= 1200 + 160 - 20, `알림 뒤 1,200 ms에 사라지기 시작해 160 ms 동안 사라짐(${marks.gone - marks.notice} ms)`);
    assert(marks.card >= marks.gone, '알림이 사라진 뒤 카드');
    const before = features.length;
    await until(() => features.length >= before + 2, '카드가 뜬 뒤의 /features 응답 둘');
    assert.deepEqual(await page.evaluate(() => window.spoken), ['말로 주문하시겠어요?'], '질문을 한 번만 소리로 읽음');
    assert.equal(fixture.speechRequests.length, 1, '서버 음성 요청 한 번(꺼져 있어 브라우저 음성으로 읽음)');
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('첫 화면이 떠 있는 동안 1-1이 아닌 결정(1-2 화면 내리기 묻기, 3-1 남은 단계 안내)은 지금처럼 띄우지 않고 첫 화면도 그대로다', { skip }, async () => {
  const browser = await chromium.launch(options);
  try {
    for (const [session, reply] of [['lower-session', id => asked(id, 'lower_screen')], ['steps-session', stepsNotice]]) {
      const { page, errors, fixture, features } = await open(browser, bootstrap(session), reply, speechStandIns());
      await until(() => features.length >= 3, '첫 화면이 떠 있는 동안 결정을 실은 응답 셋');
      await page.waitForTimeout(300);
      assert.equal(await cover(page).count(), 1, `${session}: 첫 화면이 그대로`);
      assert.equal(await notice(page).count(), 0, `${session}: 보조기구 알림 없음`);
      assert.equal(await askCard(page).count(), 0, `${session}: 묻기 카드 없음`);
      assert.equal(await page.locator('.cart-notice:not([hidden])').filter({ hasText: '단계 남았어요' }).count(), 0, `${session}: 남은 단계 안내 없음`);
      assert.deepEqual(await page.evaluate(() => window.spoken), [], `${session}: 소리로 묻지 않음`);
      if (session === 'lower-session') {
        // 누르면 지금처럼 메뉴 화면에서 같은 결정으로 묻습니다(첫 화면에서는 받지 않았을 뿐).
        await page.mouse.click(540, 400);
        await cover(page).waitFor({ state: 'hidden' });
        await askCard(page).filter({ hasText: '화면을 내려 드릴까요?' }).waitFor();
      }
      fixture.verify(); assert.deepEqual(errors, []);
      await page.close();
    }
  } finally { await browser.close(); }
});

test('음성 인식이 없는 브라우저에서는 첫 화면의 can_offer가 false이고, 1-1 묻기가 와도 알림 없이 첫 화면이 그대로다', { skip }, async () => {
  const browser = await chromium.launch(options);
  try {
    const { page, errors, fixture, features } = await open(browser, bootstrap('no-speech'), id => asked(id, 'voice_order'), speechStandIns(false));
    await until(() => features.length >= 3, '첫 화면이 떠 있는 동안 /features 창 셋');
    await page.waitForTimeout(300);
    assert(features.every(body => body.touch.scene_signals?.can_offer === false), '말로 주문을 물을 수 없음(can_offer false)');
    assert.equal(await cover(page).count(), 1);
    assert.equal(await notice(page).count(), 0);
    assert.equal(await askCard(page).count(), 0);
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('알림이 뜬 뒤 400 ms 안에 첫 화면을 누르면 지금처럼 내려가고, 알림이 사라지면 카드를 띄워 소리로 한 번 묻는다', { skip }, async () => {
  const browser = await chromium.launch(options);
  try {
    // backend는 첫 화면이 준비된 뒤부터 1-1을 엽니다(알림이 뜨는 때를 이 검사가 바로 보도록).
    let asking = false;
    const { page, errors, fixture, features } = await open(browser, bootstrap('aid-press'), id => asking ? asked(id, 'voice_order') : none(id), speechStandIns());
    await page.mouse.move(540, 400);
    asking = true;
    // 알림이 뜨는 순간을 페이지 안에서 기다린 뒤 곧바로 누릅니다.
    await page.evaluate(() => new Promise(resolve => {
      const shown = () => document.querySelector('dialog.start-screen[open] .aid-notice');
      if (shown()) { resolve(); return; }
      new MutationObserver((_, observer) => { if (shown()) { observer.disconnect(); resolve(); } }).observe(document, { subtree: true, childList: true });
    }));
    await page.mouse.click(540, 400);
    await cover(page).waitFor({ state: 'hidden' });
    assert.deepEqual(await pressesOf(page), ['order-start'], '첫 화면의 누름으로 내려감');
    assert.equal(await page.locator('.support-confirm-slot .aid-notice').count(), 1, '알림은 메뉴 화면 위에 남음');
    await askedAloud(page);
    const marks = await page.evaluate(() => window.marks);
    assert(marks.lifted - marks.notice < 400, `누름이 먼저 내림(알림 뒤 ${marks.press - marks.notice} ms에 누름, ${marks.lifted - marks.notice} ms에 내려감)`);
    assert(marks.card >= marks.gone && marks.gone - marks.notice >= 1200 + 160 - 20, '알림이 제때 사라진 뒤 카드');
    const before = features.length;
    await until(() => features.length >= before + 2, '카드가 뜬 뒤의 /features 응답 둘');
    assert.deepEqual(await page.evaluate(() => window.spoken), ['말로 주문하시겠어요?'], '질문을 한 번만 소리로 읽음');
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('카드가 뜨기 전에 backend가 1-1 묻기를 거두면 알림과 첫 화면 내림은 그대로이고, 알림 뒤에 아무것도 띄우지 않는다', { skip }, async () => {
  const browser = await chromium.launch(options);
  try {
    // 첫 화면이 준비된 뒤부터 1-1을 열고, 알림이 뜬 뒤의 응답부터는 거둔(결정 없음) 응답입니다. 다음 응답은 한 터치 창(1초) 뒤라 카드가 뜰
    // 때(알림 뒤 1,360 ms)보다 먼저 옵니다.
    let asking = false, withdrawn = false;
    const { page, errors, fixture, features } = await open(browser, bootstrap('aid-withdrawn'), id => asking && !withdrawn ? asked(id, 'voice_order') : none(id), speechStandIns());
    asking = true;
    await notice(page).waitFor();
    withdrawn = true;
    const asks = features.length;
    await cover(page).waitFor({ state: 'hidden' });
    await until(() => features.length > asks, '거둔 응답');
    await notice(page).waitFor({ state: 'detached' });
    const before = features.length;
    await until(() => features.length >= before + 2, '알림이 사라진 뒤의 /features 응답 둘');
    assert.equal(await askCard(page).count(), 0, '카드 없음');
    assert.deepEqual(await page.evaluate(() => window.spoken), [], '소리로 묻지 않음');
    assert.equal(await page.locator('[data-log-target="voice-mode-toggle"]').getAttribute('aria-checked'), 'false', '말로 주문은 꺼진 채');
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

// 아무도 대답하지 않은 1-1: 말로 주문이 말이 없어 꺼질 때까지(마이크 무음 VOICE_SILENCE_MS 8초, 그 뒤 쉬는 시간 VOICE_AUTO_OFF_MS 30초) 기다립니다.
const autoOffWait = 8000 + 30000 + 15000;
test('스스로 내려간 뒤 아무도 누르지도 말하지도 않으면, 말로 주문이 말이 없어 꺼질 때 첫 화면을 다시 올리고, 다음 1-1(새 결정)도 같은 차례로 소리로 묻는다', { skip }, async () => {
  const browser = await chromium.launch(options);
  try {
    let decision = 'd0001';
    const { page, errors, fixture, features } = await open(browser, bootstrap('aid-again'), id => decision
      ? { ...asked(id, 'voice_order'), support: { ...asked(id, 'voice_order').support, decision_id: decision } } : none(id), speechStandIns());
    await askedAloud(page);
    assert.equal(await cover(page).count(), 0);
    decision = null;                                                // 대답이 없어 backend가 묻기를 거둠
    await askCard(page).waitFor({ state: 'detached' });
    await cover(page).waitFor({ timeout: autoOffWait });
    const before = features.length;
    await until(() => features.length >= before + 2, '다시 올라온 첫 화면의 /features 창 둘');
    assert.equal(features.at(-1).touch.scene_signals?.can_offer, true, '다시 올라온 첫 화면에서도 1-1을 물을 수 있음');
    assert.equal(await page.locator('[data-log-target="voice-mode-toggle"]').getAttribute('aria-checked'), 'false', '말로 주문은 꺼짐');
    assert.equal(await page.locator('.cart-notice:not([hidden])').filter({ hasText: '말씀이 없어' }).count(), 0, '꺼졌다는 알림은 다음 사람에게 남지 않음');
    decision = 'd0002';                                             // 사람이 바뀌어 backend가 다시 엶
    await cover(page).waitFor({ state: 'hidden', timeout: 15000 });
    await askedAloud(page);
    assert.deepEqual(await page.evaluate(() => window.spoken), ['말로 주문하시겠어요?', '말로 주문하시겠어요?'], '결정마다 한 번 소리로 물음');
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('스스로 내려간 뒤 손님이 화면을 한 번 눌렀으면, 말로 주문이 말이 없어 꺼져도 메뉴 화면과 세션에 남는다', { skip }, async () => {
  const browser = await chromium.launch(options);
  try {
    let asking = true;
    const { page, errors, fixture } = await open(browser, bootstrap('aid-stays'), id => asking ? asked(id, 'voice_order') : none(id), speechStandIns());
    await askedAloud(page);
    asking = false;                                                 // 카드가 내려간 뒤의 누름이라 [아니요]가 아니고 말로 주문은 켜진 채입니다.
    await askCard(page).waitFor({ state: 'detached' });
    await page.locator('.header .store-name').click();
    assert.equal(await page.locator('[data-log-target="voice-mode-toggle"]').getAttribute('aria-checked'), 'true');
    await page.locator('[data-log-target="voice-mode-toggle"][aria-checked="false"]').waitFor({ timeout: autoOffWait });
    await page.waitForTimeout(1000);
    assert.equal(await cover(page).count(), 0, '메뉴 화면에 남음');
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('알림이 떠 있는 동안 상품을 누르면 [아니요]로 보고, 옵션 창을 닫은 뒤 같은 묻기를 다시 띄우지 않는다', { skip }, async () => {
  const browser = await chromium.launch(options);
  try {
    let asking = false;
    const { page, errors, fixture, features } = await open(browser, bootstrap('aid-product'), id => asking ? asked(id, 'voice_order') : none(id), speechStandIns());
    const product = await page.locator('[data-log-target="product:americano"]').evaluate(element => element.getBoundingClientRect().toJSON());
    asking = true;
    // 첫 화면이 내려간 뒤의 보호(500 ms)가 끝나고 알림이 아직 떠 있는 때를 페이지 안에서 기다려 바로 누릅니다.
    await page.waitForFunction(() => !document.querySelector('dialog.start-screen[open]') && document.querySelector('.aid-notice')
      && document.querySelector('.kiosk')?.getAttribute('data-armed') === 'true', null, { polling: 'raf' });
    await page.mouse.click(product.x + product.width / 2, product.y + product.height / 2);
    await page.locator('[data-log-target="options-close"]').waitFor();
    await until(() => fixture.reactions.length === 1, '대답 알림');
    assert.deepEqual([fixture.reactions[0].body.support, fixture.reactions[0].body.reaction], ['voice_order', 'refuse']);
    await page.locator('[data-log-target="options-close"]').click();
    const before = features.length;
    await until(() => features.length >= before + 2, '옵션 창을 닫은 뒤의 /features 응답 둘');
    assert.equal(await askCard(page).count(), 0, '다시 묻지 않음');
    assert.deepEqual(await page.evaluate(() => window.spoken), []);
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('세션이 준비되기 전에 곧바로 누른 첫 화면 누름도 메뉴 화면의 보통 누름(대상 밖 아님)으로 그 세션의 첫 누름이 되고, 그 세션에서 처음 나가는 /features 창이 한 번 싣는다', { skip }, async () => {
  const browser = await chromium.launch(options);
  try {
    const page = await browser.newPage({ viewport: { width: 1080, height: 1920 }, deviceScaleFactor: 1 });
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    const fixture = await installOrderResponses(page, bootstrap('start-session'));
    // 세션을 만드는 응답을 붙잡아 두고, 그동안(세션이 준비되기 전) 첫 화면을 누릅니다.
    let release;
    const held = new Promise(resolve => { release = resolve; });
    await page.route('**/api/v1/sessions', async route => { if (route.request().method() === 'POST') await held; await route.fallback(); });
    await page.goto(url);
    await cover(page).waitFor();
    await page.mouse.click(300, 400);
    await cover(page).waitFor({ state: 'hidden' });
    assert.equal(fixture.featureRequests.length, 0, '세션이 준비되기 전에는 창이 나가지 않음');
    release();
    await until(() => fixture.featureRequests.length >= 3, '세션의 /features 창 셋');
    const windows = fixture.featureRequests.map(request => request.body);
    assert.deepEqual([windows[0].screen_id, windows[0].touch.tap_count, windows[0].touch.miss_tap_count], ['menu', 1, 0], '처음 나가는 창이 그 누름을 실음');
    assert.equal(windows.reduce((sum, window) => sum + window.touch.tap_count, 0), 1, '그 누름은 한 번만');
    const log = await page.evaluate(() => window.kioskTouchLogDraft.read());
    const presses = log.events.filter(event => event.sessionId === log.sessionId && event.kind === 'pointer_start');
    assert.equal(log.serverSessionId, 'start-session');
    assert.equal(presses.length, 1, '그 세션의 첫 누름');
    assert.equal(presses[0].screen, 'menu', '새 화면 ID 없이 메뉴 화면');
    const { id, kind, disabled } = presses[0].data.target ?? {};
    assert.deepEqual({ id, kind, disabled }, { id: 'order-start', kind: 'button', disabled: false }, '대상 밖 누름이 아님');
    assert.equal(typeof presses[0].data.heldFrom, 'string', '세션이 준비되기 전의 원래 기록을 가리킴');
    const counts = await page.evaluate(() => window.kioskTouchLogDraft.summarize().counts);
    assert.deepEqual([counts.presses, counts.activeTargetPresses, counts.outsideTargetPresses], [1, 1, 0], '원시 요약: 버튼 안 누름 1, 대상 밖 0');
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('첫 화면이 뜰 때마다(페이지를 열 때 포함) 화면 도움에서 고른 설정을 기본값으로 돌리고 화면 읽기·누름 소리를 끈다', { skip }, async () => {
  const browser = await chromium.launch(options);
  try {
    const page = await browser.newPage({ viewport: { width: 1080, height: 1920 }, deviceScaleFactor: 1 });
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      // 앞 손님이 화면 도움에서 켠 설정이 이 브라우저에 저장돼 있습니다(이 페이지를 처음 열 때 한 번).
      if (!sessionStorage.getItem('stored-once')) {
        sessionStorage.setItem('stored-once', '1');
        localStorage.setItem('kiosk-ui-settings-v1', JSON.stringify({ largeText: true, highContrast: true }));
      }
      // 화면 읽기가 소리를 내지 않도록 브라우저의 음성 합성을 대신합니다.
      window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
      Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: { getVoices: () => [], cancel() {}, speak() {} } });
    });
    const fixture = await installOrderResponses(page, [...bootstrap('reset-1'), ...bootstrap('reset-2')]);
    const stored = () => page.evaluate(() => Object.entries(JSON.parse(localStorage.getItem('kiosk-ui-settings-v1'))).filter(([, on]) => on).map(([key]) => key));
    const classes = () => page.locator('.kiosk').getAttribute('class');
    const tiles = ['support:largeText', 'read-aloud-toggle', 'touch-sound-toggle'];
    const pressed = () => Promise.all(tiles.map(tile => page.locator(`[data-log-target="${tile}"]`).getAttribute('aria-pressed')));
    await page.goto(url);
    await cover(page).waitFor();
    await page.waitForFunction(() => document.querySelector('[data-log-target="product:americano"]')?.disabled === false);
    assert.deepEqual(await stored(), [], '페이지를 열 때 첫 화면이 뜨면 저장한 설정도 기본값');
    assert.doesNotMatch(await classes(), /large-text|high-contrast/);
    await page.mouse.click(540, 960);
    await cover(page).waitFor({ state: 'hidden' });
    await page.locator('.kiosk[data-armed="true"]').waitFor();
    await target(page, 'support-toggle').click();
    for (const tile of tiles) await page.locator(`[data-log-target="${tile}"]`).click();
    assert.deepEqual(await pressed(), ['true', 'true', 'true']);
    await target(page, 'support-close').click();
    assert.match(await classes(), /large-text/);
    await target(page, 'order-restart').click();
    const restart = page.locator('dialog[aria-labelledby="restart-title"][open]');
    await restart.waitFor();
    assert.doesNotMatch(await restart.innerText(), /화면 도움에서 고른 설정은 그대로예요/, '첫 화면을 켠 화면에서는 설정이 남는다고 말하지 않음');
    await target(page, 'order-restart-confirm').click();
    await cover(page).waitFor();
    await page.waitForFunction(() => window.kioskTouchLogDraft.read().serverSessionId === 'reset-2');
    assert.deepEqual(await stored(), [], '처음으로 돌아온 첫 화면에서 고른 설정을 기본값으로');
    assert.doesNotMatch(await classes(), /large-text/);
    assert.deepEqual(await pressed(), ['false', 'false', 'false'], '큰 글씨·화면 읽기·누름 소리가 꺼짐');
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('장바구니를 한 터치 창보다 오래 늦게 받아도, 그동안 누른 첫 화면 누름을 그 세션에서 처음 나가는 /features 창이 한 번 싣는다', { skip }, async () => {
  const browser = await chromium.launch(options);
  try {
    const page = await browser.newPage({ viewport: { width: 1080, height: 1920 }, deviceScaleFactor: 1 });
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    const fixture = await installOrderResponses(page, bootstrap('slow-cart'));
    // 세션은 곧바로 만들고, 첫 장바구니 응답만 붙잡아 둡니다.
    let release;
    const held = new Promise(resolve => { release = resolve; });
    await page.route('**/api/v1/sessions/*/cart', async route => { if (route.request().method() === 'GET') await held; await route.fallback(); });
    await page.goto(url);
    await cover(page).waitFor();
    await until(() => fixture.requests.some(request => request.method === 'POST' && request.path === '/api/v1/sessions'), '세션 만들기');
    await page.mouse.click(300, 400);
    await cover(page).waitFor({ state: 'hidden' });
    // 한 터치 창(FEATURE_WINDOW_MS)보다 오래 장바구니를 기다리게 합니다.
    await page.waitForTimeout(1500);
    assert.equal(fixture.featureRequests.length, 0, '장바구니를 받기 전에는 창이 나가지 않음');
    release();
    await until(() => fixture.featureRequests.length >= 3, '세션의 /features 창 셋');
    const windows = fixture.featureRequests.map(request => request.body);
    assert.equal(windows[0].touch.tap_count, 1, '처음 나가는 창이 그 누름을 실음');
    assert.equal(windows.reduce((sum, window) => sum + window.touch.tap_count, 0), 1, '그 누름은 한 번만');
    fixture.verify(); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
