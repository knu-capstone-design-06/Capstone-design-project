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

async function open(browser, steps, reply = null) {
  const page = await browser.newPage({ viewport: { width: 1080, height: 1920 }, deviceScaleFactor: 1 });
  const errors = [], features = [];
  page.on('pageerror', error => errors.push(error.message));
  const fixture = await installOrderResponses(page, steps);
  if (reply) await page.route('**/api/v1/sessions/*/features', async route => {
    const body = route.request().postDataJSON(); features.push(body);
    const session = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-2));
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(reply(session)) }).catch(() => {});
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

test('첫 화면이 떠 있는 동안 특징 창은 그대로 가고 can_offer는 false이며 묻기 카드를 띄우지 않는다', { skip }, async () => {
  const browser = await chromium.launch(options);
  try {
    const ask = id => ({ ...none(id), ai_available: true, support: { preset: 'large_text', requires_confirmation: true, decided_by: 'jev' } });
    const { page, errors, fixture, features } = await open(browser, bootstrap('start-session'), ask);
    await until(() => features.length >= 2, '첫 화면이 떠 있는 동안 /features 창 두 개');
    assert.equal(await cover(page).count(), 1);
    for (const body of features) {
      assert.equal(body.screen_id, 'menu');
      assert.equal(body.touch.tap_count, 0);
      assert.equal(body.touch.scene_signals?.can_offer, false, '서버에 VITE_TOUCH_INTERACTION_DRAFT=true가 필요함');
    }
    assert.equal(await page.locator('section.support-confirm-sheet').count(), 0, '묻기 카드 없음(덮개 아래에도)');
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
