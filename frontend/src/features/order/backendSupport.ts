import type { FeatureWindowResponse, SupportDecision, SupportReactionRequest } from '../../shared/api/types.ts';
import { highlightCopy, hintCopy, supportCopy } from './copy.ts';
import type { AutomaticSettings, Settings } from './model.ts';

export const supportSettings = {
  large_text: { key: 'largeText', question: '글씨를 크게 바꿀까요?', description: '메뉴와 안내 글씨를 크게 보여 드려요.' },
  large_button: { key: 'largeButton', question: '버튼을 크게 바꿀까요?', description: '누르는 버튼을 크게 보여 드려요.' },
  simple_screen: { key: 'simpleScreen', question: '간편한 화면으로 바꿀까요?', description: '메뉴를 간단한 목록으로 보여 드려요.' },
  step_guide: { key: 'stepGuide', question: '주문 순서를 안내해 드릴까요?', description: '현재 단계에서 할 일을 화면에 보여 드려요.' },
} as const;
export type SupportPreset = keyof typeof supportSettings;

/**
 * 시연 스위치의 결정(이름과 결정 ID가 있는 응답)으로 묻는 지원입니다. 묻는 카드(SupportConfirmSheet)와 그 규칙(띄울 수 있는 때,
 * 대답·닫음의 기억, 나타난 뒤 대답을 받지 않는 시간)은 프리셋 제안과 같습니다.
 * enlarge: 크게 보기. large_text(2-1)·large_button(4-1) 결정을 하나의 질문(copy.ts의 supportCopy.enlarge와 그 두 대답)으로 묻고,
 * 예를 누르면 두 설정(keys)을 함께 키오스크가 켠 설정으로 켭니다. 대답·닫음의 기억(memory)은 두 프리셋을 함께 덮습니다.
 * 설명 문장(낭독기용)은 디자인 명세 v11 6.4의 적용 알림 "글자와 버튼을 크게 했어요."를 바탕으로 씁니다.
 * lower_screen(1-2)·voice_order(1-1): preset none에 이 이름으로 오는 결정입니다. 질문과 대답은 디자인 명세 v11 6.2의 제안 문구입니다.
 * 화면 내리기의 예는 낮은 화면(lowScreen)을 키오스크가 켠 설정으로 켜고, 설명 문장은 명세 6.1·6.4의 적용 알림 "메뉴와 버튼을 아래로
 * 내렸어요."를 바탕으로 씁니다. 말로 주문의 예는 마이크 버튼과 같이 말로 주문을 켜고(켜는 화면 설정 없음), 설명 문장은 마이크 버튼의
 * 설명 문장(VoiceModeToggle.tsx)과 같습니다.
 * decline: 아니요 쪽 버튼의 글입니다. 말로 주문은 카드가 뜰 때 이미 켜져 있어 그 버튼이 말로 주문을 끄므로 [아니요]이고("아니요"라고
 * 말해 끄는 것과 같은 말), 다른 카드는 지금처럼 [이대로 두기]입니다.
 */
export const askedSupports = {
  enlarge: { keys: ['largeText', 'largeButton'], memory: ['large_text', 'large_button'],
    question: supportCopy.enlarge.question, description: '글자와 버튼을 크게 보여 드려요.', accept: supportCopy.accept, decline: supportCopy.decline, applied: supportCopy.enlarge.applied },
  lower_screen: { keys: ['lowScreen'], memory: ['lower_screen'],
    question: '화면을 내려 드릴까요?', description: '메뉴와 버튼을 아래로 내려 드려요.', accept: '내리기', decline: supportCopy.decline, applied: '메뉴와 버튼을 아래로 내렸어요.' },
  voice_order: { keys: [], memory: ['voice_order'],
    question: '말로 주문하시겠어요?', description: '켜면 한 문장을 듣고 마이크를 닫아요. 마이크 사용을 허용해 주세요.', accept: '말로 주문하기', decline: '아니요', applied: null },
} as const;
/** 이름으로 묻는 결정입니다(preset none, requires_confirmation true). */
const namedAsks: readonly string[] = ['lower_screen', 'voice_order'];
export type AskedSupport = keyof typeof askedSupports;
/** 묻는 카드 하나가 묻는 것: 팀의 프리셋 제안이나 결정으로 묻는 지원입니다. */
export type SupportAsk = SupportPreset | AskedSupport;
export const isAskedSupport = (ask: SupportAsk): ask is AskedSupport => Object.hasOwn(askedSupports, ask);
/**
 * 크게 보기를 묻는 카드입니다: 결정으로 묻는 크게 보기(enlarge, 2-1 large_text·4-1 large_button)와 팀의 프리셋 제안 large_text·large_button.
 * 옵션 창이 열려 있을 때는 이 묻기만 옵션 창 안에 띄웁니다(useBackendSupport의 enlargeOnly).
 */
export const isEnlargeAsk = (ask: SupportAsk) => ask === 'enlarge' || ask === 'large_text' || ask === 'large_button';
/** 예를 누르면 켜는 화면 설정입니다. */
export function askSettings(ask: SupportAsk): readonly (keyof Settings)[] {
  return isAskedSupport(ask) ? askedSupports[ask].keys : [supportSettings[ask].key];
}
/**
 * 예를 누른 뒤 잠깐 뜨는 적용 알림입니다(OrderPage의 supportNotice). 크게 보기는 한 지원이라 한 줄(명세 v11 6.4), 화면 내리기는 명세
 * 6.1·6.4의 알림, 프리셋 제안은 copy.ts의 supportCopy.applied입니다. 말로 주문은 알림 없이 말로 주문 영역이 열립니다(null).
 */
