import { ApiError } from '../../shared/api/index.ts';
import { createSpeechCapture, findRecognition } from './speech.ts';
import type { RecognitionFactory, SpeechCapture, SpeechErrorCode, SpeechResult } from './speech.ts';
import type { VoiceApi, VoiceRequestStatus, VoiceStatus } from './voiceApi.ts';
import type { ReplySpeaker } from './replySpeech.ts';

export type VoicePhase = 'idle' | 'listening' | 'processing' | 'speaking';
/** 음성 모드가 저절로 꺼진 이유. silence: 마이크가 무음으로 연달아 닫힘. idle: 켜진 채 한동안 쓰지 않음. */
export type VoiceAutoOffReason = 'silence' | 'idle';
/** session_expired: 주문을 마친 세션이라 backend가 새 음성 요청을 410으로 거절했습니다. */
export type VoiceInputError = SpeechErrorCode | 'no_session' | 'request_failed' | 'session_expired';
export type VoiceSnapshot = {
  supported: boolean;
  /** 음성 모드. 켜져 있어도 마이크는 phase가 listening일 때만 열립니다. */
  enabled: boolean;
  /** stop/abort 후 실제 onend까지 유지합니다. 화면 읽기와 마이크의 중첩을 막습니다. */
  microphoneActive: boolean;
  phase: VoicePhase;
  partialText: string;
  /** 마지막으로 Chrome이 확정 인식한 문장. 모드를 끄거나 세션이 바뀌면 지웁니다. */
  lastTranscript: string;
  lastResult: VoiceRequestStatus | null;
  /** 확인 질문을 덮어쓰지 않고 서버 실패 문장을 표시합니다. */
  failureReplyText: string | null;
  /** 현재 이용 중 마지막 안내. 다시 듣기는 주문 요청이나 자동 재청취를 하지 않습니다. */
  lastReplyText: string | null;
  error: VoiceInputError | null;
  /** 쓰지 않아 저절로 꺼졌을 때 그 이유. 다시 켜거나 세션이 바뀌면 지웁니다. */
  autoOff: VoiceAutoOffReason | null;
  /** 재생 실패 시 화면의 질문을 유지하고 수동 재청취를 제공합니다. */
  replyAudioError: boolean;
  /**
   * 모드를 끈 뒤에도 결과를 기다리는 음성 요청이 있는지입니다(setEnabled(false, { settle: true })). 그 결과는 읽거나 다시 듣지 않고
   * onResult로만 넘깁니다. 서버가 그 요청이 어떻게 끝났는지 답하거나(결과, 받지 않음, 요청·세션 없음) 다른 끄기·세션 변경이 그 요청을 버리면 false입니다.
   * 답이 없거나 실패한 조회와 계약 밖의 답(follow)으로는 끝나지 않습니다.
   */
  settling: boolean;
};
export type VoiceControllerOptions = {
  api: VoiceApi;
  /** 개발 샘플의 인식 확인용. 세션 없이 동작하며 서버 요청·결과 콜백을 실행하지 않습니다. */
  recognitionOnly?: boolean;
  /** 기본값은 브라우저의 SpeechRecognition입니다. 없으면 음성 모드를 켤 수 없습니다. */
  recognition?: RecognitionFactory | null;
  /** 결과가 정해질 때마다 불립니다. 장바구니 반영·MCP 실행은 부르는 쪽이 합니다. */
  onResult?: (result: VoiceRequestStatus) => void;
  /**
   * 모드를 끈 뒤 결과를 기다린 요청(settle)이 결과 없이 끝날 때(서버가 요청을 받지 않음(끝난 세션의 410 포함), 그 요청이나 세션이 없다는 답) settling이 거짓이 되기 전에
   * 한 번 불립니다(결과가 있으면 onResult가 같은 때에 불림). 부르는 쪽은 그동안 서버가 바꿨을 수 있는 장바구니를 이때 다시 읽습니다.
   * 접수 요청에 받았는지 알 수 없는 답(5xx, 계약의 거절이 아닌 4xx 등)이 오면 같은 키로 다시 보내며 부르지 않습니다(follow).
   */
  onSettledWithoutResult?: () => void;
  /** 주입한 경우 reply_text를 읽고, 성공적으로 끝난 질문 뒤에만 다시 듣습니다. */
  replySpeaker?: ReplySpeaker;
  /**
   * 들은 말을 서버에 보내기 전에 부르는 쪽이 읽습니다(예: 주문 확인·주문하기를 말로 받는 주문 화면). false를 돌려주면 보내지 않고,
   * 'listen'을 돌려주면 보내지 않은 채 이 마이크가 닫힌 뒤 다시 듣습니다.
   * 화면이 소리로 물은 질문(ask)의 첫 대답은 그 대답을 받는 곳이 먼저 읽고, 받아들인 말만 여기에 옵니다.
   */
  beforeSubmit?: (text: string) => boolean | 'listen';
  /**
   * 서버 안내(reply_text) 없이 끝난 주문(completed)에 읽을 확인 문장입니다(부르는 쪽 화면이 그때 보이는 문장, 예: 장바구니에 반영했어요).
   * 없으면 읽지 않고 바로 다시 듣습니다.
   */
  completedReply?: (result: VoiceRequestStatus) => string | null;
  silenceMs?: number;
  /** 마이크가 무음으로 이 횟수만큼 연달아 닫히면 음성 모드를 끕니다. 0이면 끄지 않습니다. */
  autoOffSilences?: number;
  /** 마이크와 처리가 모두 쉬는 상태가 이 시간(ms) 동안 이어지면 음성 모드를 끕니다. 0이면 끄지 않습니다. */
  autoOffMs?: number;
  minConfidence?: number;
  pollIntervalMs?: number;
  createKey?: () => string;
};

