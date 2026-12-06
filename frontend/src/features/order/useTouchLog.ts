import { useEffect, useRef, useState } from 'react';
import { createTouchLog, distanceToRect, lastPressOn } from './touchLog.ts';
import type { LogContext, LogEvent, Point, Rect, SavedLog } from './touchLog.ts';
import { summarizeTouchLog } from './touchLogSummary.ts';
import type { RawTouchSummary } from './touchLogSummary.ts';
import type { Settings } from './model.ts';
import { measureTouchPilot } from './touchLogFeatures.ts';
import type { TouchPilotPolicy } from './touchLogFeatures.ts';
import type { TouchLogObservation } from './touchLogObservation.ts';
import { backendApi } from '../../shared/api/index.ts';
import { createTouchFeatureTransport } from './touchFeatureTransport.ts';
import type { TransmissionState } from './touchFeatureTransport.ts';
import { createEngineTouchSender } from './engineTouchSender.ts';

// 같은 PC의 AI 엔진 주소(비전 실시간 실행기 --serve의 터치 입구, 실행기가 시작할 때 찍는 http://127.0.0.1:<포트>)를 주면
// /features와 같은 터치 창을 그 엔진의 /touch-windows에도 보냅니다. backend의 AI_ENGINE_URL(ai-engine 앱)과는 다른 주소입니다. 없으면 보내지 않습니다.
const engineTouchSend = createEngineTouchSender(import.meta.env.VITE_AI_ENGINE_URL);

type DraftInspector = { read: () => SavedLog; summarize: () => RawTouchSummary; features: (policy?: TouchPilotPolicy) => ReturnType<typeof measureTouchPilot>; exportJson: () => void; status: () => string | null; transmission: () => TransmissionState | null };
declare global { interface Window { kioskTouchLogDraft?: DraftInspector } }
type Gesture = {
  id: string; context: LogContext; start: Point; last: Point; maxDistance: number;
  cancelled: boolean;
  pointerId: number; startedAt: number; overlappingInputIds: Set<string>;
};
const selector = 'button, a[href]';
function rectOf(element: HTMLElement): Rect {
  const rect = element.getBoundingClientRect();
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
}
// 뷰포트와 스크롤·클리핑 컨테이너에서 실제로 남아 있는 사각 영역입니다.
function visibleRectOf(element: HTMLElement, orderActions: { element: HTMLElement; top: number } | null): Rect | null {
  if (!element.getClientRects().length || getComputedStyle(element).visibility !== 'visible') return null;
  const bounds = element.getBoundingClientRect();
  let left = Math.max(0, bounds.left);
  let top = Math.max(0, bounds.top);
  let right = Math.min(document.documentElement.clientWidth, bounds.right);
  let bottom = Math.min(document.documentElement.clientHeight, bounds.bottom);
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const style = getComputedStyle(parent);
    const clipX = /^(auto|scroll|hidden|clip)$/.test(style.overflowX);
    const clipY = /^(auto|scroll|hidden|clip)$/.test(style.overflowY);
    if (!clipX && !clipY) continue;
    const rect = parent.getBoundingClientRect();
    const innerLeft = rect.left + parent.clientLeft;
    const innerTop = rect.top + parent.clientTop;
    if (clipX) { left = Math.max(left, innerLeft); right = Math.min(right, innerLeft + parent.clientWidth); }
    if (clipY) { top = Math.max(top, innerTop); bottom = Math.min(bottom, innerTop + parent.clientHeight); }
  }
  // 전체 폭의 하단 주문 바 뒤에 있는 부분은 주변 후보의 보이는 영역에서 뺍니다.
  // 주문 바 내부 버튼과 top layer의 옵션 창에는 적용하지 않습니다.
  if (orderActions && !orderActions.element.contains(element)) bottom = Math.min(bottom, orderActions.top);
  return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : null;
}
function targetInfo(element: HTMLElement) {
  return {
    id: element.dataset.logTarget ?? null,
    kind: element.tagName.toLowerCase(),
    disabled: element.matches(':disabled, [aria-disabled="true"]'),
    rect: rectOf(element),
  };
}