export function askAppliedNotice(ask: SupportAsk): string | null {
  return isAskedSupport(ask) ? askedSupports[ask].applied : supportCopy.applied[ask];
}
/** 대답·닫음을 기억하는 이름입니다. 크게 보기는 두 프리셋을 함께 기억합니다. */
export function askMemory(ask: SupportAsk): readonly string[] {
  return isAskedSupport(ask) ? askedSupports[ask].memory : [ask];
}
/**
 * 묻지 않는 지원입니다: 이미 켜져 있음(크게 보기는 두 설정이 모두 켜져 있을 때). 말로 주문은 지금 켤 수 없을 때입니다
 * (voiceOrder false: voiceOrderAskable 참고).
 */
export function askSettled(ask: SupportAsk, settings: Settings, voiceOrder = false) {
  if (ask === 'voice_order') return !voiceOrder;
  return askSettings(ask).every(key => settings[key]);
}
/**
 * 1-1 말로 주문을 물을 수 있는 때: 메뉴 화면(말로 주문은 메뉴 화면에만 있음), 이 브라우저의 음성 인식(없으면 마이크 버튼도 두지 않음),
 * 말로 주문이 꺼져 있음.
 */
export const voiceOrderAskable = (screen: string, voice: { supported: boolean; enabled: boolean }) =>
  screen === 'menu' && voice.supported && !voice.enabled;
/**
 * 대답하지 않은 채 카드 밖을 누르거나(카드의 대답 보호 뒤, Esc 포함) 옵션 창을 열면 [아니요]로 보는 묻기입니다: 1-1 말로 주문.
 * 이 카드는 뜰 때 말로 주문을 켜므로, 묻기를 지나쳐 화면을 누르는 손님에게 마이크를 켜 둔 채 두지 않습니다. 다른 카드는 지금처럼
 * 같은 화면 상태에서만 닫습니다(useBackendSupport의 dismiss).
 */
export const askDismissalDeclines = (ask: SupportAsk) => ask === 'voice_order';
/**
 * 묻기가 켜려는 화면 모드(말로 주문, 낮은 화면, 크게 보기) 말고 다른 모드가 지금 켜져 있는지입니다(손님이 화면 도움에서 켠 것과 키오스크가
 * 켠 것 모두, settings는 지금 화면의 설정). 세 모드는 하나가 켜져 있으면 다른 둘을 묻지 않습니다(backend 규칙표의 MODES와 같음). 화면은 카드를
 * 띄울 때와 예를 받을 때 이것을 다시 봅니다: backend가 다른 모드가 켜지기 전부터 붙잡고 있던 묻기가 뒤늦게 뜨거나 받아들여져 두 모드가
 * 함께 켜지지 않게 합니다. 크게 보기는 큰 글씨나 큰 버튼 하나만 켜져 있어도 켜진 것으로 봅니다(같은 모드라 그 묻기 자체는 막지 않음).
 */
export function otherModeOn(ask: SupportAsk, settings: Settings, voiceOn: boolean) {
  const enlarged = settings.largeText || settings.largeButton;
  if (ask === 'voice_order') return settings.lowScreen || enlarged;
  if (ask === 'lower_screen') return voiceOn || enlarged;
  if (isEnlargeAsk(ask)) return voiceOn || settings.lowScreen;
  return false;
}

/**
 * 1-1 말로 주문 질문을 소리로 물은 뒤 처음 들은 말이 거절 하나뿐인지입니다. 서버에 보내기 전에 그 말만 보고 정하므로, 서버가 답하지
 * 못해도 거절은 말로 주문을 끕니다. 말 전체(글자와 숫자만 남긴 말)가 거절하는 말 표시와 그 바로 뒤의 끝맺음으로만 이루어져 있을 때만
 * 거절입니다("아니요", "아니오", "아닙니다", "아니요 괜찮아요", "싫어요", "됐어요", "싫어", "괜찮습니다"). 다른 내용이 하나라도 있으면("얼음 빼고 아메리카노 주세요", "아니요,
 * 아메리카노 주세요") 주문이고, "네"와 함께 말로 주문을 이어 가는 대답으로 지금처럼 서버에 보냅니다.
 * - 표시: backend/app/modules/voice/service.py 58-59행의 REJECT_MARKS에 화면이 '아닙니다' 하나를 더했습니다(backend에서는 대답 문장만 고르고 실행 여부는
 *   정하지 않으므로, 말 안에 표시가 있다는 것만으로는 거절로 보지 않습니다).
 * - 말 전체를 보는 방법: 같은 파일 67-76행 is_acceptance처럼 글자와 숫자만 남긴 말 전체를 봅니다.
 * - 끝맺음: refusalEndings(이 파일이 정한 최소 목록).
 */
const voiceOrderRejectMarks = ['아니', '아뇨', '말고', '싫', '취소', '다시', '빼', '안돼', '안되', '안해', '안할', '않', '못',
  '됐어', '괜찮', '그만', '하지마', '마세요', '말아',
  // 화면이 더한 표시: 혼자 쓰는 거절 '아닙니다'(backend 목록의 '아니'를 품지 않는 꼴)
  '아닙니다'];