// 제안값입니다. docs/Voice-MCP-Implementation.md의 미정 항목을 참고합니다.
export const VOICE_SILENCE_MS = 8_000;
export const VOICE_MIN_CONFIDENCE = 0.3;
// 손님이 떠났거나 음성을 쓰지 않는 것으로 봅니다. 다음 손님이 켜진 음성 모드를 이어받지 않게 합니다.
export const VOICE_AUTO_OFF_SILENCES = 2;
export const VOICE_AUTO_OFF_MS = 30_000;
// 계약(contract/voice.openapi.yaml)의 상태 조회 간격 1초 이상을 따릅니다. 받았는지 알 수 없는 접수 요청과 답이 없던 상태 조회도 이 간격으로 다시 보냅니다.
const POLL_INTERVAL_MS = 1_000;
const MAX_AUTO_RELISTENS = 3;
const POST_REPLY_MIC_DELAY_MS = 400;
const SETTLED = new Set<VoiceStatus>(['completed', 'needs_confirmation', 'needs_clarification', 'ignored', 'failed']);
// 손님의 대답이 필요한 결과에서는 마이크를 다시 엽니다.
const ASKS_USER = new Set<VoiceStatus>(['needs_confirmation', 'needs_clarification']);

/** backend가 오류 응답에 실은 code입니다(음성 API의 { code, detail }). 응답이 아니거나 code가 없으면 null입니다. */
function errorCode(error: unknown): string | null {
  if (!(error instanceof ApiError)) return null;
  const body = error.body;
  return typeof body === 'object' && body !== null && 'code' in body && typeof body.code === 'string' ? body.code : null;
}

function isSessionExpired(error: unknown): boolean {
  return error instanceof ApiError && error.status === 410 && errorCode(error) === 'session_expired';
}

// 계약이 정한 접수 거절 다섯 가지입니다(contract/voice.openapi.yaml의 POST /api/v1/sessions/{session_id}/voice/requests 응답 404·409·410·422).
// HTTP 상태 코드와 code가 함께 맞아야 거절이고, backend는 이 거절을 모두 요청을 저장하기 전에 냅니다.
const REFUSALS: ReadonlyArray<readonly [number, string]> = [
  [404, 'session_not_found'], [409, 'request_in_progress'], [409, 'idempotency_key_reused'], [410, 'session_expired'], [422, 'invalid_request'],
];

/** 접수 요청에 backend가 받지 않았다고 답했는지입니다(REFUSALS의 하나). 그 밖의 4xx는 code가 있어도 받았는지 알 수 없는 답입니다. */
function isRefused(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  const code = errorCode(error);
  return REFUSALS.some(([status, refusal]) => error.status === status && code === refusal);
}

/** 접수 응답(2xx)의 요청 ID입니다. 본문에 공백만이 아닌 문자열 request_id가 없으면(null, 빈 값, 다른 형식) null입니다. */
function acceptedId(answer: unknown): string | null {
  const id = typeof answer === 'object' && answer !== null && 'request_id' in answer ? answer.request_id : null;
  return typeof id === 'string' && id.trim() !== '' ? id : null;
}

/**
 * 상태 조회의 2xx가 조회한 요청(requestId)의 계약 상태 객체(contract/voice.openapi.yaml의 VoiceRequestStatus)이고 끝난 상태인지입니다.
 * request_id는 조회한 요청의 ID, status는 SETTLED의 하나, reply_text 문자열이나 null, tool_calls 배열, actions 문자열 배열, error null이나
 * 객체여야 하고 다른 필드는 보지 않습니다. 아니면 끝이 아니라서 실패한 조회처럼 다시 묻습니다.
 */
function isSettledStatus(answer: unknown, requestId: string): answer is VoiceRequestStatus {
  if (typeof answer !== 'object' || answer === null) return false;
  const { request_id: id, status, reply_text: reply, tool_calls: tools, actions, error } = answer as Record<string, unknown>;
  return id === requestId && typeof status === 'string' && SETTLED.has(status as VoiceStatus)
    && (reply === null || typeof reply === 'string') && Array.isArray(tools)
    && Array.isArray(actions) && actions.every(action => typeof action === 'string')
    && (error === null || (typeof error === 'object' && !Array.isArray(error)));
}

/** 상태 조회에 서버가 그 요청이나 세션이 없다고 답했는지입니다(계약의 404 voice_request_not_found·session_not_found). */
function isRequestGone(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.status !== 404) return false;
  const code = errorCode(error);
  return code === 'voice_request_not_found' || code === 'session_not_found';
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve(); }, ms);
    function cancel() { clearTimeout(timer); reject(signal.reason); }
    signal.addEventListener('abort', cancel, { once: true });
  });
}

