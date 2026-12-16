import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { backendApi } from '../../shared/api/index.ts';
import type { CartItem, Product, SupportReactionRequest, Temperature } from '../../shared/api/index.ts';
import { categoryLabels, currentSettings, initialSettings, kioskTurnedOn, MAX_QUANTITY, readSettings, settingsStorageKey, temperatureLabel, withAutomatic, withoutAutomatic } from './model.ts';
import type { AutomaticSettings, Settings } from './model.ts';
import { OrderController } from './orderController.ts';
import { hintCopy, orderCopy, restartCopy, restartWords, startCopy, supportCopy, voiceOrderCopy } from './copy.ts';
import type { HintKind } from './copy.ts';
import { createSampleOrderApi } from './sampleOrderApi.ts';
import { useTouchLog } from './useTouchLog.ts';
import { captureTouchLogObservation } from './touchLogObservation.ts';
import { VoiceButton, VoicePanel, voiceAutoOffNotice, voiceCheckedCopy } from './VoiceModeToggle.tsx';
import { ReadAloudControls } from './ReadAloudControls.tsx';
import { createReplySpeaker, createServerReplySpeaker, createVoiceApi, VoiceController } from '../voice/index.ts';
import './components/tokens.css';
import './order.css';
import './orderAccessibility.css';
import { StepsBar } from './components/StepsBar.tsx';
import { Icon } from './components/icons.tsx';
import { StoreRow } from './components/StoreRow.tsx';
import { ActionBar } from './components/ActionBar.tsx';
import { EntryRow } from './components/EntryRow.tsx';
import { CategoryTabs } from './components/CategoryTabs.tsx';
import type { CategoryFilter } from './components/CategoryTabs.tsx';
import { ProductGrid } from './components/ProductGrid.tsx';
import { MessagePlace } from './components/MessagePlace.tsx';
import { OptionSheet } from './components/OptionSheet.tsx';
import { CartPanel } from './components/CartPanel.tsx';
import { CartSheet } from './components/CartSheet.tsx';
import { ReviewBlock } from './components/ReviewBlock.tsx';
import { DoneBlock } from './components/DoneBlock.tsx';
import { HelpSheet } from './components/HelpSheet.tsx';
import type { CartDisplayLine, CartLineActions } from './components/CartLine.tsx';
import { useNextTouch } from './hook/useNextTouch.ts';
import { useArmedAfter } from './hook/useArmedAfter.ts';
import { aidNoticeFadeMs, aidNoticeLiftMs, aidNoticeStayMs, briefNoticeMs } from './utils/timing.ts';
import { useEnlargementPreview, useSupportDraft } from './hook/useSupportOffer.ts';
import { OfferCard } from './components/OfferCard.tsx';
import { SupportConfirmSheet } from './components/SupportConfirmSheet.tsx';
import { useBackendSupport } from './hook/useBackendSupport.ts';
import { askAppliedNotice, askDismissalDeclines, askedSupports, askReaction, askSettings, cardHoldsRestart, declinesVoiceOrder, otherModeOn, restartForDecision, revertsFor, supportDecisionNames, voiceOrderAskable, voiceOrderCommand, withAccepted } from './backendSupport.ts';
import type { AcceptedSupports } from './backendSupport.ts';
import { useSupportDecision } from './hook/useSupportDecision.ts';
import { SupportStatusLine } from './components/SupportStatusLine.tsx';
import { StartScreen } from './components/StartScreen.tsx';
import { useVoiceSettings } from './hook/useVoiceSettings.ts';
import { clampPage, menuColumns, menuPageSize, pageCount, pageItems, reviewPageSize } from './utils/paging.ts';

const sampleMode = import.meta.env.DEV && import.meta.env.VITE_ORDER_SAMPLE === 'true';
// 단계별 안내: 안내 영역에 늘 서 있는 줄입니다. 다른 안내가 나오면 비켜 줍니다.
const guideLines: Record<'menu' | 'review' | 'complete', string[]> = {
  menu: ['① 메뉴를 골라 옵션과 수량을 정해 주세요.', '② 담은 뒤 화면 아래에서 주문을 확인해 주세요.'],
  review: ['① 담은 메뉴와 수량을 확인해 주세요.', '② 화면 아래에서 주문을 완료해 주세요.'],
  complete: ['주문번호를 확인한 뒤 새 주문을 시작해 주세요.'],
};

// 큰 글씨와 낮은 화면의 메뉴에서는 장바구니가 [담은 메뉴 보기] 뒤에 있습니다.
const cartInBarFor = (screen: string, settings: Settings) => screen === 'menu' && (settings.largeText || settings.lowScreen);

// Team contract and backend support are pending; opt in only for a coordinated pilot.
const touchPilotEnabled = import.meta.env.VITE_TOUCH_INTERACTION_DRAFT === 'true';
// 첫 화면: 페이지를 열 때와 [처음으로]·[새 주문 시작]으로 새 이용을 시작할 때 주문 화면을 덮습니다. 녹화를 카메라로 틀고 정해진 때에
// 누르는 실행 도구는 VITE_START_SCREEN=false로 끄고 지금처럼 메뉴 선택에서 시작합니다(첫 화면이 첫 누름을 먹거나 앞당기지 않게).
const startScreenEnabled = import.meta.env.VITE_START_SCREEN !== 'false';