export function useTouchLog(screen: string, category: string, productId: string | null, settings: Settings, serverSessionId: string | null, observation: TouchLogObservation, trackFeatures: boolean) {
  const root = useRef<HTMLDivElement>(null);
  const tracker = useRef<ReturnType<typeof createTouchLog> | null>(null);
  const context = useRef<LogContext>({ screen, visitId: '', settings, voiceMode: observation.voice.enabled });
  const previous = useRef<{ screen: string; category: string; productId: string | null; settings: Settings } | null>(null);
  const previousObservation = useRef<TouchLogObservation | null>(null);
  const interruptGestures = useRef<() => void>(() => {});
  // 서버 세션이 준비되기 전에 첫 화면을 누른 누름(order-start)은 그 누름이 시작한 세션의 기록에 한 번 옮겨 적습니다(heldFrom: 원래 기록의 ID).
  // 세션이 준비되기 전의 기록은 /features로 가지 않으므로, 옮겨 적지 않으면 backend가 그 세션의 첫 누름을 받지 못해 1-1·1-2를 묻지 않습니다.
  // 세션 시작 기록과 같은 밀리초에 적으면 그 세션의 첫 구간((화면에 들어온 때, …], touchFeatureTransport.ts)에 들지 않으므로, 그보다 뒤의 첫
  // 기회(다음 화면 상태 기록이나 전송기의 다음 확인)에 적습니다.
  const carry = useRef<{ start: LogEvent; end: LogEvent | null; boundAt: number } | null>(null);
  const flushCarry = () => {
    const held = carry.current, recorder = tracker.current;
    if (!held || !recorder || Date.now() <= held.boundAt) return;
    carry.current = null;
    const fields = (event: LogEvent) => event.data && typeof event.data === 'object' ? event.data as Record<string, unknown> : {};
    const inputId = recorder.record(context.current, 'pointer_start', { ...fields(held.start), overlappingInputIds: [], heldFrom: held.start.id });
    if (held.end) recorder.record(context.current, held.end.kind, { ...fields(held.end), inputId, overlappingInputIds: [] });
  };
  const [transport] = useState(() => createTouchFeatureTransport(
    backendApi.sendFeatureWindow, () => { flushCarry(); return tracker.current?.readForFeatures() ?? null; }, undefined, engineTouchSend,
  ));

  // effect에서 초기화하고 StrictMode 재설정에서도 세션·방문을 유지합니다.
  useEffect(() => {
    if (!tracker.current) {
      let storage: Storage | null = null;
      try { storage = sessionStorage; } catch { /* 메모리에만 기록 */ }
      tracker.current = createTouchLog(storage, undefined, undefined, trackFeatures);
      if (tracker.current.resumed) {
        const last = tracker.current.read().events.at(-1);
        tracker.current.record(last ?? { screen, visitId: '', settings }, 'session_end', { reason: 'page_reload' });
        tracker.current.newSession();
      }
      context.current = { screen, visitId: crypto.randomUUID(), settings: { ...settings }, voiceMode: observation.voice.enabled };
      tracker.current.record(context.current, 'session_start', { reason: 'page_load', server_session_id: null });
      tracker.current.record(context.current, 'screen_enter', { visibility: document.visibilityState });
      previous.current = { screen, category, productId, settings: { ...settings } };
    }
    const recorder = tracker.current;
    const gestures = new Map<number, Gesture>();
    const cancelled = new Map<number, Gesture>();
    const interrupt = () => {
      for (const gesture of gestures.values()) recorder.record(gesture.context, 'pointer_interrupted', {
        inputId: gesture.id, lastObserved: gesture.last, pointerId: gesture.pointerId,
        durationMs: Math.max(0, performance.now() - gesture.startedAt),
        maxObservedDistance: gesture.maxDistance, overlappingInputIds: [...gesture.overlappingInputIds],
      });
      gestures.clear(); cancelled.clear();
    };
    interruptGestures.current = interrupt;
    const record = (kind: string, data: unknown) => recorder.record(context.current, kind, data);
    const point = (event: PointerEvent) => ({ x: event.clientX, y: event.clientY });
    function down(event: PointerEvent) {
      if (!root.current?.contains(event.target as Node)) return;
      const startedAt = performance.now();
      // 이전 취소 입력을 다음 제스처와 연결하지 않습니다.
      if (!gestures.size) cancelled.clear();
      const scope = root.current.querySelector<HTMLDialogElement>('dialog[open]') ?? root.current;
      const element = (event.target as Element).closest<HTMLElement>(selector);
      const target = element && scope.contains(element) ? targetInfo(element) : null;
      const start = point(event);
      const bar = scope === root.current ? root.current.querySelector<HTMLElement>('.order-actions') : null;
      const orderActions = bar && bar.getClientRects().length && getComputedStyle(bar).visibility === 'visible'
        ? { element: bar, top: bar.getBoundingClientRect().top } : null;
      const candidates = target ? [] : [...scope.querySelectorAll<HTMLElement>(selector)]
        .filter(candidate => !candidate.matches(':disabled, [aria-disabled="true"]'))
        .map(candidate => {
          const visibleRect = visibleRectOf(candidate, orderActions);
          return visibleRect ? { ...targetInfo(candidate), visibleRect, distance: distanceToRect(start, visibleRect) } : null;
        })
        .filter(candidate => candidate !== null);
      const minimum = candidates.length ? Math.min(...candidates.map(candidate => candidate.distance)) : null;
      const id = record('pointer_start', {
        start, target, pointerType: event.pointerType || 'unknown', isPrimary: event.isPrimary,
        pointerId: event.pointerId, overlappingInputIds: [...gestures.values()].map(gesture => gesture.id),
        nearestCandidates: candidates.filter(candidate => candidate.distance === minimum),
      });
      const overlappingInputIds = new Set([...gestures.values()].map(gesture => gesture.id));
      for (const gesture of gestures.values()) gesture.overlappingInputIds.add(id);
      gestures.set(event.pointerId, { id, context: structuredClone(context.current), start, last: start, maxDistance: 0,
        cancelled: false, pointerId: event.pointerId, startedAt, overlappingInputIds });
    }
    function move(event: PointerEvent) {
      const gesture = gestures.get(event.pointerId);
      if (!gesture) return;
      gesture.last = point(event);
      gesture.maxDistance = Math.max(gesture.maxDistance, Math.hypot(gesture.last.x - gesture.start.x, gesture.last.y - gesture.start.y));
    }
    function end(event: PointerEvent) {
      const gesture = gestures.get(event.pointerId);
      if (!gesture) return;
      if (event.type !== 'pointercancel') move(event);
      gesture.cancelled = event.type === 'pointercancel';
      recorder.record(gesture.context, 'pointer_end', {
        inputId: gesture.id, start: gesture.start,
        end: gesture.cancelled ? null : gesture.last, lastObserved: gesture.last,
        maxObservedDistance: gesture.maxDistance, cancelled: gesture.cancelled,
        pointerId: gesture.pointerId, durationMs: Math.max(0, performance.now() - gesture.startedAt),
        overlappingInputIds: [...gesture.overlappingInputIds],
      });
      gestures.delete(event.pointerId);
      if (gesture.cancelled) cancelled.set(event.pointerId, gesture);
    }
    const positions = new WeakMap<Element, Point>();
    function scroll(event: Event) {
      const element = event.target === document ? document.scrollingElement : event.target;
      if (!(element instanceof Element)) return;
      if (element !== document.scrollingElement && !root.current?.contains(element)) return;
      const position = { x: element.scrollLeft, y: element.scrollTop };
      const before = positions.get(element);
      if (before && before.x === position.x && before.y === position.y) return;
      positions.set(element, position);
      record('scroll', {
        container: element === document.scrollingElement ? 'document' : (element as HTMLElement).dataset.logScroll ?? (element as HTMLElement).dataset.logTarget ?? null,
        before: before ?? null, after: position,
        // 시간상 겹치는 후보일 뿐, 프로그램 스크롤이나 입력 의도를 확정하지 않습니다.
        inputCandidates: [...gestures.values(), ...cancelled.values()].map(gesture => gesture.id),
      });
    }
    if (document.scrollingElement) positions.set(document.scrollingElement, { x: document.scrollingElement.scrollLeft, y: document.scrollingElement.scrollTop });
    root.current?.querySelectorAll('*').forEach(element => positions.set(element, { x: element.scrollLeft, y: element.scrollTop }));
    function touchEnd(event: TouchEvent) { if (!event.touches.length) cancelled.clear(); }
    function pageHide() {
      interrupt();
      record('screen_leave', { reason: 'pagehide' });
      record('session_suspend', { reason: 'pagehide' });
    }
    function pageShow(event: PageTransitionEvent) {
      if (event.persisted) {
        context.current = { ...context.current, visitId: crypto.randomUUID() };
        record('session_resume', { reason: 'bfcache' }); record('screen_enter', { visibility: document.visibilityState });
      }
    }
    function visibilityChange() {
      record('visibility_change', { visibility: document.visibilityState });
      if (document.visibilityState !== 'visible') interrupt();
    }
    const inspector: DraftInspector = {
      read: () => recorder.read(), status: () => recorder.getWarning(),
      transmission: () => trackFeatures ? transport.status() : null,
      summarize: () => summarizeTouchLog(recorder.read()),
      features: policy => measureTouchPilot(recorder.read(), Date.now(), 2000, policy),
      exportJson() {
        const url = URL.createObjectURL(new Blob([JSON.stringify(recorder.read(), null, 2)], { type: 'application/json' }));
        const link = document.createElement('a'); link.href = url; link.download = 'touch-log-draft.json'; link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      },
    };
    window.kioskTouchLogDraft = inspector;
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('pointermove', move, true);
    document.addEventListener('pointerup', end, true);
    document.addEventListener('pointercancel', end, true);
    document.addEventListener('scroll', scroll, true);
    document.addEventListener('visibilitychange', visibilityChange);
    document.addEventListener('touchend', touchEnd, { passive: true });
    document.addEventListener('touchcancel', touchEnd, { passive: true });
    window.addEventListener('pagehide', pageHide);
    window.addEventListener('pageshow', pageShow);
    return () => {
      document.removeEventListener('pointerdown', down, true); document.removeEventListener('pointermove', move, true);
      document.removeEventListener('pointerup', end, true); document.removeEventListener('pointercancel', end, true);
      document.removeEventListener('scroll', scroll, true);
      document.removeEventListener('visibilitychange', visibilityChange);
      document.removeEventListener('touchend', touchEnd); document.removeEventListener('touchcancel', touchEnd);
      window.removeEventListener('pagehide', pageHide); window.removeEventListener('pageshow', pageShow);
      if (window.kioskTouchLogDraft === inspector) delete window.kioskTouchLogDraft;
      if (interruptGestures.current === interrupt) interruptGestures.current = () => {};
    };
  }, []);

  useEffect(() => {
    const recorder = tracker.current;
    const prior = previous.current;
    if (!recorder || !prior) return;
    if (recorder.getServerSessionId() !== serverSessionId) {
      interruptGestures.current();
      const held = serverSessionId && recorder.getServerSessionId() === null ? lastPressOn(recorder.read(), 'order-start') : null;
      recorder.record(context.current, 'screen_leave', { reason: 'server_session_change' });
      recorder.record(context.current, 'session_end', { reason: 'server_session_change' });
      recorder.newSession(serverSessionId);
      context.current = { screen, visitId: crypto.randomUUID(), settings: { ...settings }, voiceMode: observation.voice.enabled };
      previousObservation.current = null;
      recorder.record(context.current, 'session_start', { reason: 'server_session_change', server_session_id: serverSessionId });
      recorder.record(context.current, 'screen_enter', { visibility: document.visibilityState });
      carry.current = held ? { ...held, boundAt: Date.now() } : null;
      prior.screen = screen;
    }
    if (prior.screen !== screen) {
      recorder.record(context.current, 'screen_leave', { to: screen });
      context.current = { screen, visitId: crypto.randomUUID(), settings: { ...settings }, voiceMode: observation.voice.enabled };
      recorder.record(context.current, 'screen_enter', { from: prior.screen, visibility: document.visibilityState });
    }
    if (prior.category !== category) recorder.record(context.current, 'category_change', { from: prior.category, to: category });
    if (prior.productId !== productId) {
      if (prior.productId) recorder.record(context.current, 'options_close', { productId: prior.productId });
      if (productId) recorder.record(context.current, 'options_open', { productId });
    }
    if (JSON.stringify(prior.settings) !== JSON.stringify(settings)) {
      recorder.record(context.current, 'ui_settings_change', { before: prior.settings, after: settings });
    }
    context.current.settings = { ...settings };
    context.current.voiceMode = observation.voice.enabled;
    for (const key of ['order', 'selection', 'voice'] as const) {
      const before = previousObservation.current?.[key] ?? null;
      const after = observation[key];
      if (previousObservation.current === null || JSON.stringify(before) !== JSON.stringify(after)) {
        recorder.record(context.current, `${key}_state_change`, { before, after });
      }
    }
    previousObservation.current = structuredClone(observation);
    previous.current = { screen, category, productId, settings: { ...settings } };
    flushCarry();
  }, [screen, category, productId, settings, serverSessionId, observation]);

  return { root, transport };
}