/**
 * 음성 모드를 켜고 끄는 독립 기능입니다. 화면 버튼은 만들지 않습니다.
 * 켜면 바로 한 문장을 듣고, 서버 해석 결과가 질문이면 대답을 듣기 위해 다시 엽니다.
 */
export class VoiceController {
  private readonly api: VoiceApi;
  private readonly recognitionOnly: boolean;
  private readonly recognition: RecognitionFactory | null;
  private readonly onResult: (result: VoiceRequestStatus) => void;
  private readonly onSettledWithoutResult: () => void;
  private readonly replySpeaker: ReplySpeaker | undefined;
  private readonly beforeSubmit: (text: string) => boolean | 'listen';
  private readonly completedReply: (result: VoiceRequestStatus) => string | null;
  private readonly minConfidence: number;
  private readonly pollIntervalMs: number;
  private readonly createKey: () => string;
  private readonly silenceMs: number;
  private readonly autoOffSilences: number;
  private readonly autoOffMs: number;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  // 마이크가 무음으로 연달아 닫힌 횟수. 말을 받거나 모드를 켜거나 세션이 바뀌면 0으로 돌아갑니다.
  private silentEnds = 0;
  private state: VoiceSnapshot;
  private listeners = new Set<() => void>();
  private capture: SpeechCapture | null = null;
  // Chrome의 stop/abort 뒤 onend가 올 때까지 다음 인식 시작을 기다립니다.
  private pendingListen: boolean | null = null;
  // 끈 마이크. Chrome은 abort 뒤에도 onend 전까지 결과·오류를 보낼 수 있어 onend만 받습니다.
  private readonly cancelled = new WeakSet<SpeechCapture>();
  private processing: AbortController | null = null;
  private reply: AbortController | null = null;
  private replyBlocked = false;
  private context = { sessionId: '', screenId: '' };
  // 확인·질문 결과 뒤 대답을 기다리는 중. 마이크가 닫혀도 다음 결과가 나올 때까지 유지합니다.
  private awaitingAnswer = false;
  // 주문이 진행된 결과(completed) 뒤: 질문은 아니지만 손님이 이어 말할 차례라 확인을 읽은 뒤 다시 듣습니다(같은 문장이어도 막지 않음).
  private continueAfterResult = false;
  private autoRelistenCount = 0;
  private lastAutoRelistenQuestion: string | null = null;
  // backend가 이 세션의 새 음성 요청을 410으로 거절함. 세션이 바뀔 때까지 다시 듣지 않습니다.
  private sessionExpired = false;
  // 화면이 스스로 소리로 물은 질문(ask)의 대답을 받을 곳. 그 뒤 처음 받은 말 하나에만 쓰고, 모드를 끄거나 세션이 바뀌면 버립니다.
  private pendingAnswer: ((text: string) => boolean) | null = null;
  // 화면이 소리로 물은 질문과 그 질문을 끝까지 읽었을 때 부를 곳(ask의 played). 같은 질문을 '마지막 안내 다시 듣기'로 끝까지 읽어도 부릅니다.
  private askPlayed: { text: string; played: () => void } | null = null;
  // 모드를 끈 뒤 한 번 읽는 안내(announce). 모드를 다시 켜거나 소리로 묻거나 세션이 바뀌면 멈춥니다.
  private announcement: AbortController | null = null;

  constructor(options: VoiceControllerOptions) {
    this.api = options.api;
    this.recognitionOnly = options.recognitionOnly ?? false;
    this.recognition = options.recognition === undefined ? findRecognition() : options.recognition;
    this.onResult = options.onResult ?? (() => {});
    this.onSettledWithoutResult = options.onSettledWithoutResult ?? (() => {});
    this.replySpeaker = options.replySpeaker;
    this.beforeSubmit = options.beforeSubmit ?? (() => true);
    this.completedReply = options.completedReply ?? (() => null);
    this.silenceMs = options.silenceMs ?? VOICE_SILENCE_MS;
    this.autoOffSilences = options.autoOffSilences ?? VOICE_AUTO_OFF_SILENCES;
    this.autoOffMs = options.autoOffMs ?? VOICE_AUTO_OFF_MS;
    this.minConfidence = options.minConfidence ?? VOICE_MIN_CONFIDENCE;
    this.pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
    this.createKey = options.createKey ?? (() => crypto.randomUUID());
    this.state = { supported: this.recognition !== null, enabled: false, microphoneActive: false, phase: 'idle', partialText: '', lastTranscript: '', lastResult: null, failureReplyText: null, lastReplyText: null, error: null, autoOff: null, replyAudioError: false, settling: false };
  }
  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private set(patch: Partial<VoiceSnapshot>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach(listener => listener());
  }