// 표시 바로 뒤에 한 번 붙을 수 있는 끝맺음입니다. 표시가 든 낱말을 반말·해요체·합쇼체로 맺는 끝만 둡니다: 아니+요·오·야·에요,
// 싫+어·어요·습니다, 괜찮+아·아요·습니다, 됐어+요. 그 밖의 끝(예: '래요')이 붙은 말은 거절로 보지 않고 서버에 보냅니다.
const refusalEndings = ['습니다', '어요', '아요', '에요', '요', '오', '어', '아', '야'];
export function declinesVoiceOrder(text: string) {
  let rest = [...text].filter(ch => /[\p{L}\p{N}]/u.test(ch)).join('');
  const longest = (words: readonly string[]) => words.filter(word => rest.startsWith(word)).sort((a, b) => b.length - a.length)[0];
  let marks = 0;
  while (rest) {
    const mark = longest(voiceOrderRejectMarks);
    if (!mark) return false;
    rest = rest.slice(mark.length);
    marks += 1;
    const ending = longest(refusalEndings);
    if (ending) rest = rest.slice(ending.length);
  }
  return marks > 0;
}

/*
 * 말로 주문이 켜진 메뉴·주문 확인 화면에서 서버에 보내기 전에 읽는 말입니다(OrderPage가 VoiceController의 beforeSubmit으로 부름).
 * declinesVoiceOrder와 같은 방법으로 말 전체(글자와 숫자만 남긴 말)를 보고, 말 전체가 표시와 그 바로 뒤의 끝맺음으로만 이루어져 있을
 * 때만 맞습니다. 다른 내용이 하나라도 있으면("아메리카노 주문할게요", "라떼 하나 더 주문", "주문 취소") 맞지 않고 지금처럼 서버에 보냅니다.
 */
const compactUtterance = (text: string) => [...text].filter(ch => /[\p{L}\p{N}]/u.test(ch)).join('');
/** 표시 하나와 그 바로 뒤의 끝맺음 하나로만 된 말인지 봅니다. bare는 끝맺음 없이도 맞는 말입니다. */
const wholePhrase = (rest: string, marks: readonly string[], endings: readonly string[], bare: readonly string[] = []) =>
  bare.includes(rest) || marks.some(mark => rest.startsWith(mark) && endings.includes(rest.slice(mark.length)));
// 주문으로 나아가는 말의 표시와 끝맺음입니다(이 파일이 정한 최소 목록): 주문·결제·이대로 주문 + 해 주세요·해 줘·할게요·하기.
// '이대로 주문'은 주문 확인 화면에서만 씁니다(주문 확인의 질문 "이대로 주문할까요?"의 대답).
const orderMarks = ['주문', '결제'];
const reviewOrderMarks = [...orderMarks, '이대로주문'];
const orderEndings = ['해주세요', '해줘', '할게요', '하기'];
// 주문 확인으로 가는 말에만 쓰는 표시입니다: "주문 확인"(끝맺음 없이도), "주문 확인해 주세요".
const reviewMark = '주문확인';
// 메뉴를 더 고르겠다는 말입니다(이 파일이 정한 최소 목록): (메뉴) 더 + 고를게요·고르기.
const moreMenuMarks = ['메뉴더', '더'];
const moreMenuEndings = ['고를게요', '고르기'];
// 대답 하나입니다: backend/app/modules/voice/service.py의 BARE_YES(37행) 그대로입니다.
const bareYes = ['네', '넵', '예', '응', '그래', '그래요', '좋아요', '맞아요'];
/** 앞에 붙은 대답 하나("네")를 뗍니다(긴 것부터, backend is_acceptance와 같은 방법). */
const withoutYes = (rest: string) => {
  const yes = [...bareYes].sort((a, b) => b.length - a.length).find(word => rest.startsWith(word));
  return yes ? rest.slice(yes.length) : rest;
};
/** 말 전체가 대답 하나("네", "예", "응" …)뿐인지입니다. */
export const isBareYes = (text: string) => bareYes.includes(compactUtterance(text));
/** 메뉴 화면: 주문 확인으로 나아가자는 말뿐인지("주문 확인", "주문 확인해 주세요", "네, 주문 확인해 주세요", "주문할게요", "결제해 주세요"). */
export const asksForOrderReview = (text: string) => wholePhrase(withoutYes(compactUtterance(text)), [reviewMark, ...orderMarks], orderEndings, [reviewMark]);
/** 주문 확인 화면: 주문하자는 말을 분명히 한 것인지. 앞의 대답 하나 뒤에 주문하는 말 하나("주문해 주세요", "네 주문해 주세요", "주문하기", "이대로 주문해 주세요"). */
export const ordersExplicitly = (text: string) => wholePhrase(withoutYes(compactUtterance(text)), reviewOrderMarks, orderEndings);
/** 주문 확인 화면: 메뉴를 더 고르겠다는 말뿐인지("메뉴 더 고를게요", "네, 메뉴 더 고를게요", "더 고를게요", "메뉴 더 고르기"). */
export const asksForMoreMenu = (text: string) => wholePhrase(withoutYes(compactUtterance(text)), moreMenuMarks, moreMenuEndings);
/** 화면에서 처리하는 말의 동작입니다. 이름은 같은 일을 하는 버튼의 자리와 같습니다([주문 확인], [주문하기], [메뉴 더 고르기]). */
export type VoiceOrderCommand = 'review-open' | 'order-submit' | 'review-back';
/**
 * 말로 주문이 켜진 화면에서 서버에 보내지 않고 화면이 처리할 말입니다(없으면 null: 지금처럼 서버에 보냄).
 * - 메뉴, 담은 메뉴가 있음: 주문 확인으로 나아가자는 말뿐이면 [주문 확인]. 담은 메뉴가 없으면 지금처럼 보냅니다.
 * - 주문 확인: 주문하자는 말을 분명히 하면(ordersExplicitly) 언제든 [주문하기]입니다. 대답 하나("네")는 키오스크가 방금 물은 주문 확인의
 *   질문("이대로 주문할까요?")에 바로 한 대답이고 장바구니가 그 질문이 말한 그대로일 때만(yesConfirms) [주문하기]이고, 그 밖에는(backend가
 *   담을지 묻는 질문에 한 대답 등) 지금처럼 서버에 보냅니다. 거절뿐(declinesVoiceOrder)이거나 메뉴를 더 고르겠다는 말뿐이면 [메뉴 더 고르기].
 *   다만 마지막 음성 결과가 backend의 질문(needs_confirmation·needs_clarification)이면(backendAsked) 거절뿐인 말은 그 질문의 대답이라
 *   지금처럼 서버에 보냅니다(backend는 제안을 다음 말 하나에만 씀). 메뉴를 더 고르겠다는 말은 그때도 [메뉴 더 고르기]입니다.
 *   "담아 주세요"·"그걸로"처럼 담을지 묻는 질문에 하는 대답은 주문으로 보지 않습니다.
 *   버튼의 막음(처리 중·빈 장바구니)은 부르는 쪽이 버튼과 같이 지킵니다.
 */
