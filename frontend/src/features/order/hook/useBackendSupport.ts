import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { askMemory, askSettings, askSettled, cardAfterAnswer, isEnlargeAsk, offeredCard, otherModeOn, readSupportDecision } from '../backendSupport.ts';
import type { HeldAsk } from '../backendSupport.ts';
import type { Settings } from '../model.ts';
import { FEATURE_TICK_MS } from '../touchFeatureTransport.ts';
import type { createTouchFeatureTransport, TransmissionState } from '../touchFeatureTransport.ts';

export function useBackendSupport({ sessionId, contextKey, canSend, canOffer, enlargeOnly = false, startSequence = false, voiceAskKept = false, settings, voiceOrder = false, voiceOn = false, voiceCommandIds = [], transport, includeInteraction, onApply, onVoiceAsk, onVoiceOrder, onReaction, onDecision, onTransportState }: {
  sessionId: string | null; contextKey: string; canSend: boolean; canOffer: boolean; settings: Settings;
  /**
   * 크게 보기 묻기만 띄울 수 있는지입니다(옵션 창이 열려 있어 그 창 안에 띄울 때, backendSupport.ts의 isEnlargeAsk). 서버에 보내는
   * 묻기 조건(askGate, touch.scene_signals.can_offer)은 canOffer 그대로입니다.
   */
  enlargeOnly?: boolean;
  /**
   * 첫 화면의 1-1 차례인지입니다(OrderPage: 첫 화면이나 그 차례의 "보조기구 인식됨" 알림이 떠 있는 동안). 그동안은 새 카드로 1-1 말로
   * 주문 묻기만 받고, 받은 카드는 두되 띄우지도 소리로 묻지도 않습니다(startHeld). 차례가 끝나면 그 카드를 띄우고 지금처럼 소리로 묻습니다.
   */
  startSequence?: boolean;
  /**
   * 말로 주문 말고는 화면이 묻기를 띄울 수 있는지입니다. 소리로 물은 1-1 말로 주문 카드를 그 질문이 켠 말로 주문 때문에 닫지 않고
   * 남기는 데만 씁니다(새 카드는 canOffer대로).
   */
  voiceAskKept?: boolean;
  /** 1-1 말로 주문 질문이 뜰 때 한 번(세션마다) 부릅니다: 질문을 소리로 읽고 말로 주문을 켭니다. */
  onVoiceAsk?: () => void;
  /** 1-1 말로 주문을 지금 물을 수 있는지(backendSupport.ts의 voiceOrderAskable)입니다. */
  voiceOrder?: boolean;
  /** 말로 주문이 지금 켜져 있는지입니다. 다른 화면 모드가 켜져 있으면 모드 묻기를 띄우지도 받아들이지도 않는 데 씁니다(otherModeOn). */
  voiceOn?: boolean;
  /** 이 세션에서 화면이 스스로 처리한 말의 ID입니다. 전송기가 touch.interaction.voice_command_ids로 보냅니다. */
  voiceCommandIds?: readonly string[];
  transport: ReturnType<typeof createTouchFeatureTransport>; includeInteraction: boolean;
  onApply: (key: keyof Settings) => void;
  /** 1-1 말로 주문 질문의 대답: 예(on true)는 마이크 버튼과 같이 말로 주문을 켜고, 아니요(false)는 끕니다. */
  onVoiceOrder?: (on: boolean) => void;
  /** 카드에 한 대답(예 accept true, 아니요 false)입니다. 대답 없이 닫은 카드(dismiss)는 부르지 않습니다. */
  onReaction?: (card: HeldAsk, accept: boolean) => void;
  /** 묻지 않고 실행하는 결정(강조·안내)을 읽는 곳입니다. 제안을 띄울 수 없는 동안(옵션 창 등)에도 현재 화면의 응답마다 부릅니다. */
  onDecision?: (response: unknown) => void;
  /** 전송기의 상태(TransmissionState.state)를 확인 주기마다 받습니다. 응답이 끊기면 남아 있는 안내를 끝내는 데 씁니다. */
  onTransportState?: (state: TransmissionState['state']) => void;
}) {
  const [offer, setOffer] = useState<HeldAsk | null>(null);
  // 대답·닫음의 기억은 askMemory의 이름으로 남깁니다(크게 보기는 large_text·large_button 둘 다).
  const answered = useRef(new Set<string>());
  const dismissed = useRef({ context: contextKey, asks: new Set<string>() });
  const lastSession = useRef(sessionId);
  const suspended = useRef(false);
  // canOffer: 새 카드를 띄울 수 있음(카드가 없을 때만). askGate: 화면 자신의 묻기 조건 그대로(touch.scene_signals.can_offer로 보냄).
  // enlarge: 크게 보기 카드만 새로 띄울 수 있음(카드가 없을 때만), enlargeGate: 그 조건 그대로(내린 카드의 자리에 띄울 때).
  const latest = useRef({ settings, voiceOrder, voiceOn, sessionId, contextKey, canSend, canOffer, askGate: canOffer, enlarge: enlargeOnly, enlargeGate: enlargeOnly, startSequence });
  const decision = useRef({ onDecision, onTransportState });
  const commandIds = useRef(voiceCommandIds);
  // 소리로 물은 1-1 말로 주문 카드와 그 세션(세션마다 한 번만 소리로 묻습니다).
  const spoken = useRef<{ card: HeldAsk | null; session: string | null }>({ card: null, session: null });
  // 응답 하나가 띄울 새 카드: 화면의 조건(gate)과 페이지가 보이는지, 대답·닫음의 기억, 묻는 지원의 확인(offeredCard)을 거칩니다.
  // 묻지 않고 실행하는 결정(강조·남은 단계 안내·기다림)은 onDecision 쪽이 맡아 여기서 다시 묻지 않습니다.
  // enlarge: 화면의 조건(gate)이 닫혀 있어도 크게 보기 묻기는 띄울 수 있음(옵션 창 안).
  const offerable = useCallback((response: unknown, gate: boolean, enlarge: boolean) => {
    const current = latest.current;
    if (!current.sessionId || suspended.current || document.visibilityState !== 'visible') return null;
    const card = offeredCard(response, { sessionId: current.sessionId, settings: current.settings, voiceOrder: current.voiceOrder,
      context: current.contextKey, gate: gate || enlarge }, name => answered.current.has(name) || dismissed.current.asks.has(name));
    // 결정 이름은 손님의 대답을 backend에 알릴 때 씁니다(onReaction, backendSupport.ts의 askReaction).
    // 다른 화면 모드가 켜져 있으면 모드 묻기를 띄우지 않습니다(otherModeOn). 첫 화면의 1-1 차례에는 1-1 말로 주문 묻기만 받습니다.
    return card && (!current.startSequence || card.ask === 'voice_order') && (gate || isEnlargeAsk(card.ask)) && !otherModeOn(card.ask, current.settings, current.voiceOn)
      ? { ...card, name: readSupportDecision(response, current.sessionId)?.name ?? null } : null;
  }, []);
  const act = useCallback((response: unknown) => {
    // 결정 ID로 연 카드는 backend가 그 묻기를 거두거나 다른 결정으로 바꾸면 내리고(keepAsk), 같은 응답이 실은 묻기를 그 자리에 바로
    // 띄웁니다(cardAfterAnswer). 그때 화면의 조건은 내린 카드를 뺀 것(askGate)입니다.
    const session = latest.current.sessionId;
    if (session) {
      const next = offerable(response, latest.current.askGate, latest.current.enlargeGate);   // 지금 확인하고, 카드가 내려갈 때만 씀
      setOffer(previous => cardAfterAnswer(previous, response, session, () => next));
    }
    decision.current.onDecision?.(response);
  }, [offerable]);
  const onState = useCallback((state: TransmissionState['state']) => decision.current.onTransportState?.(state), []);
  // 개발용 고정 응답과 HTTP 응답 모두 같은 확인과 적용을 거칩니다.
  const receive = useCallback((response: unknown) => {
    const next = offerable(response, latest.current.canOffer, latest.current.enlarge);
    if (!next) return false;
    setOffer(previous => previous ?? next);
    return true;
  }, [offerable]);
  // 소리로 물은 1-1 카드는 그 질문이 켠 말로 주문 때문에 닫지 않습니다(말로 주문 말고 다른 조건이 그대로인 동안).
  // 띄운 뒤에 다른 화면 모드가 켜지면 그 모드 묻기는 내립니다(otherModeOn).
  const modeBlocked = offer !== null && otherModeOn(offer.ask, settings, voiceOn);
  const spokenKept = offer !== null && offer === spoken.current.card && voiceAskKept && offer.context === contextKey;
  const current = modeBlocked ? null : spokenKept || (offer !== null && (canOffer || (enlargeOnly && isEnlargeAsk(offer.ask))) && offer.context === contextKey
    && !askSettled(offer.ask, settings, voiceOrder)) ? offer : null;
  // 첫 화면의 1-1 차례에 받은 카드는 두기만 합니다(띄우지 않고 소리로 묻지 않음).
  const shown = startSequence ? null : current;
  const syncContext = useCallback(() => {
    const { sessionId, contextKey, canSend, canOffer, askGate, enlarge, enlargeGate } = latest.current;
    const visible = !suspended.current && document.visibilityState === 'visible';
    // 옵션 창이 열리거나 닫히면 구간의 맥락이 바뀐 것으로 봐서, 그 전에 만든 구간의 늦은 응답은 카드를 띄우지 않습니다(전송기의 offerRevision).
    transport.setContext(sessionId, visible && canSend, { key: enlargeGate ? `${contextKey}|enlarge-only` : contextKey,
      canOffer: canOffer || enlarge, includeInteraction, receive, act, onState, askGate, voiceCommandIds: commandIds.current });
    if (!visible) setOffer(null);
  }, [transport, includeInteraction, receive, act, onState]);

  useLayoutEffect(() => {
    if (lastSession.current !== sessionId) { answered.current.clear(); lastSession.current = sessionId; }
    if (dismissed.current.context !== contextKey) {
      dismissed.current = { context: contextKey, asks: new Set() };
    }
    latest.current = { settings, voiceOrder, voiceOn, sessionId, contextKey, canSend, canOffer: canOffer && current === null, askGate: canOffer,
      enlarge: enlargeOnly && current === null, enlargeGate: enlargeOnly, startSequence };
    decision.current = { onDecision, onTransportState };
    commandIds.current = voiceCommandIds;
    syncContext();
    if (offer && !current) setOffer(null);
    // 첫 화면이 떠 있고 받아 둔 카드가 없으면 아직 아무에게도 묻지 않은 것입니다. 대답이 없어 첫 화면이 다시 올라온 세션에서 다음 사람에게
    // 온 1-1도 소리로 묻게 합니다.
    if (startSequence && !current) spoken.current = { card: null, session: null };
  });

  // 입력 구간의 주기는 화면·분류·장바구니 변경과 별개로 유지합니다.
  useLayoutEffect(() => {
    const suspend = () => { suspended.current = true; syncContext(); };
    const resume = () => { suspended.current = false; syncContext(); };
    syncContext();
    // 전송기는 구간(FEATURE_WINDOW_MS, 1초)이 지난 때만 집계합니다. 아직 종료되지 않은 누름은 다음 확인 때 다시 봅니다.
    const timer = setInterval(() => { void transport.tick(); }, FEATURE_TICK_MS);
    document.addEventListener('visibilitychange', syncContext);
    window.addEventListener('pagehide', suspend);
    window.addEventListener('pageshow', resume);
    return () => {
      clearInterval(timer); transport.dispose();
      document.removeEventListener('visibilitychange', syncContext);
      window.removeEventListener('pagehide', suspend); window.removeEventListener('pageshow', resume);
    };
  }, [syncContext, transport]);

  // 1-1 말로 주문 질문이 처음 뜨면(세션마다 한 번) 소리로 묻고 말로 주문을 켭니다. 화면을 누르기 어려울 수 있는 손님이라서입니다.
  useEffect(() => {
    if (shown?.ask !== 'voice_order' || spoken.current.card === shown || spoken.current.session === sessionId) return;
    spoken.current = { card: shown, session: sessionId };
    onVoiceAsk?.();
  });

  // 같은 카드에는 한 번만 대답합니다(카드 밖 누름과 그 누름이 연 옵션 창이 함께 1-1 카드를 [아니요]로 닫을 때).
  const answeredCard = useRef<HeldAsk | null>(null);
  function answer(accept: boolean) {
    if (!current || answeredCard.current === current) return;
    answeredCard.current = current;
    // 예를 받는 그때 다른 화면 모드가 켜져 있으면 켜지 않고 카드만 닫습니다(대답으로 기억하거나 알리지 않음, otherModeOn).
    if (accept && otherModeOn(current.ask, latest.current.settings, latest.current.voiceOn)) { setOffer(null); return; }
    for (const name of askMemory(current.ask)) answered.current.add(name);
    // 크게 보기는 두 설정을 함께 켭니다. 말로 주문은 켜는 화면 설정 없이 예면 말로 주문을 켜 두고, 아니요면 끕니다.
    if (current.ask === 'voice_order') onVoiceOrder?.(accept);
    else if (accept) for (const key of askSettings(current.ask)) onApply(key);
    onReaction?.(current, accept);
    setOffer(null);
  }
  function dismiss() {
    if (!current) return;
    // 같은 화면 상태에서 반복해서 뜨는 것만 막습니다. 세션 전체의 거절로 남기지 않습니다.
    for (const name of askMemory(current.ask)) dismissed.current.asks.add(name);
    setOffer(null);
  }
  // card: 떠 있는 카드와 그 결정 ID(2-2 창을 기다리게 하는지 보는 데 씀: backendSupport.ts의 cardHoldsRestart)
  // startHeld: 첫 화면의 1-1 차례에 받아 두고 아직 띄우지 않은 1-1 카드가 있는지(OrderPage가 알림을 띄우는 데 씀)
  return { ask: shown?.ask ?? null, card: shown, startHeld: startSequence && current !== null,
    accept: () => answer(true), decline: () => answer(false), dismiss, receive };
}