  /** 세션이 바뀌면 진행 중인 듣기·처리를 버립니다. screen_id는 다음 발화부터 적용됩니다. */
  setContext(context: { sessionId: string; screenId: string }) {
    if (context.sessionId !== this.context.sessionId) {
      this.askPlayed = null;
      this.endAnnouncement();
      this.halt();
      this.awaitingAnswer = false;
      this.continueAfterResult = false;
      this.sessionExpired = false;
      this.silentEnds = 0;
      this.set({ lastTranscript: '', lastResult: null, failureReplyText: null, lastReplyText: null, error: null, autoOff: null, replyAudioError: false });
    }
    this.context = { ...context };
  }

  /**
   * 판단 모델이나 손님이 음성 모드를 켜고 끕니다. 켜면 바로 듣기 시작합니다.
   * settle: 끌 때 이미 서버가 받은 음성 요청은 버리지 않고 결과를 기다려 onResult로 넘깁니다(읽거나 다시 듣지 않음, 예: 처음으로 창이 열릴 때).
   */
  setEnabled(enabled: boolean, options: { settle?: boolean } = {}): boolean {
    if (!enabled) {
      this.askPlayed = null;
      const settling = Boolean(options.settle && this.processing);
      this.halt(settling);
      this.awaitingAnswer = false;
      this.continueAfterResult = false;
      this.silentEnds = 0;
      this.set({ enabled: false, lastTranscript: '', lastResult: null, failureReplyText: null, lastReplyText: null, error: null, autoOff: null, replyAudioError: false, settling });
      return true;
    }
    if (!this.recognition) { this.set({ error: 'not_supported' }); return false; }
    this.endAnnouncement();
    // 다시 켜면 결과를 기다리던 요청은 버립니다(그 결과가 새로 여는 마이크와 겹치지 않게). 부르는 쪽은 보통 그 요청이 끝난 뒤에 켭니다.
    if (this.state.settling) { this.processing?.abort(); this.processing = null; this.set({ settling: false }); }
    if (!this.state.enabled) {
      this.silentEnds = 0;
      this.set({ enabled: true, lastTranscript: '', lastResult: null, failureReplyText: null, lastReplyText: null, error: null, autoOff: null, replyAudioError: false });
    }
    return this.listen();
  }

  /**
   * 화면이 스스로 묻는 질문을 소리로 읽으며 음성 모드를 켭니다(예: 화면을 누르기 어려울 수 있는 손님에게 묻는 1-1 말로 주문 질문).
   * 서버의 질문처럼 끝까지 읽고, 마이크 종료와 끝소리 시간(POST_REPLY_MIC_DELAY_MS)을 기다린 뒤 대답을 듣습니다(짧은 대답도 받음).
   * 그 뒤 처음 받은 말을 answer에 넘기고, answer가 false를 돌려주면 그 말은 서버에 보내지 않습니다. 읽을 수 없으면(읽기 보류,
   * 합성 없음) 읽지 않고 바로 듣습니다.
   */
  /** played: 질문을 끝까지 읽었을 때(읽는 장치가 성공으로 끝났을 때)만 한 번 부릅니다. 읽지 못하고 듣기만 하면 부르지 않습니다. */
  ask(question: string, answer: (text: string) => boolean, played?: () => void): boolean {
    if (!this.recognition) { this.set({ error: 'not_supported' }); return false; }
    this.endAnnouncement();
    this.halt();
    this.awaitingAnswer = true;
    this.continueAfterResult = false;
    this.silentEnds = 0;
    this.pendingAnswer = answer;
    this.askPlayed = played ? { text: question, played } : null;
    this.set({ enabled: true, lastTranscript: '', lastResult: null, failureReplyText: null, lastReplyText: question, error: null, autoOff: null, replyAudioError: false });
    if (this.replyBlocked || !this.replySpeaker) return this.open(true);
    this.clearIdle();
    const reply = new AbortController();
    this.reply = reply;
    this.set({ phase: 'speaking' });
    void this.readReply(question, reply, true, true, played);
    return true;
  }

  /**
   * 음성 모드를 끄고(켜져 있으면 setEnabled(false)와 같이) 문장 하나를 읽습니다. 다 읽어도 듣지 않습니다(예: 말로 한 주문이 끝난 뒤의
   * 주문번호). 서버 안내처럼 마이크가 실제로 닫힌 뒤(waitForMicrophoneEnd) 읽고, 모드를 다시 켜거나(setEnabled·ask) 세션이 바뀌면
   * 멈춥니다. 모드가 꺼져 있으므로 읽는 동안 마이크는 열리지 않습니다.
   */
  announce(text: string): boolean {
    if (this.state.enabled) this.setEnabled(false);
    this.endAnnouncement();
    const speaker = this.replySpeaker;
    if (!speaker || !text.trim()) return false;
    const announcement = new AbortController();
    this.announcement = announcement;
    void this.waitForMicrophoneEnd(announcement.signal)
      .then(closed => closed && !announcement.signal.aborted && speaker(text, announcement.signal))
      .catch(() => false)
      .finally(() => { if (this.announcement === announcement) this.announcement = null; });
    return true;
  }

  private endAnnouncement() {
    this.announcement?.abort();
    this.announcement = null;
  }