export function voiceOrderCommand(text: string, { screen, cartCount, yesConfirms = false, backendAsked = false }: { screen: string; cartCount: number; yesConfirms?: boolean; backendAsked?: boolean }): VoiceOrderCommand | null {
  if (screen === 'menu') return cartCount > 0 && asksForOrderReview(text) ? 'review-open' : null;
  if (screen !== 'review') return null;
  if (ordersExplicitly(text) || (yesConfirms && isBareYes(text))) return 'order-submit';
  return (declinesVoiceOrder(text) && !backendAsked) || asksForMoreMenu(text) ? 'review-back' : null;
}

function validSupport(response: unknown, sessionId: string, requireAi = true): SupportDecision | null {
  if (!response || typeof response !== 'object') return null;
  const value = response as Partial<FeatureWindowResponse>;
  if (value.session_id !== sessionId || (requireAi && value.ai_available !== true) || !value.support) return null;
  const support = value.support;
  if (typeof support.requires_confirmation !== 'boolean' || !['rule_placeholder', 'jev'].includes(support.decided_by)) return null;
  return support;
}

function offeredPreset(support: SupportDecision | null, settings: Settings): SupportPreset | null {
  if (!support || !Object.hasOwn(supportSettings, support.preset)) return null;
  const preset = support.preset as SupportPreset;
  return settings[supportSettings[preset].key] ? null : preset;
}

/** 지원 여부만 읽습니다. 서버 문구나 알 수 없는 프리셋을 화면에 실행하지 않습니다. */
export function readBackendSupport(response: unknown, sessionId: string, settings: Settings): SupportPreset | null {
  return offeredPreset(validSupport(response, sessionId), settings);
}

/** 시연 스위치를 켠 backend의 결정 중 화면이 아는 것입니다. 이름과 문구 ID는 backend/app/modules/decision/rule_table.py의 것입니다. */
export const supportDecisionNames = { highlight: 'highlight_next_action', wait: 'wait_hold_timer', largeViewHelp: 'highlight_large_view_help',
  restart: 'continue_or_new_order' } as const;
export const stepsLeftMessageId = 'steps_left_notice';
/** 3-1 격려 한 줄의 문구 ID입니다(Jev가 고른 3-1 지원, backend 설정 JEV_CHOICE_APPLY). 화면에서는 남은 단계 안내와 같은 한 알림으로 띄웁니다. */
export const encourageMessageId = 'delay_responsibility_notice';
export type SupportAction =
  | { kind: 'highlight'; targetId: string } // 4-2 다음에 누를 조작 강조, 2-1 화면 도움 입구(target_id support-toggle) 강조
  | { kind: 'steps_left'; stepsLeft: number | null } // 3-1 안내(남은 단계 수를 모르면 null: 격려 문장만 띄움)
  | { kind: 'wait' } // 3-2 기다림: 고객 화면에는 아무것도 띄우지 않습니다.
  | { kind: 'restart' }; // 2-2 새 손님: [처음으로]의 "처음부터 주문할까요?" 창
export type SupportDecisionRead = { name: string; decisionId: string; action: SupportAction | null };

