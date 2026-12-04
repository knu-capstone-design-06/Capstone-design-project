import assert from 'node:assert/strict';
import test from 'node:test';
import { createServerReplySpeaker } from './serverReplySpeech.ts';

const mp3 = new Blob([new Uint8Array([0x49, 0x44, 0x33])], { type: 'audio/mpeg' });

function fixture({ synthesize, play = 'ended', clock } = {}) {
  const log = [];
  const audios = [];
  const urls = { created: 0, revoked: 0 };
  const fallback = async (text, signal) => { log.push(['browser', text, signal.aborted]); return true; };
  const speaker = createServerReplySpeaker({
    synthesize: synthesize ?? (async text => { log.push(['server', text]); return mp3; }),
    fallback,
    objectUrls: { create: () => { urls.created++; return 'blob:x'; }, revoke: () => { urls.revoked++; } },
    createAudio: () => {
      const audio = { onended: null, onerror: null, paused: false, pause() { this.paused = true; },
        play() {
          if (play === 'reject') return Promise.reject(new Error('NotAllowedError'));
          if (play === 'pending') return new Promise(() => {});
          queueMicrotask(() => { if (play === 'ended') audio.onended?.(); if (play === 'error') audio.onerror?.(); });
          return Promise.resolve();
        } };
      audios.push(audio);
      return audio;
    },
    fetchTimeoutMs: 30, playTimeoutMs: 200, offRetryMs: 1_000, now: clock ?? Date.now,
  });
  return { speaker, log, audios, urls };
}

test('서버 음성을 받아 끝까지 재생하면 브라우저 음성은 쓰지 않습니다', async () => {
  const { speaker, log, urls } = fixture();
  assert.equal(await speaker('  네, 담았어요.  ', new AbortController().signal), true);
  assert.deepEqual(log, [['server', '네, 담았어요.']]);
  assert.deepEqual(urls, { created: 1, revoked: 1 });
});

test('서버 음성 요청이 실패하면 같은 문장을 브라우저 음성으로 읽습니다', async () => {
  const { speaker, log } = fixture({ synthesize: async () => { throw Object.assign(new Error('x'), { status: 500 }); } });
  assert.equal(await speaker('네, 담았어요.', new AbortController().signal), true);
  assert.deepEqual(log, [['browser', '네, 담았어요.', false]]);
});

test('서버 음성이 늦으면 기다리지 않고 브라우저 음성으로 읽습니다', async () => {
  const { speaker, log } = fixture({ synthesize: (_text, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('aborted')));
  }) });
  assert.equal(await speaker('주문하시겠어요?', new AbortController().signal), true);
  assert.deepEqual(log, [['browser', '주문하시겠어요?', false]]);
});

test('재생을 막거나 재생에 실패하면 브라우저 음성으로 읽고 주소를 해제합니다', async () => {
  for (const play of ['reject', 'error']) {
    const { speaker, log, urls } = fixture({ play });
    assert.equal(await speaker('안녕하세요', new AbortController().signal), true, play);
    assert.deepEqual(log, [['server', '안녕하세요'], ['browser', '안녕하세요', false]], play);
    assert.deepEqual(urls, { created: 1, revoked: 1 }, play);
  }
});

test('읽는 중에 취소하면 멈추고 브라우저 음성으로 넘기지 않습니다', async () => {
  const { speaker, log, audios, urls } = fixture({ play: 'never' });
  const control = new AbortController();
  const result = speaker('안녕하세요', control.signal);
  await new Promise(resolve => setTimeout(resolve, 5));
  control.abort();
  assert.equal(await result, false);
  assert.equal(audios[0].paused, true);
  assert.deepEqual(log, [['server', '안녕하세요']]);
  assert.deepEqual(urls, { created: 1, revoked: 1 });
});

test('서버 음성 재생이 시작된 뒤 상한에 닿으면 같은 문장을 브라우저 음성으로 다시 읽지 않습니다', async () => {
  const { speaker, log, audios, urls } = fixture({ play: 'never' });
  assert.equal(await speaker('안녕하세요', new AbortController().signal), false);
  assert.equal(audios[0].paused, true);
  assert.deepEqual(log, [['server', '안녕하세요']]);
  assert.deepEqual(urls, { created: 1, revoked: 1 });
});

test('서버 음성 재생이 시작되기 전에 상한에 닿으면 같은 문장을 브라우저 음성으로 읽습니다', async () => {
  const { speaker, log, audios, urls } = fixture({ play: 'pending' });
  assert.equal(await speaker('안녕하세요', new AbortController().signal), true);
  assert.equal(audios[0].paused, true);
  assert.deepEqual(log, [['server', '안녕하세요'], ['browser', '안녕하세요', false]]);
  assert.deepEqual(urls, { created: 1, revoked: 1 });
});

test('서버가 음성을 끄고 있으면(speech_disabled) 한동안 바로 브라우저 음성을 씁니다', async () => {
  let now = 0;
  let calls = 0;
  const { speaker, log } = fixture({ clock: () => now,
    synthesize: async () => { calls++; throw Object.assign(new Error('off'), { status: 503, body: { code: 'speech_disabled' } }); } });
  await speaker('하나', new AbortController().signal);
  await speaker('둘', new AbortController().signal);
  assert.equal(calls, 1);
  now = 1_000;
  await speaker('셋', new AbortController().signal);
  assert.equal(calls, 2);
  assert.deepEqual(log.map(entry => entry[1]), ['하나', '둘', '셋']);
});

test('빈 문장이나 이미 취소된 요청은 읽지 않습니다', async () => {
  const { speaker, log } = fixture();
  assert.equal(await speaker('   ', new AbortController().signal), false);
  const control = new AbortController(); control.abort();
  assert.equal(await speaker('안녕하세요', control.signal), false);
  assert.deepEqual(log, []);
});

test('일시 실패(speech_unavailable)는 끄지 않고 다음 문장에서 서버에 다시 묻습니다', async () => {
  let calls = 0;
  const { speaker } = fixture({ synthesize: async () => {
    calls++;
    if (calls === 1) throw Object.assign(new Error('x'), { status: 503, body: { code: 'speech_unavailable' } });
    return mp3;
  } });
  await speaker('하나', new AbortController().signal);
  await speaker('둘', new AbortController().signal);
  assert.equal(calls, 2);
});

test('오디오를 만들지 못하면 주소를 해제하고 브라우저 음성으로 읽습니다', async () => {
  const log = [];
  const urls = { created: 0, revoked: 0 };
  const speaker = createServerReplySpeaker({
    synthesize: async () => mp3,
    fallback: async text => { log.push(text); return true; },
    objectUrls: { create: () => { urls.created++; return 'blob:x'; }, revoke: () => { urls.revoked++; } },
    createAudio: () => { throw new Error('no Audio'); },
  });
  assert.equal(await speaker('안녕하세요', new AbortController().signal), true);
  assert.deepEqual(log, ['안녕하세요']);
  assert.deepEqual(urls, { created: 1, revoked: 1 });
});