  /**
   * 서버가 받아 처리 중인 음성 요청을 버리지 않고 끝까지 따라간 뒤 run을 한 번 부릅니다(예: 그 요청 중에 온 주문 확인이 그 요청 뒤의 장바구니로
   * 묻는 질문). 그 요청은 지금처럼 결과를 onResult로 넘기고 안내를 읽으며, run은 그 뒤(안내를 다 읽거나 멈추거나 읽지 못한 뒤)에 부릅니다.
   * 처리 중인 요청이 없으면 바로 부릅니다. 그 요청이 버려졌거나(모드 끄기·세션 변경·다른 질문), 그동안 말로 주문이 꺼졌거나, 결과가 손님에게
   * 물었거나(확인·추가 질문: 그 대답을 먼저 받음), 세션이 끝났으면 부르지 않습니다. 실패로 끝났으면(서버 실패 결과, 서버가 받지 않은 요청,
   * 그 요청이 없다는 답) 실패 안내를 지금처럼 남기고 다시 듣지 않도록 부르지 않습니다. 서버가 그 요청이 끝났다고 답하지 않는 동안에는 부르지
   * 않고 기다립니다(follow). 돌려준 함수를 부르면 기다림을 거둡니다.
   */
  afterRequest(run: () => void): () => void {
    const request = this.processing;
    if (!request) { run(); return () => {}; }
    const sessionId = this.context.sessionId;
    let cancelled = false;
    const stop = this.subscribe(() => {
      if (this.processing === request || this.state.phase === 'processing' || this.state.phase === 'speaking') return;
      stop();
      // 끝을 알리는 set은 onResult보다 먼저 오므로, 결과를 넘긴 뒤(지금 이어지는 처리가 끝난 뒤)에 부릅니다.
      queueMicrotask(() => {
        const asked = this.state.lastResult !== null && ASKS_USER.has(this.state.lastResult.status);
        // 서버 실패 결과(failed)도 요청 실패와 같이 error를 request_failed로 남깁니다(process).
        const failed = this.state.error === 'request_failed';
        if (cancelled || request.signal.aborted || !this.state.enabled || this.sessionExpired || asked || failed
          || this.context.sessionId !== sessionId) return;
        run();
      });
    });
    return () => { cancelled = true; stop(); };
  }

  /** 모드가 켜져 있고 쉬는 중일 때 한 문장을 듣습니다(예: 부르는 쪽의 마이크 버튼). */
  listen(): boolean {
    if (this.state.phase === 'idle') this.resetAutoRelisten();
    return this.open(this.awaitingAnswer);
  }

  private resetAutoRelisten() {
    this.autoRelistenCount = 0;
    this.lastAutoRelistenQuestion = null;
  }

  private canAutoRelisten(question: string | null): boolean {
    return this.state.enabled && (this.awaitingAnswer || this.continueAfterResult) && !this.replyBlocked
      && this.autoRelistenCount < MAX_AUTO_RELISTENS
      && (question === null || question !== this.lastAutoRelistenQuestion || this.continueAfterResult);
  }

  private autoRelisten(question: string | null): boolean {
    // 질문의 대답은 짧은 말도 받고(answering), 주문이 진행된 뒤 이어 말하는 차례는 보통처럼 거릅니다.
    if (!this.canAutoRelisten(question) || this.state.phase !== 'idle' || !this.open(this.awaitingAnswer)) return false;
    this.autoRelistenCount++;
    this.lastAutoRelistenQuestion = question;
    return true;
  }

  /** 안내만 중단합니다. 제안을 수락하지 않으며 다음 듣기는 사용자가 시작합니다. */
  stopReply() {
    this.reply?.abort();
    this.reply = null;
    if (this.state.phase === 'speaking') this.set({ phase: 'idle', replyAudioError: false });
    if (!this.capture && !this.processing) this.armIdle();
  }

  /** 모달 밖 안내를 조작할 수 없는 동안 읽기와 자동 재청취를 보류합니다. */
  setReplyBlocked(blocked: boolean) {
    this.replyBlocked = blocked;
    if (blocked) this.stopReply();
  }

  /** 마이크를 닫고 마지막 안내만 다시 읽습니다. 끝나도 자동으로 듣지 않습니다. */
  replayReply(): boolean {
    const text = this.state.lastReplyText;
    if (!this.state.enabled || !this.replySpeaker || !text || this.replyBlocked
      || (this.state.phase !== 'idle' && this.state.phase !== 'listening')) return false;
    this.clearIdle();
    this.pendingListen = null;
    const reply = new AbortController();
    this.reply = reply;
    this.set({ phase: 'speaking', partialText: '', replyAudioError: false });
    if (this.capture) {
      this.cancelled.add(this.capture);
      this.capture.abort();
    }
    // 화면이 물은 그 질문을 다시 읽는 것이면, 끝까지 읽었을 때 처음 읽었을 때와 같이 played를 부릅니다. 다른 안내를 다시 읽으면 부르지 않습니다.
    const played = this.askPlayed?.text === text ? this.askPlayed.played : undefined;
    void this.readReply(text, reply, false, false, played);
    return true;
  }