function supportAction(support: SupportDecision): SupportAction | null {
  // 2-2 처음부터 주문 창은 그 자체가 고객에게 묻는 창이라 확인 필드와 관계없이 엽니다.
  if (support.name === supportDecisionNames.restart) return { kind: 'restart' };
  // 묻지 않고 실행하는 결정(강조·기다림·남은 단계 안내)은 고객 확인이 필요 없는 응답(requires_confirmation false)만 실행합니다.
  // 확인이 필요하면 실행하지 않고, 프리셋이 있으면 안내 바가 그 프리셋으로 묻습니다(readOfferedSupport).
  if (support.requires_confirmation) return null;
  // 2-1 얼굴 접근의 화면 도움 강조도 4-2 강조와 같은 고리로 응답의 target_id를 가리킵니다.
  if (support.name === supportDecisionNames.highlight || support.name === supportDecisionNames.largeViewHelp) {
    return typeof support.target_id === 'string' && support.target_id ? { kind: 'highlight', targetId: support.target_id } : null;
  }
  if (support.name === supportDecisionNames.wait) return { kind: 'wait' };
  // 3-1 안내는 문구 ID로 고릅니다. 규칙표는 남은 화면이 1개 이상이거나 그 수를 모를 때 이 안내를 엽니다(rule_table.py의 steps_open).
  // 남은 단계 수가 1 이상의 정수가 아니면 단계 문장 없이 격려 문장만 띄웁니다(copy.ts의 queueNoticeCopy).
  // 격려 한 줄(encourageMessageId)도 같은 조건의 3-1 지원이라 같은 한 알림으로 띄웁니다.
  if (support.message_id !== stepsLeftMessageId && support.message_id !== encourageMessageId) return null;
  const stepsLeft = support.steps_left;
  return { kind: 'steps_left', stepsLeft: typeof stepsLeft === 'number' && Number.isInteger(stepsLeft) && stepsLeft >= 1 ? stepsLeft : null };
}

/**
 * support의 선택 필드(name·decision_id·steps_left·target_id·message_id)를 읽습니다.
 * 이름이나 결정 ID가 없으면(시연 스위치 꺼짐) null입니다. 화면이 모르는 이름은 action이 null이라 아무것도 실행하지 않습니다.
 * 강조·기다림·남은 단계 안내도 고객 확인이 필요한 응답(requires_confirmation true)이면 action이 null입니다(묻는 경로: readOfferedSupport).
 * ai_available은 보지 않습니다. 스위치를 켠 backend는 ai-engine 분석이 답하지 않은 창(ai_available false)에도 판단 층의 결정을
 * 싣기 때문입니다. 팀의 프리셋 읽기(readBackendSupport)는 지금처럼 ai_available true만 읽습니다.
 */
export function readSupportDecision(response: unknown, sessionId: string): SupportDecisionRead | null {
  const support = validSupport(response, sessionId, false);
  if (!support) return null;
  const { name, decision_id: decisionId } = support;
  if (typeof name !== 'string' || !name || typeof decisionId !== 'string' || !decisionId) return null;
  return { name, decisionId, action: supportAction(support) };
}

/**
 * 안내 바가 먼저 물을 프리셋입니다. 한 결정에는 한 동작만 합니다. 화면이 묻지 않고 실행하는 결정(readSupportDecision의 action이
 * 있는 응답: 강조·남은 단계 안내·기다림)은 그 경로가 맡으므로 묻지 않습니다. 예: 3-1 안내의 계약 형식인 step_guide.
 * 같은 결정이라도 requires_confirmation true로 오면 실행 경로를 타지 않으므로, 프리셋이 있으면 여기서 그 프리셋으로 묻습니다
 * (step_guide: "주문 순서를 안내해 드릴까요?"). 맞는 프리셋이 없는 강조·기다림(preset none)은 묻지도 실행하지도 않습니다.
 * 이름이 없는 응답(시연 스위치 꺼짐)은 readBackendSupport 그대로 묻습니다(ai_available true만 읽음).
 * 결정 ID가 있는 응답은 실행 경로(readSupportDecision)처럼 ai_available과 관계없이 읽습니다. 스위치를 켠 backend는 ai-engine 분석이
 * 답하지 않은 창에도 판단 층의 결정을 싣기 때문입니다. 그 가운데 preset large_text·large_button은 크게 보기 하나(enlarge)로 묻고,
 * preset none·requires_confirmation true에 이름 lower_screen·voice_order인 결정은 그 이름으로 묻습니다(voiceOrder: voiceOrderAskable).
 */
export function readOfferedSupport(response: unknown, sessionId: string, settings: Settings, voiceOrder = false): SupportAsk | null {
  const decision = readSupportDecision(response, sessionId);
  if (!decision) return readBackendSupport(response, sessionId, settings);
  if (decision.action) return null;
  const support = validSupport(response, sessionId, false);
  if (support?.preset === 'large_text' || support?.preset === 'large_button') return askSettled('enlarge', settings) ? null : 'enlarge';
  if (support?.preset === 'none' && support.requires_confirmation && namedAsks.includes(decision.name)) {
    const ask = decision.name as AskedSupport;
    return askSettled(ask, settings, voiceOrder) ? null : ask;
  }
  return offeredPreset(support, settings);
}

/**
 * 안내 바에 떠 있는 묻기 카드입니다. decisionId는 카드를 연 응답의 결정 ID(시연 스위치)이고, 팀의 프리셋 제안은 null입니다.
 * name은 그 결정의 이름입니다(크게 보기는 large_text나 large_button). 손님의 대답을 backend에 알릴 때 씁니다(askReaction).
 */
export type HeldAsk = { ask: SupportAsk; context: string; decisionId: string | null; name?: string | null };

/**
 * 손님이 카드에 한 대답을 backend에 알리는 본문입니다(POST /api/v1/sessions/{session_id}/support-reactions: 예 쪽 버튼·말 → accept, 아니요 쪽 버튼([이대로 두기], 1-1은 [아니요])·거절하는 말·1-1 카드 밖 누름 → refuse).
 * 시연 스위치의 결정으로 연 카드(이름 있음)만 알리고, 팀의 프리셋 제안은 null입니다. 대답 없이 닫은 카드는 부르지 않습니다.
 */
