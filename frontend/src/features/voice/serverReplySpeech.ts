import type { ReplySpeaker } from './replySpeech.ts';

type PlayableAudio = {
  play(): Promise<void>;
  pause(): void;
  onended: (() => void) | null;
  onerror: (() => void) | null;
};

export type ServerReplySpeakerOptions = {
  /** backend의 음성 합성(POST .../voice/speech). 실패하면 throw합니다. */
  synthesize: (text: string, signal: AbortSignal) => Promise<Blob>;
  /** 서버 음성을 쓸 수 없을 때 읽는 브라우저 음성입니다. */
  fallback: ReplySpeaker;
  createAudio?: (url: string) => PlayableAudio;
  objectUrls?: { create(blob: Blob): string; revoke(url: string): void };
  /** 서버 음성을 기다리는 최대 시간입니다. 넘으면 브라우저 음성으로 읽습니다. */
  fetchTimeoutMs?: number;
  /** 서버 음성 재생 전체의 상한입니다. 재생을 시작하기 전에 닿으면 브라우저 음성으로 읽고, 시작한 뒤에 닿으면 다시 읽지 않고 끝냅니다. */
  playTimeoutMs?: number;
  /** 서버 음성이 꺼져 있다고(503 speech_disabled) 답하면 이 시간 동안 바로 브라우저 음성을 씁니다. 일시 실패(speech_unavailable)는 다음 문장에서 다시 묻습니다. */
  offRetryMs?: number;
  now?: () => number;
};

/**
 * 서버 음성(OpenAI 음성 합성)으로 읽고, 받지 못하거나 늦거나 재생하지 못하면 같은 문장을 브라우저 음성으로 읽습니다.
 * 부르는 쪽이 취소하면(signal) 브라우저 음성으로 넘기지 않고 멈춥니다.
 */
export function createServerReplySpeaker(options: ServerReplySpeakerOptions): ReplySpeaker {
  const {
    synthesize, fallback,
    createAudio = url => new Audio(url),
    objectUrls = { create: blob => URL.createObjectURL(blob), revoke: url => URL.revokeObjectURL(url) },
    fetchTimeoutMs = 5_000, playTimeoutMs = 30_000, offRetryMs = 60_000, now = Date.now,
  } = options;
  let offUntil = 0;

  async function fetchAudio(text: string, signal: AbortSignal): Promise<Blob | null> {
    if (now() < offUntil) return null;
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), fetchTimeoutMs);
    try {
      const blob = await synthesize(text, AbortSignal.any([signal, timeout.signal]));
      return blob.size > 0 ? blob : null;
    } catch (error) {
      const code = ((error as { body?: unknown } | null)?.body as { code?: unknown } | null)?.code;
      if (code === 'speech_disabled') offUntil = now() + offRetryMs;
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  function play(blob: Blob, signal: AbortSignal): Promise<boolean | null> {
    return new Promise(resolve => {
      let url: string;
      let audio: ReturnType<typeof createAudio>;
      try {
        url = objectUrls.create(blob);
      } catch { resolve(null); return; }
      try {
        audio = createAudio(url);
      } catch { objectUrls.revoke(url); resolve(null); return; }
      let done = false;
      const finish = (result: boolean | null) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        audio.onended = null; audio.onerror = null;
        try { audio.pause(); } catch { /* 이미 끝난 재생 */ }
        objectUrls.revoke(url);
        resolve(result);
      };
      const abort = () => finish(false);
      // null: 서버 음성을 재생하지 못함 → 브라우저 음성으로 읽음
      // false: 재생이 시작된 뒤 상한에 닿으면 손님이 듣던 문장을 브라우저 음성으로 다시 읽지 않고 끝냄
      let started = false;
      const timer = setTimeout(() => finish(started ? false : null), playTimeoutMs);
      signal.addEventListener('abort', abort, { once: true });
      audio.onended = () => finish(true);
      audio.onerror = () => finish(null);
      audio.play().then(() => { started = true; }, () => finish(null));
    });
  }

  return async (text, signal) => {
    if (signal.aborted || !text.trim()) return false;
    const blob = await fetchAudio(text.trim(), signal);
    if (signal.aborted) return false;
    if (blob) {
      const played = await play(blob, signal);
      if (played !== null) return played;
      if (signal.aborted) return false;
    }
    return fallback(text, signal);
  };
}