  /** answering: 확인·질문에 대한 대답이라 "네" 같은 짧은 말도 받습니다. */
  private open(answering: boolean): boolean {
    if (!this.state.enabled || !this.recognition) return false;
    if (this.state.phase === 'listening') return true;
    if (this.state.phase !== 'idle') return false;
    if (!this.recognitionOnly && !this.context.sessionId.trim()) { this.set({ error: 'no_session' }); return false; }
    if (this.sessionExpired) { this.set({ error: 'session_expired' }); return false; }
    if (this.capture) { this.pendingListen = answering; return true; }
    const live = () => this.capture === capture && !this.cancelled.has(capture);
    const capture = createSpeechCapture(this.recognition, {
      onPartial: text => { if (live()) this.set({ partialText: text }); },
      onFinal: result => { if (live()) this.accept(result, answering); },
      onError: code => { if (live()) this.set({ error: code }); },
      onEnd: reason => {
        if (this.capture !== capture) return;
        this.capture = null;
        this.set({ microphoneActive: false, ...(this.state.phase === 'listening' ? { phase: 'idle', partialText: '' } : {}) });
        const pending = this.pendingListen;
        this.pendingListen = null;
        if (pending !== null) { this.open(pending); return; }
        if (reason === 'silence' && !this.cancelled.has(capture)) {
          this.silentEnds += 1;
          if (this.autoOffSilences > 0 && this.silentEnds >= this.autoOffSilences) { this.turnOffUnused('silence'); return; }
        }
        if (!this.processing && !this.reply) this.armIdle();
      },
    }, { silenceMs: this.silenceMs });
    this.clearIdle();
    this.capture = capture;
    this.set({ phase: 'listening', microphoneActive: true, partialText: '', error: null, failureReplyText: null, replyAudioError: false });
    capture.start();
    return true;
  }

  /** 쓰지 않는 음성 모드를 끕니다. 손님이 끈 것과 같이 정리하고 이유만 남깁니다. */
  private turnOffUnused(reason: VoiceAutoOffReason) {
    this.halt();
    this.awaitingAnswer = false;
    this.continueAfterResult = false;
    this.silentEnds = 0;
    this.set({ enabled: false, lastTranscript: '', lastResult: null, failureReplyText: null, lastReplyText: null, error: null, autoOff: reason, replyAudioError: false });
  }