export function OrderPage() {
  const [controller] = useState(() => new OrderController(sampleMode ? createSampleOrderApi() : backendApi, fields => {
    if (import.meta.env.DEV) console.warn('주문 응답 검증 실패 필드:', fields);
  }));
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  // 말로 주문이 켜진 화면에서 서버에 보내기 전에 들은 말을 읽는 곳입니다(아래 voiceCommand가 화면마다 채움). false면 보내지 않습니다.
  const voiceCommand = useRef<(text: string) => boolean | 'listen'>(() => true);
  // 키오스크가 주문 확인에서 마지막으로 물은 "이대로 주문할까요?"와 그때의 장바구니 버전입니다. 대답 하나("네")는 이 질문에 바로 한 대답이고
  // 장바구니가 그대로일 때만 주문입니다(voiceOrderCommand의 yesConfirms). backend가 질문하면(담을지 묻기 등) 지웁니다.
  const reviewAsked = useRef<{ version: number | undefined } | null>(null);
  // 처음으로 창이 열린 동안 결과를 기다린 음성 요청이 결과를 냈는지, 또는 결과 없이 끝나 장바구니를 이미 다시 읽었는지입니다(그렇다면
  // closeRestart는 다시 읽지 않음).
  const settledResult = useRef(false);
  // 서버 음성은 그때의 세션으로 요청합니다. 서버 음성이 꺼져 있거나 실패하면 브라우저 음성으로 읽습니다.
  const speechSession = useRef<string | null>(null);
  const [voiceController] = useState(() => {
    const api = createVoiceApi();
    const browserSpeaker = createReplySpeaker();
    return new VoiceController({
      api, recognitionOnly: sampleMode,
      replySpeaker: sampleMode ? browserSpeaker : createServerReplySpeaker({
        fallback: browserSpeaker,
        synthesize: (text, signal) => speechSession.current
          ? api.speech(speechSession.current, text, signal) : Promise.reject(new Error('세션 없음')),
      }),
      // tool_calls are only an explanation. The backend marks a completed Cart write with this action.
      onResult: result => {
        settledResult.current = true;
        if (result.status === 'needs_confirmation' || result.status === 'needs_clarification') reviewAsked.current = null;
        if (result.actions.includes('cart_updated')) void controller.refreshCartAfterVoice();
      },
      // 말로 주문을 끈 뒤 결과를 기다린 요청이 결과 없이 끝나면(서버가 그 요청을 받지 않았거나, 그 요청이나 세션이 없다고 답함) 그사이 서버가
      // 장바구니를 바꿨을 수 있으므로, 주문 조작을 다시 받기 전에 장바구니를 한 번 다시 읽습니다. settling이 풀리기 전에 불리고 읽는 동안은 처리
      // 중(saving)이라 잠금이 이어집니다. 서버가 그 요청이 끝났다고 답하지 않는 동안에는 불리지 않고 잠금이 이어집니다(VoiceController의 follow).
      onSettledWithoutResult: () => { settledResult.current = true; rereadCartAfterVoice(); },
      beforeSubmit: text => voiceCommand.current(text),
      // 서버 안내 없이 끝난 주문(completed)에 읽고 다시 들을 확인 문장: 화면이 그때 보이는 문장입니다(장바구니를 바꿨으면 안내 자리의
      // '음성 주문을 장바구니에 반영했어요.', 바꾸지 않았으면 말로 주문 영역의 '말씀을 확인했어요.').
      completedReply: result => result.actions.includes('cart_updated') ? orderCopy.voiceCartUpdated : voiceCheckedCopy,
    });
  });
  const voice = useSyncExternalStore(voiceController.subscribe, voiceController.getSnapshot);
  const [manualSettings, setManualSettings] = useState(() => {
    try { return readSettings(localStorage.getItem(settingsStorageKey) ?? localStorage.getItem('kiosk-sample-order-v1')); }
    catch { return { ...initialSettings }; }
  });
  const [automaticSettings, setAutomaticSettings] = useState<AutomaticSettings>({ sessionId: '', values: {} });
  // 프론트 적용부 검토용: 음성 변경은 현재 세션에서만 유지합니다. 정식 저장 정책은 팀 합의 대상입니다.
  const [voiceSettings, setVoiceSettings] = useState<{ sessionId: string; values: Partial<Settings> }>({ sessionId: '', values: {} });
  const sessionId = state.session?.session_id ?? null;
  // 터치 기록은 세션이 주문을 받을 수 있게 된 때(장바구니까지 받은 때) 그 세션에 묶습니다. 그 전(세션 만들기·장바구니 읽기 중)에 누른 첫 화면
  // 누름은 묶을 때 그 세션의 기록에 옮겨 적으므로(useTouchLog), 장바구니를 늦게 받아도 그 세션에서 처음 나가는 터치 창에 한 번 실립니다.
  // 터치 창은 주문을 받을 수 있는 동안만 나가므로(canSend), 묶기 전의 기록은 어느 창에도 들지 않던 것입니다.
  const [loggedSession, setLoggedSession] = useState<string | null>(null);
  if (loggedSession !== sessionId && (sessionId === null || state.status === 'ready')) setLoggedSession(sessionId);
  useLayoutEffect(() => { speechSession.current = sessionId; }, [sessionId]);
  // 고객 설정만 저장합니다. 서버 제안으로 켠 설정은 새 세션·새로고침에서 끝납니다.
  const baseSettings = useMemo(() => currentSettings(manualSettings, automaticSettings, sessionId), [manualSettings, automaticSettings, sessionId]);
  const settings = useMemo(() => ({ ...baseSettings,
    ...(voiceSettings.sessionId === sessionId ? voiceSettings.values : {}),
  }), [baseSettings, voiceSettings, sessionId]);
  const [screen, setScreen] = useState<'menu' | 'review' | 'complete'>('menu');
  const [category, setCategory] = useState<CategoryFilter>('all');
  const [menuPaging, setMenuPaging] = useState({ key: '', page: 0 });
  const [selected, setSelected] = useState<Product | null>(null);
  const [temperature, setTemperature] = useState<Temperature>('iced');
  const [quantity, setQuantity] = useState(1);
  const [supportOpen, setSupportOpen] = useState(false);
  const [storageWarning, setStorageWarning] = useState(false);
  const [orderNumber, setOrderNumber] = useState('');
  const [restartOpen, setRestartOpen] = useState(false);
  // 첫 화면이 떠 있는지: 주문 화면을 덮기만 하므로 그 아래의 세션 생성·터치 창·특징 전송은 그대로입니다(components/StartScreen.tsx).
  const [startShown, setStartShown] = useState(startScreenEnabled);
  // 첫 화면이 내려간 뒤 두 번 클릭 간격 동안은 주문 화면의 어떤 조작도 누름을 받지 않습니다(첫 화면을 연달아 누른 손가락, 손 떨림).
  // 받지 않은 누름은 보호를 다시 시작하고(하단 주문 바와 같은 방식), 터치 기록에는 그 조작의 보통 누름으로 남습니다(pointerdown은 막지 않음).
  const [startLifts, setStartLifts] = useState(0);
  const pageArmed = useArmedAfter(startLifts);
  function liftStart() { if (startShown) { setStartShown(false); setStartLifts(count => count + 1); } }
  // 첫 화면의 1-1 차례에 띄운 "보조기구 인식됨" 알림의 단계입니다(아래 useBackendSupport 뒤의 설명): 첫 화면 위(start), 첫 화면을 내린 뒤
  // 메뉴 화면 위(menu), 사라지는 중(fading). null이면 알림이 없습니다.
  const [aidNotice, setAidNotice] = useState<'start' | 'menu' | 'fading' | null>(null);
  // [처음으로] 확인 창의 대답은 창이 뜬 뒤 두 번 클릭 간격 동안 누름을 받지 않고, 그동안 받지 않은 누름은 보호를 다시 시작합니다([처음으로]를 연달아 누른 손가락이 대답이 되지 않게, 하단 주문 바와 같은 방식).
  const [restartOpens, setRestartOpens] = useState(0);
  const restartArmed = useArmedAfter(restartOpens);
  // 처음으로 확인 창을 2-2 결정이 열었는지: 열었으면 결정 290의 문구를 씁니다(copy.ts의 restartWords).
  const [restartByDecision, setRestartByDecision] = useState(false);
  // 처음으로 확인 창을 열 때 말로 주문이 켜져 있었는지: 새 주문 없이 닫으면([계속 주문하기]·[이어서 주문]·Esc) 다시 켭니다.
  const restartVoice = useRef(false);
  // 처음으로 확인 창을 열 때 음성 요청이 처리 중이었는지: 창을 열면 말로 주문을 꺼 그 요청의 결과를 더 기다리지 않으므로, 새 주문 없이 닫으면
  // 장바구니를 서버에서 다시 읽은 뒤에 이어 갑니다(그동안 backend가 그 요청으로 장바구니를 바꿨을 수 있음).
  const restartCartCheck = useRef(false);
  const restartCartVersion = useRef<number | undefined>(undefined);
  // 수락·음성 변경·복귀 안내 중 같은 세션에서 마지막으로 표시한 안내입니다.
  const [supportNotice, setSupportNotice] = useState<{ sessionId: string; text: string } | null>(null);
  const [cartSheetOpen, setCartSheetOpen] = useState(false);
  const [autoOffClosed, setAutoOffClosed] = useState(false);
  // 버튼 강조 힌트: 고리와 그 한 줄 안내는 그 조작을 쓰거나 화면이 바뀔 때까지 남습니다(안내는 누름을 받지 않음).
  const [hint, setHint] = useState<HintKind | null>(null);
  const [reviewPage, setReviewPage] = useState(0);
  // 뺀 줄: 뺀 자리(최근 줄부터의 순서)와 그때의 화면·시트. 다음 터치나 화면·시트가 바뀌면 사라집니다.
  const [removed, setRemoved] = useState<{ item: CartItem; index: number; where: string } | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const feedbackRef = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const restartDialog = useRef<HTMLDialogElement>(null);
  const startDialog = useRef<HTMLDialogElement>(null);
  const cartDialog = useRef<HTMLDialogElement>(null);
  const helpDialog = useRef<HTMLDialogElement>(null);
  const cartOpener = useRef<HTMLButtonElement>(null);
  const restartTrigger = useRef<HTMLButtonElement>(null);
  const actionsRef = useRef<HTMLElement>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const voiceSettingReceiver = useVoiceSettings({ sessionId, screen, settings,
    available: voice.enabled && voice.error === null && state.status === 'ready' && !state.order && !selected && !supportOpen && !restartOpen && !cartSheetOpen && !startShown,
  }, changes => {
    if (!sessionId) return;
    setVoiceSettings(current => {
      const values = { ...(current.sessionId === sessionId ? current.values : {}), ...changes };
      for (const key of Object.keys(values) as (keyof Settings)[]) {
        if (values[key] === baseSettings[key]) delete values[key];
      }
      return { sessionId, values };
    });
    // 오류·처리 중 안내가 닫힌 뒤 설정 적용 알림이 뒤늦게 뜨지 않게 합니다.
    setSupportNotice(feedback ? null : { sessionId, text: '화면 설정을 바꿨어요.' });
  });
  const observation = captureTouchLogObservation(state, selected ? { productId: selected.product_id, temperature, quantity } : null, voice);
  const touchLog = useTouchLog(screen, category === 'all' ? '전체' : categoryLabels[category], selected?.product_id ?? null, settings, loggedSession, observation, !sampleMode);
  useEffect(() => {
    const root = touchLog.root.current;
    if (pageArmed || !root) return;
    // 창(window)의 잡는 단계에서 막아, 주문 화면 안의 누름이 어떤 처리기에도 닿지 않게 합니다(주문 화면 밖의 누름은 그대로).
    const block = (event: MouseEvent) => {
      if (!(event.target instanceof Node) || !root.contains(event.target)) return;
      event.preventDefault(); event.stopPropagation(); setStartLifts(count => count + 1);
    };
    window.addEventListener('click', block, true);
    return () => window.removeEventListener('click', block, true);
  }, [pageArmed, touchLog.root]);
  useEffect(() => { void controller.initialize(); }, [controller]);
  useEffect(() => {
    voiceController.setEnabled(false);
    voiceController.setContext({ sessionId: state.session?.session_id ?? '', screenId: 'menu_list' });
  }, [voiceController, state.session?.session_id]);
  // 말로 주문은 메뉴와 주문 확인에서 이어집니다([주문 확인]·[메뉴 더 고르기]로 오가도 그대로). 주문을 마치면(완료 화면) 끕니다.
  // 터치 요청이 확인 대기(uncertain)로 끝나 끌 때는 세션이 그대로이므로, 서버가 이미 받은 음성 요청은 결과를 기다립니다(settle).
  useEffect(() => {
    if (screen === 'complete' || (state.status !== 'ready' && state.status !== 'saving') || state.order) voiceController.setEnabled(false, { settle: state.status === 'uncertain' });
  }, [voiceController, screen, state.status, state.order]);
  useEffect(() => () => voiceController.dispose(), [voiceController]);
  // 페이지를 숨기면 말로 주문을 끄되, 세션은 그대로이므로 서버가 이미 받은 음성 요청은 결과를 기다립니다(settle: 그동안 주문 조작을 받지 않음).
  useEffect(() => {
    const suspend = () => voiceController.setEnabled(false, { settle: true });
    const hide = () => { if (document.visibilityState !== 'visible') suspend(); };
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('pagehide', suspend);
    return () => {
      document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('pagehide', suspend);
    };
  }, [voiceController]);
  useEffect(() => { if (voice.enabled) setAutoOffClosed(false); }, [voice.enabled]);
  // 키오스크가 켜는 크게 보기는 화면 설정 밖의 상태라 저장하지 않고, 새로고침·새 이용에서 끝납니다.
  const enlargementPreview = useEnlargementPreview({ settings, screen, sessionId: state.session?.session_id ?? null, orderDone: state.order !== null });
  // 크게 보기: 고객이 큰 글씨(200 %)를 켜면 그쪽이 앞섭니다.
  const largeView = enlargementPreview.largeView && !settings.largeText;
  useEffect(() => { try { localStorage.setItem(settingsStorageKey, JSON.stringify(manualSettings)); } catch { setStorageWarning(true); } }, [manualSettings]);
  // 새 손님은 기본 화면에서 시작합니다: 첫 화면이 뜰 때마다(페이지를 열 때 포함) 화면 도움에서 고른 설정을 기본값으로 돌리고(저장한 값도),
  // 화면 읽기·누름 소리를 끕니다(ReadAloudControls의 newCustomer). VITE_START_SCREEN=false로 첫 화면을 끈 화면은 지금처럼 그대로 둡니다.
  useEffect(() => { if (startShown) setManualSettings({ ...initialSettings }); }, [startShown]);
  // 첫 화면이 내려가면 화면이 바뀐 때처럼 화면 제목으로 초점을 옮깁니다(떠 있는 동안 제목은 첫 화면 뒤라 초점을 받지 않음).
  useEffect(() => { heading.current?.focus(); }, [screen, startShown]);
  // 모달 밖의 안내를 조작할 수 없는 동안 읽기와 자동 재청취를 함께 보류합니다.
  const replyBlocked = selected !== null || supportOpen || cartSheetOpen;
  useLayoutEffect(() => { voiceController.setReplyBlocked(replyBlocked); }, [replyBlocked, voiceController]);
  useLayoutEffect(() => {
    if (selected) dialog.current?.showModal();
    else if (dialog.current?.open) dialog.current.close();
  }, [selected]);
  useLayoutEffect(() => {
    if (restartOpen) restartDialog.current?.showModal();
    else if (restartDialog.current?.open) restartDialog.current.close();
  }, [restartOpen]);
  useLayoutEffect(() => {
    if (startShown) startDialog.current?.showModal();
    else if (startDialog.current?.open) startDialog.current.close();
  }, [startShown]);
  useLayoutEffect(() => {
    if (supportOpen) helpDialog.current?.showModal();
    else if (helpDialog.current?.open) helpDialog.current.close();
  }, [supportOpen]);
  useLayoutEffect(() => {
    if (cartSheetOpen) cartDialog.current?.showModal();
    else if (cartDialog.current?.open) cartDialog.current.close();
  }, [cartSheetOpen]);
  useEffect(() => {
    const bar = actionsRef.current;
    const root = touchLog.root.current;
    if (!bar || !root) return;
    const measure = () => {
      const height = `${Math.ceil(bar.getBoundingClientRect().height)}px`;
      root.style.setProperty('--order-actions-space', height);
      document.documentElement.style.setProperty('--order-actions-measured-height', height);
      const mainHeight = root.querySelector('main')?.getBoundingClientRect().height ?? innerHeight;
      root.style.setProperty('--order-feedback-space', `${Math.max(120, Math.min(mainHeight, innerHeight - bar.getBoundingClientRect().height) - 48)}px`);
      // 시트는 [화면 도움] 줄 바로 위에서 끝납니다. 주문 바가 안에서 스크롤되면 보이는 부분만 셉니다.
      const entries = bar.querySelector('.entry-row')?.getBoundingClientRect(), barBox = bar.getBoundingClientRect();
      root.style.setProperty('--entry-row-space', `${entries ? Math.max(0, Math.min(innerHeight, barBox.bottom) - Math.max(entries.top, barBox.top)) : 0}px`);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    const main = root.querySelector('main'); if (main) observer.observe(main);
    // 짧은 창에서 주문 바가 안에서 스크롤되면 [화면 도움] 줄의 보이는 부분이 바뀌므로 다시 잽니다(화면 도움 시트가 그 위에 섬).
    window.addEventListener('resize', measure); bar.addEventListener('scroll', measure); measure();
    return () => { observer.disconnect(); window.removeEventListener('resize', measure); bar.removeEventListener('scroll', measure); document.documentElement.style.removeProperty('--order-actions-measured-height'); };
  }, [touchLog.root]);
  useEffect(() => {
    if (state.message) feedbackRef.current?.scrollIntoView({ block: 'start', behavior: 'instant' });
  }, [state.message, selected]);
  useEffect(() => {
    if (!state.order) return;
    setOrderNumber(state.order.order_number); setScreen('complete');
    // 말로 한 주문이 끝나면 말로 주문을 끄고 완료 화면의 주문번호 문장을 한 번 읽습니다(읽은 뒤에도 듣지 않음).
    if (voiceOrderPlaced.current) { voiceOrderPlaced.current = false; voiceController.announce(voiceOrderCopy.done(state.order.order_number)); }
  }, [state.order]);

  const busy = state.status === 'loading' || state.status === 'saving';
  // 말로 주문을 끈 뒤에도 결과를 기다리는 음성 요청이 있으면(voice.settling: 처음으로 창, 마이크 버튼, 화면 읽기, 페이지 숨김, 확인 대기)
  // 그 결과를 반영할 때까지 주문 조작을 받지 않습니다.
  const writeDisabled = state.status !== 'ready' || state.order !== null || voice.settling;
  // 서버가 받은 음성 요청이 처리 중인 동안에는 [주문하기]도 말로 하는 주문도 받지 않습니다. 그 요청이 장바구니를 바꿀 수 있어서입니다
  // (주문 확인에 와도 그 요청은 끝까지 따라가고, 결과를 반영한 장바구니로 묻습니다. 아래 주문 확인의 질문).
  const orderDisabled = writeDisabled || voice.phase === 'processing';
  // 첫 화면이 떠 있는 동안에는 고객이 카드를 볼 수 없으므로 띄우지 않습니다. 다만 1-1 말로 주문 묻기는 받아서 아래 첫 화면의 1-1 차례로
  // 엽니다(알림을 띄우고 첫 화면을 내린 뒤 카드를 띄움).
  // 말로 주문 말고는 묻기를 막지 않는지: 소리로 물은 1-1 카드는 그 질문이 켠 말로 주문 때문에 닫지 않습니다(useBackendSupport의 voiceAskKept).
  const askOpenBelowStart = !writeDisabled && !supportOpen && !restartOpen && !cartSheetOpen && state.message === '' && !enlargementPreview.offer;
  const askOpenBesidesVoice = !startShown && askOpenBelowStart;
  const askOpenBesidesOptions = askOpenBesidesVoice && !voice.enabled;
  // 서버에 보내는 묻기 조건(touch.scene_signals.can_offer)이기도 합니다. 첫 화면이 떠 있는 동안에는 지금 1-1이 오면 그 차례를 끝까지 할 수
  // 있는지입니다: 첫 화면이 내려간 뒤 카드를 띄울 수 있는 조건(위 조건, 옵션 창이 닫혀 있음, 말로 주문을 물을 수 있음, 다른 화면 모드가 꺼져 있음).
  const canOfferSupport = startShown
    ? askOpenBelowStart && !selected && voiceOrderAskable(screen, voice) && !otherModeOn('voice_order', settings, voice.enabled)
    : askOpenBesidesOptions && !selected;
  // 옵션 창이 열려 있으면 크게 보기 묻기만 옵션 창 안에 띄웁니다(옵션 창의 버튼을 누르기 어려워할 때 4-1·2-1이 묻는 지원).
  // 서버에 보내는 can_offer(canOfferSupport)는 그대로 거짓이라 backend는 그동안 1-1·1-2를 열지 않습니다.
  const enlargeInOptions = askOpenBesidesOptions && selected !== null;
  // 시연 스위치의 결정 중 묻지 않고 실행하는 것(강조·남은 단계 안내)은 제안 안내 바와 따로 받습니다.
  // 이 세션에서 화면이 스스로 처리한 말(음성 API에 보내지 않은 말: 주문 확인으로, 주문하기, 메뉴로)의 ID입니다. /features의
  // touch.interaction.voice_command_ids로 보내 backend가 음성 요청처럼 세게 합니다(말로만 주문하는 새 손님에게도 2-2를 묻도록). 목록은 늘기만 합니다.
  const [voiceCommands, setVoiceCommands] = useState<{ sessionId: string | null; ids: string[] }>({ sessionId: null, ids: [] });
  const supportDecision = useSupportDecision({ sessionId, screen, root: touchLog.root, onRestart: openRestartForDecision,
    voiceBusy: voice.enabled && (voice.phase === 'listening' || voice.phase === 'speaking') });
  const backendSupport = useBackendSupport({
    sessionId, settings, transport: touchLog.transport, includeInteraction: touchPilotEnabled,
    contextKey: JSON.stringify([sessionId, screen, category, menuPaging, reviewPage, state.cart?.version, settings]),
    canSend: !sampleMode && screen !== 'complete' && !state.order && (state.status === 'ready' || state.status === 'saving'),
    canOffer: canOfferSupport, enlargeOnly: enlargeInOptions, startSequence: startShown || aidNotice !== null,
    voiceOrder: voiceOrderAskable(screen, voice), voiceOn: voice.enabled,
    voiceCommandIds: voiceCommands.sessionId === sessionId ? voiceCommands.ids : [],
    voiceAskKept: askOpenBesidesVoice && !selected, onVoiceAsk: askVoiceOrder,
    onApply: key => {
      if (!sessionId) return;
      setAutomaticSettings(current => withAutomatic(current, sessionId, key));
      setVoiceSettings(current => {
        if (current.sessionId !== sessionId || current.values[key] === undefined) return current;
        const values = { ...current.values };
        delete values[key];
        return { ...current, values };
      });
    },
    // 1-1 말로 주문 질문의 대답(카드의 버튼이나 말): 마이크 버튼과 같은 호출로 예는 말로 주문을 켜 두고, 아니요는 끕니다.
    // 카드 밖 누름이 [아니요]이면 그 누름의 click이 끝난 뒤에 끕니다(dismissAsk).
    onVoiceOrder: on => {
      voiceAnswerOpen.current = false; voiceRefused.current = !on;
      // 그 누름이 [처음으로]를 눌렀으면 창을 열 때 말로 주문이 아직 켜져 있었더라도 [계속 주문하기]로 다시 켜지 않습니다(거절한 말로 주문).
      if (!on && voiceOffAfterPress.current) afterThisClick(() => { restartVoice.current = false; voiceController.setEnabled(false); });
      else voiceController.setEnabled(on);
    },
    // 카드에 한 대답을 backend에 알립니다(POST /api/v1/sessions/{session_id}/support-reactions). 받아들인 대답은 그 대답이 켠 것을 적어 두어, 나중에 끄면 되돌림으로 알립니다.
    onReaction: (card, accept) => {
      const reaction = askReaction(card, accept);
      if (!reaction || !sessionId) return;
      sendReaction(reaction);
      if (!accept) return;
      accepted.current = withAccepted(accepted.current, sessionId, askSettings(card.ask), reaction);
      if (card.ask === 'voice_order' && voiceController.getSnapshot().enabled) voiceAccepted.current = { sessionId, decisionId: reaction.decision_id };
    },
    // 첫 화면이 떠 있는 동안 받은 결정(강조·안내·처음부터 주문 창)은 실행하지도 쓰지도 않습니다. backend가 같은 결정 ID를 다시 실으면
    // 첫 화면이 내려간 뒤에 실행합니다. 묻기는 1-1 말로 주문만 받습니다(아래 첫 화면의 1-1 차례).
    onDecision: startShown ? undefined : supportDecision.act, onTransportState: supportDecision.onTransportState,
  });
  // 첫 화면의 1-1 차례: 첫 화면이 떠 있는 동안 backend가 1-1 말로 주문 묻기를 보내면(지팡이·목발·보행기 손님, 누름 없음) 그 카드를 받아
  // 두고(useBackendSupport의 startSequence) 첫 화면 아래쪽에 "보조기구 인식됨" 알림을 띄웁니다. 알림이 뜨고 aidNoticeLiftMs 뒤에 누름과
  // 같은 처리(liftStart, 두 번 클릭 간격의 보호 포함)로 첫 화면을 내리고, 알림은 메뉴 화면 위에 남았다가 aidNoticeStayMs에 사라지기
  // 시작합니다(aidNoticeFadeMs). 알림이 사라지면 받아 둔 카드를 띄우고 지금처럼 질문을 소리로 읽은 뒤 듣습니다. 그사이 첫 화면을 누르면
  // 지금처럼 내려가고 나머지는 그대로이며, backend가 그사이 묻기를 거두면 알림 뒤에 아무것도 띄우지 않습니다. 화면은 비전 값을 읽지
  // 않습니다: 알림은 backend의 결정으로 띄웁니다. 세션이 바뀌면 차례를 끝냅니다(타이머도 거둠).
  useEffect(() => { setAidNotice(null); }, [sessionId]);
  useEffect(() => { if (startShown && backendSupport.startHeld) setAidNotice(step => step ?? 'start'); }, [startShown, backendSupport.startHeld]);
  const aidNoticeOn = aidNotice !== null;
  useEffect(() => {
    if (!aidNoticeOn) return;
    const timers = [setTimeout(() => setAidNotice('menu'), aidNoticeLiftMs), setTimeout(() => setAidNotice('fading'), aidNoticeStayMs),
      setTimeout(() => setAidNotice(null), aidNoticeStayMs + aidNoticeFadeMs)];
    return () => timers.forEach(clearTimeout);
  }, [aidNoticeOn]);
  useEffect(() => { if (aidNotice === 'menu') { if (startShown) selfLifted.current = sessionId; liftStart(); } }, [aidNotice]);
  // 스스로 내린 첫 화면의 세션입니다. 그 뒤 아무도 누르지 않고 1-1 질문에 말하지도 않아 말로 주문이 말이 없어 꺼지면(voiceController의 autoOff:
  // 손님이 떠났거나 쓰지 않는 것으로 보는 때) 첫 화면을 다시 올립니다. 지나가던 사람이나 잘못 읽힌 손님에게 열렸을 때 다음 손님이 메뉴
  // 화면부터 만나지 않게 합니다. 아무도 쓰지 않은 세션이라 그대로 이어 쓰고, 1-1을 다시 묻는지는 backend가 정합니다(사람이 바뀐 뒤에만).
  // 한 번이라도 누르거나 말하면 지금처럼 메뉴 화면에 남습니다.
  const selfLifted = useRef<string | null>(null);
  useEffect(() => {
    const pressed = () => { selfLifted.current = null; };
    window.addEventListener('pointerdown', pressed, true);
    return () => window.removeEventListener('pointerdown', pressed, true);
  }, []);
  useEffect(() => {
    if (voice.enabled || voice.autoOff === null || selfLifted.current === null) return;
    const unanswered = selfLifted.current === sessionId && voiceAnswerOpen.current;
    selfLifted.current = null;
    if (unanswered) { setAutoOffClosed(true); setStartShown(startScreenEnabled); }
  }, [voice.enabled, voice.autoOff, sessionId]);
  // 1-1 말로 주문 질문(지팡이·목발 손님)은 뜰 때 소리로 묻고 바로 말로 주문을 켭니다. 화면을 누를 수 없는 손님일 수 있어서입니다.
  // 질문을 읽은 뒤 처음 들은 말이 거절하는 말(declinesVoiceOrder)이면 카드를 [아니요]로 닫고 말로 주문을 끄며 그 말은 서버에
  // 보내지 않습니다. 그 밖의 말("네", 주문)은 카드를 '말로 주문하기'로 닫고 지금처럼 서버에 보냅니다. 카드의 버튼을 먼저 누르면 그 대답이 정합니다.
  const voiceAnswerOpen = useRef(false);
  // 1-1 질문에 대답하지 않은 채 카드 밖을 누르거나(카드의 대답 보호 뒤) 옵션 창을 열면 [아니요]입니다(askDismissalDeclines).
  // 카드 밖 누름은 그 누름이 누른 조작을 그대로 누르도록 말로 주문을 그 누름의 click이 끝난 뒤에 끕니다. 말로 주문을 끄면 메뉴 한 쪽의
  // 상품 수가 바뀌어(utils/paging.ts) 누름이 끝나기 전에 끄면 손가락 아래의 조작이 바뀌기 때문입니다. 그 사이에 들린 첫 말은 서버에
  // 보내지 않습니다(voiceRefused).
  const voiceRefused = useRef(false);
  const voiceOffAfterPress = useRef(false);
  const latestSupport = useRef(backendSupport);
  useLayoutEffect(() => { latestSupport.current = backendSupport; });
  function dismissAsk(by: 'press' | 'key') {
    if (!backendSupport.ask || !askDismissalDeclines(backendSupport.ask)) { backendSupport.dismiss(); return; }
    voiceOffAfterPress.current = by === 'press';
    backendSupport.decline();
    voiceOffAfterPress.current = false;
  }
  // 지금 누르고 있는 누름의 click을 모든 처리기가 받은 뒤(다음 작업에서) run을 부릅니다. click 없이 끝난 누름(pointercancel)은 바로 부릅니다.
  function afterThisClick(run: () => void) {
    const done = () => { window.removeEventListener('click', clicked, true); window.removeEventListener('pointercancel', done, true); run(); };
    const clicked = () => { setTimeout(done); };
    window.addEventListener('click', clicked, true);
    window.addEventListener('pointercancel', done, true);
  }
  // 손님의 대답을 backend에 알립니다(시연 스위치, POST /api/v1/sessions/{session_id}/support-reactions, SupportReactionRequest): 기다리지 않고, 실패해도 화면은 그대로입니다.
  // 한 세션의 대답은 한 줄로 보냅니다: 앞의 요청이 끝난 뒤(성공이든 실패든) 다음 요청을 보내 backend가 한 순서대로 받게 합니다(받아들인 뒤 곧바로
  // 되돌린 크게 보기가 되돌림보다 늦게 닿은 받아들임으로 다시 켜지지 않게). 화면은 이 줄을 기다리지 않습니다.
  const reactionQueues = useRef(new Map<string, Promise<void>>());
  function sendReaction(body: SupportReactionRequest, session = sessionId) {
    if (sampleMode || !session) return;
    const queues = reactionQueues.current;
    const next = (queues.get(session) ?? Promise.resolve()).then(() => backendApi.sendSupportReaction(session, body)).then(() => {}, () => {});
    queues.set(session, next);
    void next.then(() => { if (queues.get(session) === next) queues.delete(session); });
  }
  // 받아들인 대답이 켠 화면 설정(낮은 화면·크게 보기)과 그 결정입니다. [원래대로]·[화면 도움]의 타일·[화면 위로 올리기]로 끄면 그 결정 이름으로
  // 되돌림을 알립니다(revertsFor: 결정마다 한 번).
  const accepted = useRef<AcceptedSupports>({ sessionId: '', keys: {} });
  function revertSupports(keys: (keyof Settings)[]) {
    if (!sessionId) return;
    const result = revertsFor(accepted.current, sessionId, keys, automaticSettings);
    accepted.current = result.accepted;
    for (const reaction of result.reverts) sendReaction(reaction);
  }
  // 1-1 질문으로 받아들인 말로 주문: 어떤 길로든 꺼지면(마이크 버튼, 말이 없어 꺼짐, 화면 읽기, 페이지 숨김, 주문 완료, 세션 변경)
  // 받아들임마다 한 번 되돌림을 알립니다. backend는 되돌림을 받을 때까지 그 모드를 켜진 것으로 보고 다른 두 모드를 묻지 않기 때문입니다.
  // 마이크 버튼으로만 켠 말로 주문은 알리지 않습니다. 처음으로 창(2-2 창 포함)은 말로 주문을 잠시 끄기만 하므로 아래 restartAccepted에 둡니다.
  const voiceAccepted = useRef<{ sessionId: string; decisionId: string | null } | null>(null);
  useEffect(() => voiceController.subscribe(() => {
    const held = voiceAccepted.current;
    if (!held || voiceController.getSnapshot().enabled) return;
    voiceAccepted.current = null;
    sendReaction({ decision_id: held.decisionId, support: 'voice_order', reaction: 'revert' }, held.sessionId);
  }), [voiceController]);
  // 처음으로 창이 잠시 끈 말로 주문의 받아들임입니다. backend는 되돌림을 그 세션에서 되돌릴 수 없는 거절로 적으므로 창을 열 때는 알리지 않고 둡니다.
  // 새 주문 없이 닫아 말로 주문이 다시 켜지면 voiceAccepted로 되살리고, 새 주문·세션 변경으로 끝나거나 다시 켜지지 않으면 그때 되돌림을 알립니다.
  const restartAccepted = useRef<{ sessionId: string; decisionId: string | null } | null>(null);
  function revertRestartAccepted() {
    const held = restartAccepted.current;
    restartAccepted.current = null;
    if (held) sendReaction({ decision_id: held.decisionId, support: 'voice_order', reaction: 'revert' }, held.sessionId);
  }
  function askVoiceOrder() {
    voiceAnswerOpen.current = true; voiceRefused.current = false;
    voiceController.ask(askedSupports.voice_order.question, text => {
      if (!voiceAnswerOpen.current) return !voiceRefused.current;
      voiceAnswerOpen.current = false;
      if (!declinesVoiceOrder(text)) { latestSupport.current.accept(); return true; }
      latestSupport.current.decline(); voiceController.setEnabled(false);
      return false;
    });
  }
  const count = state.cart?.total_quantity ?? 0;
  const sum = state.cart?.total_amount ?? 0;
  const remaining = MAX_QUANTITY - (state.cart?.items.find(item => item.product_id === selected?.product_id && item.temperature === temperature)?.quantity ?? 0);
  const combinedEnlargement = settings.largeText && settings.largeButton;
  // 분류나 쪽 크기가 바뀌면 첫 쪽부터 보여 줍니다.
  const menuProducts = state.products.filter(product => category === 'all' || product.category === category);
  const menuSize = menuPageSize({ ...settings, largeView, voiceOn: screen === 'menu' && voice.enabled, supportBar: true });
  const menuKey = `${category}:${menuSize}`;
  const menuPage = menuPaging.key === menuKey ? clampPage(menuPaging.page, menuProducts.length, menuSize) : 0;
  const menuPages = pageCount(menuProducts.length, menuSize);
  function toggleCombinedEnlargement() {
    const enabled = !(settings.largeText && settings.largeButton);
    setManualSettings(current => ({ ...current, largeText: enabled, largeButton: enabled }));
    revertSupports(['largeText', 'largeButton']);
    clearAppliedSettings(['largeText', 'largeButton']);
  }
  function clearAppliedSettings(keys: (keyof Settings)[]) {
    voiceSettingReceiver.invalidate();
    setAutomaticSettings(current => withoutAutomatic(current, keys));
    setVoiceSettings(current => {
      const values = { ...current.values };
      for (const key of keys) delete values[key];
      return { ...current, values };
    });
    setSupportNotice(null);
  }
  const hasVoiceSettings = voiceSettings.sessionId === sessionId && Object.keys(voiceSettings.values).length > 0;
  function undoVoiceSettings() {
    voiceSettingReceiver.invalidate();
    setVoiceSettings({ sessionId: sessionId ?? '', values: {} });
    setSupportNotice(sessionId && !feedback ? { sessionId, text: '음성으로 바꾸기 전 화면으로 돌아갔어요.' } : null);
  }
  function closeOptions() { setSelected(null); opener.current?.focus(); }
  // 새 주문 없이 닫기([계속 주문하기]·[이어서 주문]·Esc): 창을 열 때 켜져 있던 말로 주문을 마이크 버튼과 같은 호출로 다시 켭니다.
  function closeRestart() {
    setRestartOpen(false); restartTrigger.current?.focus(); restartDecision.current = null;
    const reread = restartCartCheck.current, voiceBack = restartVoice.current, version = restartCartVersion.current;
    restartCartCheck.current = false; restartVoice.current = false;
    // 창을 열 때 처리 중이던 음성 요청은 그 결과를 기다립니다(VoiceController settle: 그동안 주문 조작을 받지 않음, writeDisabled). 끝난 뒤에
    // 말로 주문을 다시 켭니다. 결과도 없고 결과 없이 끝날 때의 다시 읽기(onSettledWithoutResult)도 없었는데 장바구니가 그대로이면 서버에서 한 번 더 읽습니다.
    // 기다리는 동안 창을 다시 열거나 새 주문을 시작하면 이 이어 가기는 거둡니다(cancelContinue). 그 세션의 것일 때만 합니다.
    // 창을 열 때 둔 1-1 받아들임(restartAccepted)은 말로 주문이 다시 켜지면 되살리고, 세션이 바뀌었거나 다시 켜지지 않으면 되돌림을 알립니다.
    const session = sessionId;
    const resume = () => {
      pendingContinue.current = null;
      if (controller.getSnapshot().session?.session_id !== session) { revertRestartAccepted(); return; }
      if (reread && !settledResult.current && controller.getSnapshot().cart?.version === version) rereadCartAfterVoice();
      if (voiceBack) voiceController.setEnabled(true);
      const held = restartAccepted.current;
      if (held && held.sessionId === session && voiceController.getSnapshot().enabled) { restartAccepted.current = null; voiceAccepted.current = held; }
      else revertRestartAccepted();
    };
    if (!voiceController.getSnapshot().settling) { resume(); return; }
    const stop = voiceController.subscribe(() => { if (!voiceController.getSnapshot().settling) { stop(); resume(); } });
    pendingContinue.current = { stop, voiceBack, reread, version };
  }
  // 처음으로 창을 닫은 뒤 음성 요청이 끝나기를 기다리는 이어 가기입니다(closeRestart). 창을 다시 열면 그 창이 이어받고, 새 주문이면 버립니다.
  const pendingContinue = useRef<{ stop: () => void; voiceBack: boolean; reread: boolean; version: number | undefined } | null>(null);
  function cancelContinue() {
    const pending = pendingContinue.current;
    pendingContinue.current = null;
    pending?.stop();
    return pending;
  }
  // 음성 요청의 장바구니 반영과 같은 길(OrderController.refreshCartAfterVoice: 읽는 동안 처리 중이라 주문 조작을 받지 않음)로 장바구니를 다시
  // 읽습니다. 바뀐 것이 없으면 그 길이 띄우는 '음성 주문을 장바구니에 반영했어요.' 알림은 지웁니다. 음성 결과의 콜백에서도 부르므로 지금 장바구니는
  // 주문 상태에서 읽습니다.
  function rereadCartAfterVoice() {
    const version = controller.getSnapshot().cart?.version;
    void controller.refreshCartAfterVoice().then(done => { if (done && controller.getSnapshot().cart?.version === version) controller.clearNotice(); });
  }
  // 2-2 결정이 연(또는 이미 열려 있던 창을 연 것으로 친) 처음으로 창의 결정 ID입니다. 두 대답 중 하나를 누르면 answered로 알립니다
  // (backend는 그 결정의 붙잡음만 끝냄). Esc로 닫으면 대답이 아니라 알리지 않습니다.
  const restartDecision = useRef<string | null>(null);
  function answerRestart() {
    const decisionId = restartDecision.current;
    restartDecision.current = null;
    if (decisionId) sendReaction({ decision_id: decisionId, support: supportDecisionNames.restart, reaction: 'answered' });
  }
  // [처음으로]의 처리: 말로 주문을 끄고 처음부터 주문할지 묻는 창을 엽니다. 2-2 결정이 여는 창도 이 처리라서, 닫힌 옵션 창을 누르던
  // 손가락 아래에서 뜬 창도 같은 보호(restartArmed)를 받습니다.
  function openRestart() {
    // 앞 창을 닫은 뒤 아직 음성 요청을 기다리던 이어 가기는 이 창이 이어받습니다(이 창을 새 주문 없이 닫을 때 같은 일을 함).
    const pending = cancelContinue();
    restartDecision.current = null;
    restartVoice.current = voiceController.getSnapshot().enabled || Boolean(pending?.voiceBack);
    // 말로 주문을 끈 뒤 결과를 기다리던 요청(settling: 마이크 버튼·화면 읽기·페이지 숨김)도 처리 중인 요청과 같이 닫을 때 확인합니다.
    restartCartCheck.current = voiceController.getSnapshot().phase === 'processing' || voiceController.getSnapshot().settling || Boolean(pending?.reread);
    restartCartVersion.current = pending ? pending.version : state.cart?.version;
    settledResult.current = false;
    // 1-1로 받아들인 말로 주문은 이 창이 잠시 끄는 것이라 되돌림을 알리지 않고 둡니다(restartAccepted, 닫을 때 정함).
    if (voiceAccepted.current && voiceController.getSnapshot().enabled) { restartAccepted.current = voiceAccepted.current; voiceAccepted.current = null; }
    voiceController.setEnabled(false, { settle: true }); setRestartOpens(count => count + 1); setRestartByDecision(false); setRestartOpen(true);
  }
  // 2-2 새 손님(continue_or_new_order): [처음으로]와 같은 처리로 같은 창을 엽니다. 옵션 창은 담지 않고 먼저 닫고, 다른 창이나 제안 카드가
  // 열려 있거나 [처음으로]를 누를 수 없는 동안은 열지 않아(false) 같은 결정을 실은 다음 응답을 기다립니다. 처음으로 창이 이미 열려 있으면
  // 연 것으로 칩니다(backendSupport.ts의 restartPlan·restartForDecision). 결정 ID로 연 카드는 이 결정을 실은 같은 응답이 내리므로
  // 기다리게 하지 않습니다(cardHoldsRestart).
  function openRestartForDecision(decisionId: string) {
    const opened = restartForDecision({ options: selected !== null, help: supportOpen, cart: cartSheetOpen, restart: restartOpen,
      ask: cardHoldsRestart(backendSupport.card, enlargementPreview.offer !== null), restartDisabled: screen === 'complete' || busy || state.status === 'uncertain' },
    { closeOptions, openRestart: () => { openRestart(); setRestartByDecision(true); } });
    if (opened) restartDecision.current = decisionId;
    return opened;
  }
  function closeCartSheet() { setCartSheetOpen(false); cartOpener.current?.focus(); }
  async function addSelected() {
    if (!selected) return;
    if (await controller.addItem({ product_id: selected.product_id, temperature, quantity })) closeOptions();
  }
  async function retry() {
    if (await controller.retry()) closeOptions();
  }
  async function startNewOrder(resetCurrent = false) {
    cancelContinue();
    // 처음으로 창이 잠시 끈 1-1 말로 주문은 새 주문으로 끝나므로 이제 되돌림을 알립니다(받아들인 세션으로).
    revertRestartAccepted();
    voiceController.setEnabled(false);
    closeOptions(); setCartSheetOpen(false);
    setScreen('menu'); setOrderNumber(''); setCategory('all'); setMenuPaging({ key: '', page: 0 });
    if (resetCurrent && state.status === 'ready' && !state.order) await controller.restartCurrentOrder();
    else await controller.startNewOrder();
  }
  function openReview() {
    setCartSheetOpen(false);
    setReviewPage(0);
    setScreen('review');
  }
  // 말로 주문: 화면이 처리하는 말은 같은 일을 하는 버튼과 같은 처리를 하고 서버에 보내지 않습니다(backendSupport.ts의 voiceOrderCommand).
  // 버튼의 막음도 같습니다: 처리 중이거나 주문을 마쳤으면(writeDisabled), [주문하기]는 음성 요청이 처리 중이거나(orderDisabled) 담은 메뉴가
  // 없어도 아무것도 하지 않습니다.
  // 옵션·화면 도움 창이 열려 있으면 그 버튼을 누를 수 없으므로 지금처럼 서버에 보냅니다.
  const voiceOrderPlaced = useRef(false);
  useLayoutEffect(() => {
    voiceCommand.current = text => {
      if (selected !== null || supportOpen || restartOpen || startShown) return true;
      const yesConfirms = screen === 'review' && reviewAsked.current !== null && reviewAsked.current.version === state.cart?.version;
      // 마지막 음성 결과가 backend의 질문(담을지 묻기·되묻기)이면 거절뿐인 말("아니요")은 그 질문의 대답이라 서버에 보냅니다.
      const last = voiceController.getSnapshot().lastResult;
      const backendAsked = last !== null && (last.status === 'needs_confirmation' || last.status === 'needs_clarification');
      const command = voiceOrderCommand(text, { screen, cartCount: count, yesConfirms, backendAsked });
      if (!command) return true;
      const commandId = crypto.randomUUID();
      setVoiceCommands(current => ({ sessionId, ids: current.sessionId === sessionId ? [...current.ids, commandId] : [commandId] }));
      if (command === 'review-open') { if (!writeDisabled) openReview(); }
      else if (command === 'order-submit') {
        if (count > 0 && !orderDisabled) {
          // 말로 한 주문이 끝나면 완료 화면의 주문번호 문장을 한 번 읽습니다(아래 주문 완료 처리).
          voiceOrderPlaced.current = true;
          void controller.checkout().then(done => { if (!done) voiceOrderPlaced.current = false; });
        }
      } else {
        // [메뉴 더 고르기]: 메뉴로 돌아가면 이 마이크가 닫힌 뒤 다시 들어, 말로만 주문하는 손님이 화면을 누르지 않고 이어 갑니다.
        setScreen('menu');
        return 'listen';
      }
      return false;
    };
  });
  // 말로 주문이 꺼지면 그 질문도 끝난 것으로 봅니다(다시 켠 뒤의 "네"는 물은 것이 없어 서버로 보냄).
  useEffect(() => { if (!voice.enabled) reviewAsked.current = null; }, [voice.enabled]);
  // 말로 주문이 켜진 채 주문 확인에 오면 담은 수와 금액을 말하고 이대로 주문할지 묻고 대답을 듣습니다(1-1 질문과 같은 VoiceController.ask).
  // 대답은 위의 voiceCommand가 읽습니다("네" → [주문하기], "아니요"·"메뉴 더 고를게요" → [메뉴 더 고르기], 그 밖의 말은 서버로,
  // backend가 그 뒤에 물었으면 "아니요"도 서버로).
  useEffect(() => {
    // 주문 확인에서 장바구니가 바뀌면(수량·빼기·음성 반영) 바뀐 수와 금액으로 다시 묻습니다. 앞의 질문에 한 "네"는 그 장바구니에만 맞습니다.
    if (screen !== 'review') { reviewAsked.current = null; return; }
    if (!voiceController.getSnapshot().enabled) return;
    // "네"로 주문하게 하는 허락은 질문을 끝까지 읽은 뒤에만 줍니다. 읽지 못하면(음성 합성 없음·재생 실패) 듣기만 하고, 그때는 주문하자는 말을
    // 분명히 한 말("주문해 주세요")만 주문입니다.
    reviewAsked.current = null;
    const version = state.cart?.version;
    // 서버가 받은 음성 요청이 처리 중이면 그 요청을 버리지 않고 끝까지 따라가(VoiceController.afterRequest: 결과 반영과 안내 읽기는 지금처럼),
    // 그 뒤의 장바구니로 묻습니다. 그 결과로 장바구니를 다시 읽는 중이면 다 읽을 때까지 기다리고, 장바구니가 바뀌었으면 이 effect가 바뀐 수와
    // 금액으로 다시 묻습니다. 결과가 손님에게 물었으면(담을지 묻기 등) 그 질문의 대답을 먼저 받고, 실패로 끝났으면 묻지 않습니다(실패 안내는
    // 지금처럼). 다시 읽기에 실패했으면(refreshCartAfterVoice: 이전 장바구니와 그 실패 안내) 이전 장바구니로 묻지 않습니다.
    let stopCartWait = () => {};
    const stopFollow = voiceController.afterRequest(() => {
      const askNow = () => {
        const order = controller.getSnapshot();
        if (order.status === 'saving') return false;
        if (order.message === orderCopy.voiceCartSyncFailed) return true;
        if (order.status === 'ready' && order.cart?.version === version && voiceController.getSnapshot().enabled) {
          voiceController.ask(voiceOrderCopy.review(count, sum), () => true, () => { reviewAsked.current = { version }; });
        }
        return true;
      };
      if (!askNow()) stopCartWait = controller.subscribe(() => { if (askNow()) stopCartWait(); });
    });
    return () => { stopFollow(); stopCartWait(); };
  }, [screen, state.cart?.version]);
  async function restartAfterUncertain() {
    if (!controller.abandonPending()) return;
    setScreen('menu'); setOrderNumber(''); setCategory('all');
    await startNewOrder();
  }
  const feedback = !busy && !state.message ? null : <>{busy && <p className="order-progress" role="status">{state.status === 'loading' ? orderCopy.preparing : orderCopy.saving}</p>}
    {state.message && <div ref={feedbackRef} className="order-feedback" role="alert"><p>{state.message}</p>
      {state.status === 'uncertain' && <>
        {state.canAbandonPending && <p>{state.abandonWarning}</p>}
        <div className="order-feedback-actions">
          <button data-log-target="order-result-retry" disabled={Date.now() < state.retryAt} onClick={() => void retry()}>주문 반영 확인</button>
          {state.canAbandonPending && <button data-log-target="order-pending-restart" onClick={() => void restartAfterUncertain()}>처음부터 다시 주문</button>}
        </div>
      </>}
      {state.status === 'disconnected' && <button data-log-target="order-connect-retry" onClick={() => screen === 'complete' ? void startNewOrder() : void controller.initialize()}>주문 다시 시작</button>}
      {state.status === 'ended' && <button data-log-target="order-session-restart" onClick={() => void startNewOrder()}>처음부터 다시 주문</button>}
    </div>}</>;

  // 담은 줄은 최근 줄부터 보여 줍니다. 뺀 줄은 같은 화면·시트에서 다음 터치까지 제자리에 남습니다.
  const where = `${screen}:${cartSheetOpen}`;
  const cartLines: CartDisplayLine[] = [...(state.cart?.items ?? [])].reverse().map(item => ({ item, removed: false }));
  if (removed && removed.where === where && !cartLines.some(line => line.item.product_id === removed.item.product_id && line.item.temperature === removed.item.temperature)) {
    cartLines.splice(Math.min(removed.index, cartLines.length), 0, { item: removed.item, removed: true });
  }
  useNextTouch(removed !== null, touchLog.root, () => setRemoved(null), '.cart-lines');
  // 주문 확인은 화면 설정과 줄 수에 맞춰 쪽을 나눕니다(뺀 줄도 한 줄로 셉니다).
  const reviewSize = reviewPageSize(settings, cartLines.length);
  const reviewPages = pageCount(cartLines.length, reviewSize);
  const reviewPageNow = clampPage(reviewPage, cartLines.length, reviewSize);
  const lineActions: CartLineActions = {
    disabled: writeDisabled,
    onQuantity: (item, next) => void controller.updateQuantity(item.item_id, next),
    onRemove: item => {
      const index = cartLines.filter(line => !line.removed).findIndex(line => line.item.item_id === item.item_id);
      void controller.removeItem(item.item_id).then(done => { if (done) setRemoved({ item, index, where }); });
    },
    // 되돌리기는 같은 상품·온도·수량을 다시 담습니다(새 요청 키와 최신 버전). 서버는 줄을 끝에 두므로 맨 위로 올라옵니다.
    onUndo: () => {
      if (!removed) return;
      const { item } = removed;
      void controller.addItem({ product_id: item.product_id, temperature: item.temperature, quantity: item.quantity }).then(done => { if (done) setRemoved(null); });
    },
  };

  // 고객이 한 일의 알림(담았어요·수량을 바꿨어요·뺐어요·적용)은 잠깐 떴다가 briefNoticeMs가 지나거나 다음 터치에 닫힙니다.
  // 말로 주문이 오래 말이 없어 꺼지면 그 사실도 알림으로 보입니다.
  const autoOffShown = !voice.enabled && voice.autoOff !== null && !autoOffClosed;
  const clearSupportNotice = useCallback(() => {
    setSupportNotice(current => current === supportNotice ? null : current);
  }, [supportNotice]);
  const appliedNotice = (supportNotice?.sessionId === sessionId ? supportNotice.text : '') || (enlargementPreview.applied ? supportCopy.enlarge.applied : '');
  const hintLine = hint && !(hint === 'option-add' && selected) ? hintCopy[hint] : '';
  // 시연 스위치의 남은 단계 안내는 상태가 끝날 때까지 남는 안내입니다. 고객이 한 일의 짧은 알림이나 말로 주문이 꺼진 알림이 뜨면
  // 그동안 그 아래에 남았다가, 그 알림이 닫힌 뒤(다음 터치) 아직 유효하면 다시 보입니다.
  // 옵션 창이 열려 있는 동안의 적용 알림(옵션 창 안에서 받아들인 크게 보기)은 창 안 맨 위에 띄웁니다. 창 뒤의 안내 자리는 어둡게 덮여
  // 보이지 않아서입니다. 떠 있는 시간과 닫히는 때는 그대로이고, 창이 닫혀 있으면 지금처럼 안내 자리에 뜹니다.
  const noticeInSheet = selected !== null ? appliedNotice : '';
  const placeNotice = noticeInSheet ? '' : appliedNotice;
  // 3-1 남은 단계 안내도 옵션 창이 열려 있는 동안은 같은 자리(창 안 맨 위)에 띄웁니다. 그 창 안의 크게 보기 묻기와 적용 알림이 먼저입니다.
  // 떠 있는 동안과 끝나는 때는 그대로입니다(useSupportDecision).
  const queueNoticeInSheet = selected !== null && !noticeInSheet ? supportDecision.notice : '';
  // 4-2 강조가 [주문 확인]·[주문하기]를 가리키는 동안 고리와 함께 띄우는 한 줄입니다(힌트 한 줄과 같은 손 그림). 담은 메뉴가 없으면 그 버튼을
  // 누를 수 없으므로 띄우지 않습니다. 고객이 한 일의 짧은 알림이 떠 있으면 그 뒤에 보입니다.
  const ringLine = count > 0 ? supportDecision.line ?? '' : '';
  const notice = screen === 'complete' ? '' : placeNotice || hintLine || state.notice || ringLine || (autoOffShown ? voiceAutoOffNotice : '') || supportDecision.notice;
  const noticeIcon = placeNotice ? 'check_circle' : hintLine || (ringLine && notice === ringLine) ? 'pan_tool_alt' : null;
  useNextTouch((appliedNotice !== '' || state.notice !== '' || autoOffShown) && !feedback, touchLog.root, () => {
    controller.clearNotice(); setAutoOffClosed(true); enlargementPreview.closeApplied();
    clearSupportNotice();
  });
  // 고리를 둘 조작: 담기 힌트는 옵션 시트의 [담기], 빼기 힌트는 가장 최근 줄의 [삭제](장바구니가 버튼 뒤에 있으면 [담은 메뉴 보기])
  const newestLine = cartLines.find(line => !line.removed)?.item;
  const ringTarget = !hint ? null : hint === 'option-add' ? 'cart-add'
    : cartInBarFor(screen, settings) && !cartSheetOpen ? 'cart-sheet-open' : newestLine ? `cart:${newestLine.product_id}:${temperatureLabel(newestLine.temperature)}:remove` : null;
  useLayoutEffect(() => {
    // 열린 창(dialog)이 있으면 그 안의 버튼을 먼저 찾습니다. 장바구니 창이 열려 있을 때 뒤에 가려진 같은 이름의 버튼에 고리를 두지 않으려고요.
    const selector = `[data-log-target="${ringTarget}"]`;
    const root = touchLog.root.current;
    const element = ringTarget ? root?.querySelector(`dialog[open] ${selector}`) ?? root?.querySelector(selector) : null;
    element?.classList.add('hint-ring');
    return () => element?.classList.remove('hint-ring');
  });
  useEffect(() => {
    if (!ringTarget) return;
    const used = (event: MouseEvent) => { if (event.target instanceof Element && event.target.closest(`[data-log-target="${ringTarget}"]`)) setHint(null); };
    document.addEventListener('click', used, true);
    return () => document.removeEventListener('click', used, true);
  }, [ringTarget]);
  useEffect(() => { setHint(null); }, [screen]);
  // 개발용 주소 시험 장치(?support=·?preview=·?hint=)는 지금처럼 첫 화면이 내려간 뒤에 띄웁니다.
  useSupportDraft({
    receive: backendSupport.receive, previewEnlargement: enlargementPreview.open, hint: setHint,
    clear: () => { backendSupport.dismiss(); enlargementPreview.decline(); enlargementPreview.closeApplied(); setHint(null); },
  }, { sessionId, screen, ready: canOfferSupport && !startShown });
  // 큰 글씨에는 안내 영역이 없습니다(목록이 그 높이를 씁니다): 늘 서 있는 줄은 단계 표시 아래, 메뉴의 한 줄 안내는 상품 줄 위,
  // 버튼이 있는 오류 안내는 목록 자리 맨 위에 섭니다.
  const sheetOpen = selected !== null || cartSheetOpen;
  // 말로 주문이 켜진 메뉴: 주문 안내는 말로 주문 영역 안에 보이고, 장바구니는 한 줄만 보입니다.
  const voiceOn = screen === 'menu' && voice.enabled;
  // 말로 주문 영역(상태 줄·들은 말·안내·버튼)과 듣는 동안의 가장자리 빛은 메뉴와 주문 확인에서 보입니다. 주문 확인에서는 주문 묶음 아래,
  // 하단 주문 바 바로 위에 섭니다(메뉴와 같은 자리).
  const voicePanelOn = (screen === 'menu' || screen === 'review') && voice.enabled;
  // 늘 서 있는 줄: 단계별 안내를 켰을 때의 그 화면 안내입니다.
  const standing = settings.stepGuide ? guideLines[screen] : null;
  // 잠깐 뜨는 알림의 시간: 힌트 한 줄과 말로 주문이 꺼진 알림은 다음 터치(힌트는 그 조작)까지 남습니다.
  const briefShown = !feedback && !hintLine && (appliedNotice !== '' || state.notice !== '');
  useEffect(() => {
    if (!briefShown) return;
    const timer = setTimeout(() => { controller.clearNotice(); enlargementPreview.closeApplied(); clearSupportNotice(); }, briefNoticeMs);
    return () => clearTimeout(timer);
  }, [briefShown, appliedNotice, state.notice, clearSupportNotice]);
  const standingTop = standing !== null && settings.largeText;
  // 키오스크의 제안은 시트가 열려 있거나 오류·처리 중 안내가 있는 동안 기다리고, 그 밖의 다음 터치에 닫힙니다.
  const offerCard = enlargementPreview.offer && !sheetOpen && !supportOpen && !restartOpen && !feedback ? <OfferCard onAccept={enlargementPreview.accept} onDecline={enlargementPreview.decline} /> : null;
  useNextTouch(offerCard !== null, touchLog.root, enlargementPreview.decline, '.offer-card');
  // 첫 화면의 1-1 차례의 알림: 질문 카드와 같은 모습으로 카드 자리에 섭니다(components/supportConfirm.css의 aid-notice). 첫 화면은 맨 위 층의
  // 모달 dialog라서, 첫 화면이 떠 있는 동안에는 첫 화면 안의 같은 자리에 섭니다(startScreen.css). 누름을 받지도 막지도 않습니다.
  const aidNoticeView = aidNotice ? <div className={`aid-notice${aidNotice === 'fading' ? ' fading' : ''}`} role="status"
    style={{ animationDuration: `${aidNoticeFadeMs}ms`, transitionDuration: `${aidNoticeFadeMs}ms` }}>
    <span className="support-confirm-symbol"><Icon name="check" /></span><p>{startCopy.aidNotice}</p></div> : null;
  const supportCard = backendSupport.ask ? <SupportConfirmSheet key={backendSupport.ask} ask={backendSupport.ask} onAccept={() => { const text = backendSupport.ask && askAppliedNotice(backendSupport.ask); backendSupport.accept(); if (sessionId && text) setSupportNotice({ sessionId, text }); }} onDecline={backendSupport.decline} onDismiss={dismissAsk} /> : null;
  const messagePlace = <MessagePlace feedback={sheetOpen ? null : feedback} offer={null} notice={notice} noticeUnits={supportDecision.noticeParts} kiosk={noticeIcon} standing={standingTop ? null : standing} />;
  const pageProducts = pageItems(menuProducts, menuPage, menuSize);
  // 메뉴 화면에는 비워 두는 안내 영역이 없습니다. 안내와 버튼이 있는 카드는 상품 목록 위에 뜨는 자리(쪽 넘김 줄 18 px 위)에 섭니다.
  const popup = <MessagePlace variant="popup" feedback={sheetOpen ? null : feedback} offer={null} notice={notice} noticeUnits={supportDecision.noticeParts} kiosk={noticeIcon} standing={null} />;
  // 단계별 안내(기본 글자 크기): 담은 메뉴 바로 위 한 줄 자리. 큰 글씨에서는 단계 표시 아래, 말로 주문 중에는 보이지 않습니다.
  const guideRow = screen === 'menu' && !standingTop && !voiceOn && standing;
  // 큰 글씨와 낮은 화면의 메뉴에서는 장바구니가 [담은 메뉴 보기] 뒤에 있습니다. 낮은 화면에서는 그 버튼이 금액을 담습니다.
  const cartInBar = cartInBarFor(screen, settings);
  const lowMenu = screen === 'menu' && settings.lowScreen;
  // 하단 바의 보호: 바를 덮던 창(옵션·장바구니·화면 도움·처음으로 확인)이나 오류 안내가 닫히거나 화면이 바뀌면, 두 번 클릭 간격 동안
  // [처음으로]와 주요 버튼이 누름을 받지 않습니다. 옵션 창의 [취소]·[담기]가 그 두 버튼과 같은 자리라, 같은 자리를 연달아 누르던
  // 손가락이 담기 → 주문 확인 → 주문하기로 이어지지 않게 합니다. 첫 화면이 내려간 뒤에는 화면 전체의 보호(pageArmed)가 맡습니다.
  // [원래대로]: 키오스크가 켠 화면 지원(개발용 크게 보기 시안, 서버 제안을 받아들여 켠 설정)이 있는 동안 [화면 도움] 줄에 섭니다.
  // 고객이 화면 도움에서 직접 켠 설정은 건드리지 않고, 같은 세션에서 이미 답한 제안은 다시 뜨지 않습니다(useBackendSupport).
  const automaticOn = kioskTurnedOn(automaticSettings, manualSettings, sessionId);
  function undoSupports() {
    enlargementPreview.reset();
    if (!automaticOn || !sessionId) return;
    revertSupports(Object.keys(automaticSettings.values) as (keyof Settings)[]);
    setAutomaticSettings({ sessionId: '', values: {} });
    // 처리 중·오류 안내가 떠 있으면 되돌림 알림을 두지 않습니다(그 안내가 닫힌 뒤에 뒤늦게 뜨지 않게). 화면이 바뀐 것이 곧 결과입니다.
    setSupportNotice(feedback ? null : { sessionId, text: supportCopy.reverted });
  }
  const barCovered = sheetOpen || supportOpen || restartOpen || state.message !== '';
  const barBefore = useRef({ screen, covered: barCovered });
  const [barChange, setBarChange] = useState(0);
  useLayoutEffect(() => {
    const before = barBefore.current;
    barBefore.current = { screen, covered: barCovered };
    if (before.screen !== screen || (before.covered && !barCovered)) setBarChange(count => count + 1);
  }, [screen, barCovered]);
  const barArmed = useArmedAfter(barChange);
  const words = restartWords(restartByDecision, count, sum);

  return <><div ref={touchLog.root} data-order-mode={sampleMode ? 'sample' : 'api'} data-armed={pageArmed} data-listening={voicePanelOn && voice.phase === 'listening' ? 'on' : undefined} className={`kiosk ${settings.largeText ? 'large-text' : ''} ${settings.largeButton ? 'large-button' : ''} ${settings.simpleScreen ? 'simple-screen' : ''} ${settings.lowScreen ? 'low-screen' : ''} ${settings.highContrast ? 'high-contrast' : ''}${largeView ? ' large-view' : ''}${voiceOn ? ' voice-on' : ''}`}>
    {settings.lowScreen && <div className="low-screen-banner">
      {/* 낮은 화면의 비어 있는 위쪽 전체가 하나의 누름 자리입니다(화면 위로 올리기). 터치 기록에 남도록 주문 화면 안에 둡니다.
          키오스크가 켠 낮은 화면(1-2 [내리기])도 끕니다. 키오스크가 켠 값이 남아 있으면 고객 설정을 덮어 화면이 올라가지 않기 때문입니다. */}
      <button type="button" className="raise-area" data-log-target="screen-position-pad" onClick={() => { setManualSettings(current => ({ ...current, lowScreen: false })); revertSupports(['lowScreen']); clearAppliedSettings(['lowScreen']); }}>
        <Icon name="arrow_upward" />화면 위로 올리기</button>
      <div className="banner-copy" aria-hidden="true"><p className="store-name">온기 카페</p><StepsBar screen={screen} /></div>
    </div>}
    <StoreRow />
    <main data-log-target="order-content" data-log-scroll="order-main">
      <StepsBar screen={screen} headingRef={heading} />
      {standingTop && standing && <div className="guide guide-lines" role="status">{standing.map(line => <p key={line}>{line}</p>)}</div>}
      {storageWarning && <p role="alert">화면 설정을 기억하지 못했어요. 새로고침하면 기본 화면으로 돌아갈 수 있어요.</p>}
      {screen === 'complete' ? <><div className="done-area"><DoneBlock orderNumber={orderNumber} items={state.order?.items ?? []} total={state.order?.total_amount ?? 0} /></div>{messagePlace}</>
        : screen === 'review' ? <div className="order-layout">{messagePlace}
          <ReviewBlock lines={cartLines} count={count} products={state.products} page={reviewPageNow} pages={reviewPages} size={reviewSize}
            actions={lineActions} onBack={() => setScreen('menu')} onPage={setReviewPage} />
          {voicePanelOn && <VoicePanel controller={voiceController} sampleMode={sampleMode} />}</div>
        : <div className="order-layout"><section className="menu-section" aria-label="상품 목록">
          <div className="tabs-row"><CategoryTabs category={category} onChange={setCategory} />
            {/* 결과를 기다리는 음성 요청이 있는 동안(voice.settling)은 마이크 버튼을 누를 수 없습니다. 켜면 그 요청을 버려 결과를 놓치기 때문입니다. */}
            <VoiceButton controller={voiceController} ready={(state.status === 'ready' || state.status === 'saving') && state.session !== null && state.order === null && !voice.settling} sampleMode={sampleMode} /></div>
          <ProductGrid products={pageProducts} page={menuPage} pages={menuPages} rows={Math.ceil(menuSize / menuColumns(settings))} disabled={writeDisabled} asRows={settings.simpleScreen}
            popup={popup}
            onSelect={(product, button) => { if (backendSupport.startHeld || (backendSupport.ask && askDismissalDeclines(backendSupport.ask))) backendSupport.decline();
              opener.current = button; setSelected(product); setTemperature(product.temperatures[0] ?? null); setQuantity(1); }}
            onPage={page => setMenuPaging({ key: menuKey, page })} />
        </section>
          {guideRow && <div className="guide guide-row" role="status">{guideRow.map(line => <p key={line}>{line}</p>)}</div>}
          {!cartInBar && <CartPanel lines={cartLines} count={count} visible={1} actions={lineActions} openerRef={cartOpener} onOpenAll={() => setCartSheetOpen(true)} />}
          {voiceOn && <VoicePanel controller={voiceController} sampleMode={sampleMode} />}</div>}
    </main>
    <section ref={actionsRef} className="order-actions" aria-label="주문 진행">
      {/* 옵션 창이 열려 있는 동안의 크게 보기 묻기는 이 자리 대신 옵션 창 안에 섭니다(창 밖은 그동안 누를 수 없음). */}
      {screen !== 'complete' && <div className="support-confirm-slot">{(startShown ? null : aidNoticeView) ?? (selected ? null : supportCard) ?? offerCard}</div>}
      <ActionBar total={screen === 'complete' || lowMenu ? null : sum}
        cartButton={cartInBar ? { ref: cartOpener, amount: lowMenu ? sum : null, onClick: () => setCartSheetOpen(true) } : null}
        restart={screen === 'complete' ? null : { ref: restartTrigger, disabled: busy || state.status === 'uncertain', onClick: openRestart }}
        primary={{ target: screen === 'complete' ? 'new-order' : screen === 'menu' ? 'review-open' : 'simulate-payment',
          label: screen === 'complete' ? '새 주문 시작' : screen === 'menu' ? '주문 확인' : '주문하기',
          disabled: screen === 'complete' ? busy : !count || (screen === 'review' ? orderDisabled : writeDisabled),
          onClick: () => { if (screen === 'complete') { enlargementPreview.reset(); setStartShown(startScreenEnabled); void startNewOrder(); } else if (screen === 'menu') openReview(); else void controller.checkout(); } }}
        armed={barArmed} onBlockedPress={() => setBarChange(count => count + 1)} />
      <EntryRow supportOpen={supportOpen} onToggleSupport={() => setSupportOpen(!supportOpen)} onUndo={hasVoiceSettings ? undoVoiceSettings : enlargementPreview.largeView || automaticOn ? undoSupports : null} />
    </section>
    <HelpSheet ref={helpDialog} settings={settings} combined={combinedEnlargement}
      onToggle={key => { setManualSettings(current => ({ ...current, [key]: !settings[key] })); revertSupports([key]); clearAppliedSettings([key]); }}
      onCombined={toggleCombinedEnlargement}
      onReset={() => { voiceSettingReceiver.invalidate(); setSupportNotice(null); setVoiceSettings({ sessionId: '', values: {} }); enlargementPreview.reset(); revertSupports(Object.keys(automaticSettings.values) as (keyof Settings)[]); setAutomaticSettings({ sessionId: '', values: {} }); setManualSettings({ ...initialSettings }); }} onClose={() => setSupportOpen(false)}
      readAloud={<ReadAloudControls root={touchLog.root} voiceController={voiceController} screenKey={`${state.session?.session_id}:${screen}:${selected?.product_id ?? ''}:${restartOpen}:${cartSheetOpen}:${startShown}`} newCustomer={startShown} />} />
    <OptionSheet ref={dialog} product={selected} temperature={temperature} quantity={quantity} remaining={remaining} writeDisabled={writeDisabled}
      status={feedback} hint={hint === 'option-add' ? hintCopy['option-add'] : supportDecision.hint} ask={selected ? supportCard ?? (noticeInSheet ? <MessagePlace variant="popup" feedback={null} notice={noticeInSheet} kiosk="check_circle" standing={null} />
        : queueNoticeInSheet ? <MessagePlace variant="popup" feedback={null} notice={queueNoticeInSheet} noticeUnits={supportDecision.noticeParts} standing={null} /> : null) : null}
      onTemperature={option => { setTemperature(option); setQuantity(1); }} onQuantity={setQuantity}
      onAdd={() => void addSelected()} onClose={closeOptions} />
    <CartSheet ref={cartDialog} open={cartSheetOpen} lines={cartLines} count={count} total={sum} actions={lineActions}
      status={feedback ?? (notice ? <p className="sheet-status" role="status">{notice}</p> : null)}
      reviewDisabled={!count || writeDisabled} onClose={closeCartSheet} onReview={openReview} />
    <dialog ref={restartDialog} className="confirm-dialog" aria-labelledby="restart-title" aria-describedby="restart-description" onCancel={event => { event.preventDefault(); closeRestart(); }}>
      <div><h2 id="restart-title" className="sheet-name">{words.title}</h2>
        <div id="restart-description" className="sheet-support"><p className="confirm-fact">{words.fact}</p>{words.keep && !startScreenEnabled && Object.values(manualSettings).some(Boolean) && <p className="sheet-desc">{restartCopy.keep}</p>}</div></div>
      <div className="order-feedback-actions"><button data-log-target="order-restart-cancel" data-armed={restartArmed} onClick={() => { if (restartArmed) { answerRestart(); closeRestart(); } else setRestartOpens(count => count + 1); }}>{words.cancel}</button>
        <button data-log-target="order-restart-confirm" data-armed={restartArmed} disabled={busy || state.status === 'uncertain'} onClick={() => { if (restartArmed) { answerRestart(); restartVoice.current = false; restartCartCheck.current = false; setRestartOpen(false); setStartShown(startScreenEnabled); void startNewOrder(true); } else setRestartOpens(count => count + 1); }}>{words.confirm}</button></div>
    </dialog>
    <StartScreen ref={startDialog} onStart={liftStart} notice={startShown ? aidNoticeView : null} />
  </div><SupportStatusLine status={supportDecision.status} /></>;
}
