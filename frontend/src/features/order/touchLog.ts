// 로컬 검토용 초안. contract의 집계 통계나 서버 전송 형식이 아닙니다.
export const touchLogKey = 'kiosk-touch-log-draft-v1';
export const logLimit = 1000;
export type Point = { x: number; y: number };
export type Rect = { x: number; y: number; width: number; height: number };
export type LogContext = { screen: string; visitId: string; settings: unknown; voiceMode?: boolean };
export type LogEvent = LogContext & {
  id: string; sessionId: string; serverSessionId: string | null; occurredAt: string; elapsedMs: number;
  kind: string; data: unknown;
};
type StoragePort = Pick<Storage, 'getItem' | 'setItem'>;
export type SavedLog = { version: 1; sessionId: string; serverSessionId: string | null; startedAt: number; events: LogEvent[] };
export type FeatureLog = SavedLog & { discardedThrough?: number };
type FeatureEntry = { event: LogEvent; timestamp: number; sequence: number };

export function distanceToRect(point: Point, rect: Rect) {
  return Math.hypot(
    Math.max(rect.x - point.x, 0, point.x - rect.x - rect.width),
    Math.max(rect.y - point.y, 0, point.y - rect.y - rect.height),
  );
}

/**
 * 지금 로컬 세션에서 그 대상(data-log-target)을 누른 마지막 누름과 그 끝(pointer_end나 pointer_interrupted, 아직 없으면 null)입니다.
 * 서버 세션이 준비되기 전의 첫 화면 누름(order-start)을 그 누름이 시작한 세션의 기록에 옮겨 적는 데 씁니다(useTouchLog).
 */
export function lastPressOn(saved: SavedLog, targetId: string): { start: LogEvent; end: LogEvent | null } | null {
  const events = saved.events.filter(event => event.sessionId === saved.sessionId);
  const field = (event: LogEvent, key: string) => event.data && typeof event.data === 'object' ? (event.data as Record<string, unknown>)[key] : undefined;
  const start = [...events].reverse().find(event => {
    const target = field(event, 'target');
    return event.kind === 'pointer_start' && !!target && typeof target === 'object' && (target as Record<string, unknown>).id === targetId;
  });
  if (!start) return null;
  const end = events.find(event => (event.kind === 'pointer_end' || event.kind === 'pointer_interrupted') && field(event, 'inputId') === start.id) ?? null;
  return { start, end };
}

export function createTouchLog(storage: StoragePort | null, id = () => crypto.randomUUID(), now = () => Date.now(), collectFeatures = false) {
  let warning: string | null = null;
  let saved: SavedLog = { version: 1, sessionId: id(), serverSessionId: null, startedAt: now(), events: [] };
  let resumed = false;
  const featureEvents: FeatureEntry[] = [], featureScrolls: FeatureEntry[] = [];
  let sequence = 0;
  let discardedThrough: number | undefined;
  try {
    const raw = storage?.getItem(touchLogKey);
    if (raw) {
      const value = JSON.parse(raw) as SavedLog;
      if (value.version !== 1 || typeof value.sessionId !== 'string' || !Number.isFinite(value.startedAt)
        || !Array.isArray(value.events) || !value.events.every(event => event && typeof event.id === 'string'
          && typeof event.sessionId === 'string' && typeof event.kind === 'string')) throw new Error('invalid log');
      saved = { ...value, serverSessionId: value.serverSessionId ?? null,
        events: value.events.slice(-logLimit).map(event => ({ ...event, serverSessionId: event.serverSessionId ?? null })) };
      resumed = true;
    }
  } catch { warning = '저장된 로그를 복원하지 못해 새 로컬 세션을 시작했습니다.'; }
  if (!storage) warning = '저장소를 사용할 수 없어 메모리에만 기록합니다.';
  function persist() {
    try { storage?.setItem(touchLogKey, JSON.stringify(saved)); }
    catch { warning = '로그 저장 실패: 메모리에만 기록되며 새로고침 시 유실될 수 있습니다.'; }
  }
  function record(context: LogContext, kind: string, data: unknown = null) {
    const timestamp = now();
    const event: LogEvent = {
      ...context, id: id(), sessionId: saved.sessionId, serverSessionId: saved.serverSessionId,
      occurredAt: new Date(timestamp).toISOString(), elapsedMs: Math.max(0, timestamp - saved.startedAt), kind, data,
    };
    // 설정·이벤트 객체의 후속 변경으로 이전 기록이 변하지 않게 복사합니다.
    const snapshot = structuredClone(event);
    saved.events.push(snapshot);
    saved.events = saved.events.slice(-logLimit);
    if (collectFeatures) {
      // 스크롤이 많이 기록되어도 현재 세션의 화면·주문 상태는 별도 보관합니다.
      const history = kind === 'scroll' ? featureScrolls : featureEvents;
      history.push({ event: snapshot, timestamp, sequence: sequence++ });
      if (history.length > logLimit) {
        const removed = history.shift()!;
        discardedThrough = Math.max(discardedThrough ?? removed.timestamp, removed.timestamp);
      }
    }
    persist();
    return event.id;
  }
  return {
    resumed,
    record,
    newSession(serverSessionId: string | null = null) {
      featureEvents.length = 0;
      featureScrolls.length = 0;
      sequence = 0;
      discardedThrough = undefined;
      saved.sessionId = id(); saved.serverSessionId = serverSessionId; saved.startedAt = now(); persist();
    },
    read() { return structuredClone(saved); },
    readForFeatures(): FeatureLog {
      const events = [...featureEvents, ...featureScrolls].sort((a, b) => a.sequence - b.sequence).map(entry => entry.event);
      return structuredClone({ ...saved, events, discardedThrough });
    },
    getServerSessionId() { return saved.serverSessionId; },
    getWarning() { return warning; },
  };
}