  /** 마이크도 처리도 없이 쉬는 동안만 시간을 잽니다. 듣기를 시작하면 다시 잽니다. */
  private armIdle() {
    this.clearIdle();
    if (this.autoOffMs <= 0 || !this.state.enabled || this.reply) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.state.enabled && this.state.phase === 'idle' && !this.capture && !this.processing && !this.reply) this.turnOffUnused('idle');
    }, this.autoOffMs);
  }

  private clearIdle() {
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  dispose() {
    this.setEnabled(false);
    this.endAnnouncement();
    this.clearIdle();
    this.listeners.clear();
  }

  private halt(keepProcessing = false) {
    this.clearIdle();
    this.pendingListen = null;
    this.pendingAnswer = null;
    this.resetAutoRelisten();
    if (!keepProcessing) {
      this.processing?.abort();
      this.processing = null;
      if (this.state.settling) this.set({ settling: false });
    }
    this.reply?.abort();
    this.reply = null;
    if (this.state.phase !== 'idle' || this.state.partialText) this.set({ phase: 'idle', partialText: '' });
    if (this.capture) {
      this.cancelled.add(this.capture);
      this.capture.abort();
    }
  }

  /** 짧거나 신뢰도가 아주 낮은 인식은 주변 소리로 보고 보내지 않습니다. 대답을 기다릴 때는 한 글자도 받습니다. */
  private looksLikeNoise(result: SpeechResult, answering: boolean): boolean {
    const confidence = result.alternatives[0]?.confidence ?? null;
    const minLength = answering ? 1 : 2;
    return result.text.replace(/\s/g, '').length < minLength || (confidence !== null && confidence < this.minConfidence);
  }

  private accept(result: SpeechResult, answering: boolean) {
    if (this.recognitionOnly) {
      this.silentEnds = 0;
      // 인식 테스트에서는 짧은 말·낮은 신뢰도도 그대로 확인합니다. onend까지 마이크 종료를 기다립니다.
      this.set({ partialText: '', lastTranscript: result.text, lastResult: null, error: null });
      return;
    }
    if (this.looksLikeNoise(result, answering)) return;
    this.silentEnds = 0;
    // 화면이 소리로 물은 질문의 첫 대답: 부르는 쪽이 받지 않겠다고 하면(예: 아니요) 서버에 보내지 않습니다.
    const answer = this.pendingAnswer;
    this.pendingAnswer = null;
    if (answer && !answer(result.text)) return;
    // 부르는 쪽이 화면에서 처리한 말(예: 주문 확인)도 서버에 보내지 않습니다.
    const local = this.beforeSubmit(result.text);
    // 'listen': 화면이 처리했고 손님이 이어서 말할 차례입니다(예: 주문 확인에서 메뉴로 돌아감). 이 마이크가 실제로 닫힌 뒤 다시 듣습니다
    // (다음 인식을 기다리는 길과 같음: onEnd의 pendingListen).
    if (local === 'listen') { if (this.capture) this.pendingListen = false; return; }
    if (!local) return;
    const controller = new AbortController();
    this.processing = controller;
    this.set({ phase: 'processing', partialText: result.text, lastTranscript: result.text, failureReplyText: null });
    const { sessionId, screenId } = this.context;
    void this.process(sessionId, { text: result.text, alternatives: result.alternatives, screen_id: screenId }, controller.signal)
      .finally(() => { if (!this.processing && !this.capture) this.armIdle(); });
  }

  private async process(sessionId: string, body: Parameters<VoiceApi['submit']>[1], signal: AbortSignal) {
    let outcome: VoiceRequestStatus | 'request_failed' | 'session_expired';
    try {
      outcome = await this.follow(sessionId, body, this.createKey(), signal);
    } catch {
      // follow는 요청을 버렸을 때만 던지고(signal이 끊김: 아래에서 그대로 끝남), 키를 만들지 못했으면 보낸 요청이 없습니다.
      outcome = 'request_failed';
    }
    if (signal.aborted || this.processing?.signal !== signal) return;
    this.processing = null;
    if (this.state.settling) {
      // 모드를 끈 뒤 결과를 기다린 요청: 장바구니 반영 같은 결과만 넘기고 읽거나 다시 듣지 않습니다.
      if (outcome === 'session_expired') this.sessionExpired = true;
      // 결과를 먼저 넘긴 뒤 끝났다고 알립니다(끝을 기다리는 쪽이 그 결과를 본 뒤에 이어 가도록). 결과 없이 끝났으면 그 사실을 같은 때에 알립니다.
      if (typeof outcome !== 'string') this.onResult(outcome);
      else this.onSettledWithoutResult();
      this.set({ settling: false, phase: 'idle', partialText: '' });
      return;
    }
    if (outcome === 'session_expired') {
      // 끝난 세션의 질문에는 더 대답할 수 없으므로 대기를 풀고, 새 주문은 부르는 쪽이 안내합니다.
      this.awaitingAnswer = false;
      this.continueAfterResult = false;
      this.sessionExpired = true;
      this.set({ phase: 'idle', partialText: '', lastResult: null, lastReplyText: null, error: outcome });
      return;
    }
    if (typeof outcome === 'string') {
      this.set({ phase: 'idle', partialText: '', error: outcome });
      return;
    }
    if (outcome.status === 'ignored') {
      // 주변 대화는 이전 질문과 대답 대기를 덮어쓰지 않습니다. 재청취는 사용자가 시작합니다.
      this.set({ phase: 'idle', partialText: '', lastTranscript: '', lastResult: this.awaitingAnswer ? this.state.lastResult : null, error: null });
      this.onResult(outcome);
      return;
    }
    if (outcome.status === 'failed') {
      // 서버도 실패한 발화를 대화 맥락에 넣지 않으므로 이전 질문과 대답 대기를 유지합니다.
      const reply = this.prepareReply(outcome.reply_text);
      this.set({ phase: reply ? 'speaking' : 'idle', partialText: '', lastResult: this.awaitingAnswer ? this.state.lastResult : outcome, failureReplyText: outcome.reply_text?.trim() || null, lastReplyText: outcome.reply_text?.trim() || null, error: 'request_failed', replyAudioError: false });
      this.onResult(outcome);
      if (reply) await this.readReply(outcome.reply_text!, reply, false);
      return;
    }
    // 구독자·onResult가 세션을 바꾸거나 모드를 끄면 그 초기화가 남도록, 알리기 전에 대기 상태를 정합니다.
    this.awaitingAnswer = ASKS_USER.has(outcome.status);
    // 주문이 진행된 결과(completed): 서버 안내가 있으면 그것을, 없으면 화면이 그때 보이는 확인 문장(completedReply)을 읽고 다시 듣습니다.
    // 말로만 주문하는 손님이 이어서("주문 확인해 주세요") 말할 수 있게 하려는 것입니다. 손님이 나아간 결과라 자동 재청취 횟수와 같은 문장
    // 막기를 새로 셉니다. 무음·쉼 꺼짐, 창이 열린 동안의 보류, 읽는 동안 듣지 않기는 그대로입니다.
    this.continueAfterResult = outcome.status === 'completed';
    if (this.continueAfterResult) this.resetAutoRelisten();
    const question = outcome.reply_text?.trim() || (this.continueAfterResult ? this.completedReply(outcome)?.trim() || null : null);
    const reply = this.prepareReply(question);
    this.set({ phase: reply ? 'speaking' : 'idle', partialText: '', lastResult: outcome, lastReplyText: question, error: null, replyAudioError: false });
    this.onResult(outcome);
    if (reply) await this.readReply(question!, reply, this.awaitingAnswer || this.continueAfterResult);
    else if (this.context.sessionId === sessionId) this.autoRelisten(question);
  }

  private prepareReply(text: string | null | undefined): AbortController | null {
    if (this.replyBlocked || !this.replySpeaker || !text?.trim()) return null;
    this.clearIdle();
    this.reply = new AbortController();
    return this.reply;
  }

  /**
   * listenUnplayed: 화면이 스스로 물은 질문(ask)입니다. 읽지 못해도(합성 없음, 재생 실패) 마이크가 실제로 닫힌 것을 확인했으면 읽은 뒤와
   * 같은 길로 대답을 듣습니다. 말로 주문은 켜졌는데 마이크가 닫힌 채 남지 않게 하려는 것입니다. 서버 안내는 지금처럼 수동 재청취입니다.
   */
  private async readReply(text: string, reply: AbortController, listenAfter: boolean, listenUnplayed = false, onPlayed?: () => void) {
    const live = () => this.reply === reply && !reply.signal.aborted && this.state.enabled;
    if (!live()) return;
    const question = text.trim() || null;
    let played = false;
    let resume = false;
    try {
      // stop() 뒤에도 실제 onend까지 마이크가 살아 있으므로 재생을 기다립니다.
      const closed = await this.waitForMicrophoneEnd(reply.signal);
      if (closed && live()) {
        try { played = await this.replySpeaker!(text, reply.signal); } catch { played = false; }
        if (played && live()) onPlayed?.();
      }
      if ((played || (closed && listenUnplayed)) && live() && listenAfter && this.canAutoRelisten(question)) {
        // 합성 종료 이벤트 뒤에도 스피커에 남을 수 있는 끝소리가 지나기를 기다립니다.
        await wait(POST_REPLY_MIC_DELAY_MS, reply.signal);
        resume = true;
      }
    } catch { /* 재생 실패 시 화면 표시와 수동 재청취로 계속할 수 있습니다. */ }
    if (!live()) return;
    this.reply = null;
    this.set({ phase: 'idle', replyAudioError: !played });
    const reopened = resume && this.autoRelisten(question);
    if (!reopened && !this.capture && !this.processing) this.armIdle();
  }

  private waitForMicrophoneEnd(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    if (!this.capture) return Promise.resolve(true);
    return new Promise(resolve => {
      const finish = (closed: boolean) => {
        clearTimeout(timer); unsubscribe(); signal.removeEventListener('abort', abort); resolve(closed);
      };
      const abort = () => finish(false);
      const unsubscribe = this.subscribe(() => { if (!this.capture) finish(true); });
      const timer = setTimeout(() => finish(false), 3000);
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  /**
   * 서버가 이 말을 받았는지, 받은 요청이 어떻게 끝났는지를 서버의 답으로 알 때까지 따라갑니다. 시간으로 끝내지 않습니다.
   * 계약(contract/voice.openapi.yaml)이 정한 형식으로 온 끝이라는 답으로만 끝내고(접수 거절은 HTTP 상태 코드와 code, 상태 객체는 필드와
   * 그 형식을 봄), 그 밖의 답으로는 기다림을 이어 갑니다.
   * - 접수 요청에 backend가 계약의 거절로 답하면(isRefused) 받지 않은 것입니다: 끝난 세션의 410은 session_expired, 그 밖의 거절은 request_failed.
   * - 접수 요청의 그 밖의 답은 받았는지 알 수 없으므로, 같은 키로 같은 요청을 다시 보냅니다. 답이 없음(연결 실패, 요청의 시간 제한),
   *   본문과 상관없는 5xx(backend 앞의 프록시가 대신 답한 502·503·504 포함), 계약의 거절이 아닌 4xx(code가 있든 없든: 프록시나
   *   프레임워크의 오류 페이지, 429 등), 접수 응답이 아닌 2xx(acceptedId가 null), 따라가지 않은 3xx가 그렇습니다. 서버는 같은 키의
   *   재시도를 새로 접수하지 않고 처음 접수 결과를 돌려줍니다(contract/voice.openapi.yaml의 Idempotency-Key). 다시 보내는 동안에는
   *   끝나지 않습니다(settling이나 phase processing이 이어짐).
   * - 받은 요청은 상태 조회가 그 요청의 계약 상태 객체로 끝난 상태를 주면(isSettledStatus) 그 결과로, 그 요청이나 세션이 없다고 답하면
   *   (isRequestGone) request_failed로 끝납니다. 처리 중이라는 답, 그 요청의 계약 상태 객체가 아닌 2xx, 410을 포함한 그 밖의 오류 응답,
   *   답이 없는 조회는 끝이 아니라서 같은 간격(pollIntervalMs)으로 다시 묻습니다. session_expired는 접수 요청에서만 읽습니다.
   * 요청을 버리면(signal이 끊김) 던집니다.
   */
  private async follow(sessionId: string, body: Parameters<VoiceApi['submit']>[1], key: string, signal: AbortSignal): Promise<VoiceRequestStatus | 'request_failed' | 'session_expired'> {
    let requestId: string | null = null;
    for (;;) {
      try {
        if (requestId === null) requestId = acceptedId(await this.api.submit(sessionId, body, key, signal));
        if (requestId !== null) {
          const status: unknown = await this.api.get(sessionId, requestId, signal);
          if (isSettledStatus(status, requestId)) return status;
        }
      } catch (error) {
        if (signal.aborted) throw error;
        if (requestId === null && isRefused(error)) return isSessionExpired(error) ? 'session_expired' : 'request_failed';
        if (requestId !== null && isRequestGone(error)) return 'request_failed';
      }
      await wait(this.pollIntervalMs, signal);
    }
  }
}