export function askReaction(card: HeldAsk, accept: boolean): SupportReactionRequest | null {
  return card.name ? { decision_id: card.decisionId, support: card.name, reaction: accept ? 'accept' : 'refuse' } : null;
}
/** 키오스크가 켠 설정마다 그 설정을 켠 대답(결정 이름과 ID)입니다. 그 세션에서만 씁니다. */
export type AcceptedSupports = { sessionId: string; keys: Partial<Record<keyof Settings, { decision_id: string | null; support: string }>> };
/** 받아들인 대답이 켠 설정(keys)을 그 결정으로 적어 둡니다. 다른 세션의 기록은 버립니다. */
export function withAccepted(accepted: AcceptedSupports, sessionId: string, keys: readonly (keyof Settings)[], reaction: SupportReactionRequest): AcceptedSupports {
  const kept = accepted.sessionId === sessionId ? accepted.keys : {};
  const added = Object.fromEntries(keys.map(key => [key, { decision_id: reaction.decision_id, support: reaction.support }]));
  return { sessionId, keys: { ...kept, ...added } };
}
/**
 * 키오스크가 켠 설정을 끌 때([원래대로], [화면 도움]의 타일, [화면 위로 올리기]) backend에 알릴 되돌림입니다: 끄는 설정(keys) 가운데
 * 이 세션에서 키오스크가 켠 채인 것(automatic)을 켠 결정마다 한 번. 알린 결정의 기록은 지워, 그 결정이 함께 켠 다른 설정(크게 보기의
 * 큰 글씨·큰 버튼)을 나중에 꺼도 다시 알리지 않습니다.
 */
export function revertsFor(accepted: AcceptedSupports, sessionId: string, keys: readonly (keyof Settings)[], automatic: AutomaticSettings) {
  if (accepted.sessionId !== sessionId || automatic.sessionId !== sessionId) return { reverts: [] as SupportReactionRequest[], accepted };
  const same = (a: { decision_id: string | null; support: string }, b: { decision_id: string | null; support: string }) =>
    a.support === b.support && a.decision_id === b.decision_id;
  const reverts: SupportReactionRequest[] = [];
  for (const key of keys) {
    const under = accepted.keys[key];
    if (under && automatic.values[key] && !reverts.some(revert => same(revert, under))) reverts.push({ ...under, reaction: 'revert' });
  }
  const left = Object.fromEntries(Object.entries(accepted.keys).filter(([, under]) => under && !reverts.some(revert => same(revert, under))));
  return { reverts, accepted: { sessionId, keys: left } as AcceptedSupports };
}
/**
 * 받아들인 응답 하나 뒤의 카드입니다(useBackendSupport가 받아들인 응답마다 부름). backend는 묻기를 붙잡는 동안 매 응답에 같은 결정 ID를
 * 싣습니다. 결정 ID로 연 카드는 이 세션의 응답이 그 결정 ID를 싣지 않으면(거둠·다른 결정·결정 없음) 내립니다(null). 결정 ID 없이 연
 * 카드(팀의 프리셋 제안), 다른 세션의 응답, 형식이 맞지 않는 응답에서는 그대로 둡니다. 버린 응답과 실패한 요청은 전송기가 넘기지 않으므로
 * 아무것도 바꾸지 않습니다.
 */
export function keepAsk(card: HeldAsk | null, response: unknown, sessionId: string): HeldAsk | null {
  if (!card || card.decisionId === null) return card;
  const support = validSupport(response, sessionId, false);
  return !support || support.decision_id === card.decisionId ? card : null;
}

/** 새 카드를 띄울 때의 화면 상태입니다(useBackendSupport). gate: 지금 새 카드를 띄울 수 있는지(화면의 조건). */
export type AskPlace = { sessionId: string; settings: Settings; voiceOrder: boolean; context: string; gate: boolean };
/**
 * 응답 하나가 안내 바에 새로 띄울 카드입니다(useBackendSupport의 receive와, 카드를 내린 같은 응답이 함께 씀). 화면이 띄울 수 없거나(gate),
 * 응답에 묻는 지원이 없거나(readOfferedSupport: 말로 주문의 조건 포함), 이 세션에서 대답했거나 이 화면 상태에서 닫은 묻기(remembered)이면
 * null입니다.
 */
export function offeredCard(response: unknown, place: AskPlace, remembered: (name: string) => boolean): HeldAsk | null {
  if (!place.gate) return null;
  const ask = readOfferedSupport(response, place.sessionId, place.settings, place.voiceOrder);
  if (!ask || askMemory(ask).some(remembered)) return null;
  return { ask, context: place.context, decisionId: readSupportDecision(response, place.sessionId)?.decisionId ?? null };
}

/**
 * 받아들인 응답 하나 뒤의 카드입니다. keepAsk가 내린 카드는 같은 응답이 실은 묻기에 바로 자리를 내줍니다(next: offeredCard를 내린 카드를
 * 뺀 화면의 조건으로 부름). 예: backend가 1-2를 거두고 1-1을 연 응답은 1-2 카드를 내리고 그 응답으로 말로 주문 카드를 띄웁니다.
 */
export function cardAfterAnswer(card: HeldAsk | null, response: unknown, sessionId: string,
  next: (response: unknown) => HeldAsk | null): HeldAsk | null {
  const kept = keepAsk(card, response, sessionId);
  return kept === null && card !== null ? next(response) : kept;
}

/**
 * 2-2 처음부터 주문 창을 기다리게 하는 카드입니다: 결정 ID 없이 연 카드(팀의 프리셋 제안)나 미리보기 제안. 결정 ID로 연 카드는 2-2 결정을
 * 실은 같은 응답이 내리므로(응답 하나는 결정 하나를 실음) 창을 기다리게 하지 않습니다.
 */
export const cardHoldsRestart = (card: HeldAsk | null, preview: boolean) => preview || (card !== null && card.decisionId === null);

/** 강조 대상(target_id)이 조작의 data-log-target과 맞는지 봅니다. '*'는 아무 글자나 맞습니다(cart:*:decrease = 모든 장바구니 줄의 빼기 버튼). */
export function matchesLogTarget(pattern: string, id: string) {
  const parts = pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${parts.join('.*')}$`, 's').test(id);
}

/** 강조가 옵션 창의 [담기]를 가리키면 담기 힌트와 같은 말풍선 문구를 함께 띄웁니다. 2-1 [화면 도움] 강조는 조용한 강조라 말풍선이 없습니다. */
export const highlightHint = (target: string | null) => target === 'cart-add' ? hintCopy['option-add'] : null;

/**
 * 강조 대상(target_id)이 가리키는 조작의 data-log-target입니다(SupportDecision.target_id, name highlight_next_action). order-submit은 주문 확인의 [주문하기](simulate-payment),
 * review-open은 메뉴의 [주문 확인](review-open, 장바구니 창이 열려 있으면 그 창의 [주문 확인] cart-sheet-review)입니다. 그 밖은
 * target_id 그대로입니다(cart-add, support-toggle, 예전의 cart:*:decrease도 지금처럼 맞춤).
 */
export function highlightTargets(target: string): string[] {
  return target === 'order-submit' ? ['simulate-payment'] : target === 'review-open' ? ['review-open', 'cart-sheet-review'] : [target];
}
/**
 * 다음 동작 강조(옵션 창의 [담기], [주문 확인], [주문하기])는 그 동작을 지금 할 수 있는 동안만 띄웁니다: 말로 주문이 듣거나 읽는 동안에는
 * 띄우지 않고, 그 상태가 끝난 뒤 backend가 결정을 아직 붙잡고 있으면 띄웁니다. 2-1 [화면 도움] 강조는 이 조건 밖입니다.
 */
export const highlightWaitsForVoice = (target: string | null, voiceBusy: boolean) =>
  voiceBusy && (target === 'cart-add' || target === 'review-open' || target === 'order-submit');
/** 강조할 조작을 지금 누를 수 있는지입니다: 비활성이 아니고 누름 보호 중(data-armed="false", 하단 주문 바 등)이 아님. */
export const ringTargetReady = (element: { disabled: boolean; armed: string | undefined }) => !element.disabled && element.armed !== 'false';
/** 강조가 [주문 확인](메뉴)이나 [주문하기](주문 확인)를 가리키면 고리와 함께 안내 자리에 띄우는 한 줄입니다(copy.ts의 highlightCopy). */
export const highlightLine = (target: string | null, screen: string) =>
  target === 'review-open' && screen === 'menu' ? highlightCopy['review-open']
    : target === 'order-submit' && screen === 'review' ? highlightCopy['order-submit'] : null;

/** 안내 자리에 남아 있는 3-1 안내입니다. stepsLeft가 null이면 격려 문장만 띄웁니다. */
export type HeldNotice = { sessionId: string; decisionId: string; stepsLeft: number | null };
/** 전송기(touchFeatureTransport.ts의 TransmissionState)가 이 상태이면 응답이 더 오지 않으므로 남아 있는 안내를 끝냅니다(멈춤·실패·꺼짐). */
export const answersStoppedStates: readonly string[] = ['stopped', 'error', 'idle'];

/**
 * 화면의 결정 실행(useSupportDecision)이 전송기가 받아들인 응답마다 부르는 읽기입니다. 마지막 응답의 결정(이름·ID, 개발용 상태 줄)은
 * 매번 돌려주고, 실행할 동작은 그 결정 ID를 세션에서 처음 볼 때만 돌려줍니다(강조는 유지되어 반복된 결정으로 다시 띄우지 않음).
 * 3-1 남은 단계 안내(notice)는 대기 상태의 안내라서 그 상태가 끝날 때까지 남습니다(디자인 명세 6.4: "A notice of a pending state
 * stays until the state ends"). 결정 ID를 처음 실은 응답에서 시작하고, 같은 결정 ID를 실은 응답이 오는 동안 남으며(남은 단계 수는
 * 응답을 따라감), 그 결정이 없는 응답(다른 결정이나 결정 없음)이 오면 끝나며 그 결정 ID로는 다시 띄우지 않습니다.
 * 화면·세션이 바뀌면 endNotice()로 끝냅니다(다시 띄우지 않음). 응답이 끊기면(전송 멈춤) pauseNotice()로 내리고, 뒤에 받아들인
 * 응답이 같은 결정 ID를 다시 실으면 되살립니다. backend는 그동안에도 지원을 유지하므로 한 번의 실패로 유지 기간 내내 잃지 않습니다.
 * 4-2 강조(highlight)는 띄운 결정 ID를 기억하고 받아들인 응답마다 맞춥니다: 같은 결정을 실은 응답이 오는 동안 남고, 다른 결정
 * (3-2 기다림·3-1 안내 등)이나 결정 없는 응답이 오면 내립니다(화면은 backend의 지금 결정만 보임). 고객의 다음 터치와 화면·세션
 * 변경에는 endHighlight()로 내리며, 결정 ID마다 한 번만 띄웁니다.
 * 2-2 처음부터 주문 창(restart)은 결정 ID를 처음 볼 때 쓰지 않고, 화면이 창을 연 때 restartOpened()로 씁니다. 그때까지는 그 결정을
 * 실은 응답마다 restart를 돌려줘, 다른 창이 열려 있어 열지 못한 결정을 다음 응답에서 다시 봅니다(restartPlan).
 */
export function createDecisionReader() {
  const first = createDecisionGate();
  const opened = createDecisionGate();
  let highlight: { sessionId: string; decisionId: string; targetId: string } | null = null;
  let notice: HeldNotice | null = null;
  let paused: Omit<HeldNotice, 'stepsLeft'> | null = null;
  // 붙잡은 결정(held)을 이 응답이 다시 실었으면 그 남은 단계 수(모르면 null), 싣지 않았으면 undefined입니다.
  const stepsOf = (current: SupportDecisionRead | null, sessionId: string, held: Omit<HeldNotice, 'stepsLeft'>) =>
    held.sessionId === sessionId && current?.decisionId === held.decisionId && current.action?.kind === 'steps_left' ? current.action.stepsLeft : undefined;
  const read = (response: unknown, sessionId: string) => {
    const current = readSupportDecision(response, sessionId);
    const restart = current?.action?.kind === 'restart' && !opened.has(sessionId, current.decisionId) ? { sessionId, decisionId: current.decisionId } : null;
    const action = current?.action && current.action.kind !== 'restart' && first(sessionId, current.decisionId) ? current.action : null;
    if (action?.kind === 'highlight') highlight = { sessionId, decisionId: current!.decisionId, targetId: action.targetId };
    else if (highlight && !(highlight.sessionId === sessionId && current?.decisionId === highlight.decisionId)) highlight = null;
    if (action?.kind === 'steps_left') { notice = { sessionId, decisionId: current!.decisionId, stepsLeft: action.stepsLeft }; paused = null; }
    else if (notice) {
      const held = stepsOf(current, sessionId, notice);
      notice = held === undefined ? null : held === notice.stepsLeft ? notice : { ...notice, stepsLeft: held };
    } else if (paused) {
      const held = stepsOf(current, sessionId, paused);
      notice = held === undefined ? null : { ...paused, stepsLeft: held };
      paused = null;
    }
    return { status: current && { name: current.name, decisionId: current.decisionId }, action, highlight, notice, restart };
  };
  return Object.assign(read, {
    restartOpened(sessionId: string, decisionId: string) { opened(sessionId, decisionId); },
    endHighlight() { highlight = null; },
    endNotice() { notice = null; paused = null; },
    pauseNotice() { if (notice) paused = { sessionId: notice.sessionId, decisionId: notice.decisionId }; notice = null; },
  });
}

/** 한 결정에는 한 번만 반응합니다. 유지되는 지원은 매 응답에 같은 decision_id로 오므로 세션마다 처음 본 ID만 true입니다. */
export function createDecisionGate() {
  let session: string | null = null;
  const seen = new Set<string>();
  const gate = (sessionId: string, decisionId: string) => {
    if (session !== sessionId) { session = sessionId; seen.clear(); }
    if (seen.has(decisionId)) return false;
    seen.add(decisionId);
    return true;
  };
  // 쓰지 않고 보기: 이 세션에서 이미 반응한 결정 ID인지
  return Object.assign(gate, { has: (sessionId: string, decisionId: string) => session === sessionId && seen.has(decisionId) });
}

/** 2-2 처음부터 주문 창을 여는 때를 정하는 화면 상태입니다(OrderPage). */
export type RestartScreen = { options: boolean; help: boolean; cart: boolean; restart: boolean; ask: boolean; restartDisabled: boolean };
/**
 * 2-2 새 손님 결정(continue_or_new_order)을 받은 화면이 할 일입니다. 처음으로 창이 이미 열려 있으면(고객이 [처음으로]를 누름) 그 결정을
 * 보인 것으로 칩니다(shown). 그래서 [계속 주문하기]로 닫은 뒤 같은 결정으로 다시 열지 않습니다. 그 결정을 부른 누름이 보통 옵션 창을
 * 열었으므로 옵션 창은 담지 않고 닫은 뒤 엽니다(close_options). 화면 도움·장바구니 창이나 제안 카드가 열려 있거나 [처음으로]를 누를 수 없는
 * 동안에는 열지 않고 같은 결정을 실은 다음 응답을 기다립니다(wait).
 */
export function restartPlan(screen: RestartScreen): 'open' | 'close_options' | 'wait' | 'shown' {
  if (screen.restart) return 'shown';
  if (screen.help || screen.cart || screen.ask || screen.restartDisabled) return 'wait';
  return screen.options ? 'close_options' : 'open';
}

/**
 * restartPlan대로 합니다(OrderPage의 openRestartForDecision): 옵션 창을 담지 않고 닫고(closeOptions), [처음으로]와 같은 처리로 창을
 * 엽니다(openRestart). 창을 열었거나 이미 열려 있었으면 true(그 결정 ID를 씀), 기다리면 false입니다.
 */
export function restartForDecision(screen: RestartScreen, { closeOptions, openRestart }: { closeOptions: () => void; openRestart: () => void }) {
  const plan = restartPlan(screen);
  if (plan === 'wait') return false;
  if (plan === 'close_options') closeOptions();
  if (plan !== 'shown') openRestart();
  return true;
}
