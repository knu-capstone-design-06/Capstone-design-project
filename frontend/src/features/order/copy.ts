import { money, orderNumberText } from './model.ts';

/** 고객 화면의 안내 문구입니다. 서버 오류 상세는 고객에게 그대로 표시하지 않습니다. */
export const orderCopy = {
  preparing: '주문을 준비하고 있어요.',
  saving: '주문 내용을 반영하고 있어요.',
  unavailable: '주문 서비스가 아직 준비되지 않았어요. 잠시 후 다시 시도해 주세요.',
  connectionFailed: '주문을 시작하지 못했어요. 잠시 후 다시 시도해 주세요.',
  added: '메뉴를 담았어요.',
  quantityChanged: '수량을 바꿨어요.',
  removed: '메뉴를 뺐어요.',
  voiceCartUpdated: '음성 주문을 장바구니에 반영했어요.',
  voiceCartSyncFailed: '음성 주문 결과를 불러오지 못했어요. 장바구니를 확인해 주세요.',
  ended: '이 주문을 계속할 수 없어요. 처음부터 다시 주문해 주세요.',
  failed: '주문 내용을 반영하지 못했어요. 담은 메뉴를 확인하고 다시 시도해 주세요.',
};

export const pendingCopy = {
  cart: {
    uncertain: '메뉴 변경이 반영됐는지 아직 확인하지 못했어요. 잠시 후 다시 확인해 주세요.',
    abandoned: '이전 메뉴 변경이 반영됐는지 확인하지 못했어요. 새 장바구니로 다시 시작할 수 있어요.',
    abandonWarning: '처음부터 다시 주문하면 새 장바구니로 시작해요. 이전 메뉴 변경 결과는 확인하지 못했어요.',
  },
  order: {
    uncertain: '주문이 완료됐는지 아직 확인하지 못했어요. 잠시 후 다시 확인해 주세요.',
    abandoned: '이전 주문이 완료됐는지 확인하지 못했어요. 처음부터 다시 주문할 수 있어요.',
    abandonWarning: '처음부터 다시 주문해도 이전 주문은 자동으로 취소되지 않아요.',
  },
};

const errors: Record<string, string> = {
  cart_version_conflict: '담은 메뉴가 바뀌었어요. 최신 내용을 확인해 주세요.',
  price_changed: '메뉴 가격이 바뀌었어요. 금액을 확인해 주세요.',
  product_unavailable: '선택한 메뉴가 품절됐어요. 다른 메뉴를 골라 주세요.',
  product_not_found: '선택한 메뉴를 주문할 수 없어요. 다른 메뉴를 골라 주세요.',
  cart_item_not_found: '이 메뉴는 장바구니에 없어요. 담은 메뉴를 다시 확인해 주세요.',
  quantity_limit_exceeded: '담을 수 있는 수량을 넘었어요. 수량을 줄여 주세요.',
  empty_cart: '아직 담은 메뉴가 없어요. 메뉴를 먼저 골라 주세요.',
  invalid_option: '선택한 옵션으로 주문할 수 없어요. 옵션을 다시 골라 주세요.',
};
export function orderErrorCopy(code: string, ended: boolean): string {
  return ended ? orderCopy.ended : errors[code] ?? orderCopy.failed;
}

/** [처음으로] 확인 창의 안내입니다. 어느 대답을 누르면 무엇이 지워지는지 담은 수와 금액으로 알리고, 담은 메뉴가 없으면 그 대답이 하는 일만 알립니다. */
export const restartCopy = {
  cart: (count: number, amount: number) => count > 0
    ? `'처음부터 주문하기'를 누르면 담은 메뉴 ${count}개(${money(amount)})가 모두 지워져요.`
    : "'처음부터 주문하기'를 누르면 처음 화면으로 돌아가요.",
  // 고객이 화면 도움에서 고른 설정이 켜져 있을 때만 보입니다. 키오스크가 제안해서 켠 설정은 새 주문에서 끝나므로 말하지 않습니다.
  // 첫 화면을 켠 화면에서는 보이지 않습니다. 첫 화면이 뜨면 고른 설정도 기본값으로 돌아가기 때문입니다(OrderPage).
  keep: '화면 도움에서 고른 설정은 그대로예요.',
};

/**
 * 말로 주문이 켜진 채 키오스크가 소리로 읽는 문장입니다(OrderPage가 VoiceController로 읽음). 그 화면에 이미 있는 말로 씁니다.
 * review: 주문 확인에 왔을 때 담은 수와 금액을 말하고 이대로 주문할지 묻습니다(주문 확인의 "담은 메뉴 N개", "총 주문 금액", [주문하기]).
 * done: 말로 한 주문이 끝난 뒤 한 번 읽는 완료 화면의 문장입니다("주문이 끝났어요", "주문번호"와 그 번호).
 */
export const voiceOrderCopy = {
  review: (count: number, amount: number) => `담은 메뉴 ${count}개, 총 주문 금액 ${money(amount)}이에요. 이대로 주문할까요?`,
  done: (orderNumber: string) => `주문이 끝났어요. 주문번호 ${orderNumberText(orderNumber)}`,
};

/**
 * 첫 화면의 시작 안내(화면 전체가 누름 자리)와, 첫 화면이 떠 있는 동안 backend가 1-1 말로 주문 묻기를 보냈을 때 아래쪽에 잠깐 띄우는
 * 알림입니다(OrderPage의 첫 화면 1-1 차례).
 */
export const startCopy = { prompt: '시작하려면 화면을 눌러 주세요', aidNotice: '보조기구 인식됨' };

/**
 * 처음으로 확인 창의 제목·안내·두 대답입니다. 2-2 새 손님(continue_or_new_order 결정)이 담은 메뉴가 있는 화면에서 연 창은 결정 290의
 * 문구를, 고객이 누른 [처음으로](담은 메뉴가 없을 때의 결정도)는 위의 [처음으로] 문구를 씁니다. 두 대답의 자리와 처리는 같습니다.
 */
export function restartWords(byDecision: boolean, count: number, amount: number) {
  return byDecision && count > 0
    ? { title: '이어서 주문할까요?', fact: `담아 둔 메뉴 ${count}개(${money(amount)})가 있어요.`, cancel: '이어서 주문', confirm: '지우고 새로 주문', keep: false }
    : { title: '처음부터 주문할까요?', fact: restartCopy.cart(count, amount), cancel: '계속 주문하기', confirm: '처음부터 주문하기', keep: true };
}

/** 키오스크가 먼저 띄우는 화면 지원의 문구입니다. '버튼을 크게 했어요.'는 임시로 정한 문구입니다. */
export const supportCopy = {
  // 크게 보기(큰 글씨와 큰 버튼을 함께)의 질문과 적용 알림입니다. 둘 다 임시 문구입니다.
  enlarge: { question: '글자와 버튼을 크게 해 드릴까요?', applied: '글자와 버튼을 크게 했어요.' },
  accept: '크게 하기',
  decline: '이대로 두기',
  undo: '원래대로',
  // 서버 제안을 받아들였을 때 잠깐 뜨는 적용 알림입니다(제안의 질문과 같은 말). 임시로 정한 문구입니다.
  applied: { large_text: '글씨를 크게 바꿨어요.', large_button: '버튼을 크게 바꿨어요.', simple_screen: '간편한 화면으로 바꿨어요.', step_guide: '주문 순서 안내를 켰어요.' },
  // [원래대로]로 키오스크가 켠 설정을 껐을 때의 알림입니다. 임시로 정한 문구입니다.
  reverted: '바꾸기 전 화면으로 돌아갔어요.',
};

/** 버튼 강조 힌트의 한 줄 안내입니다. 계약에 힌트를 주는 필드가 아직 없어 개발용 시험 장치로만 띄웁니다. */
export const hintCopy = {
  // 기본 크기의 옵션 시트 말풍선은 \n에서 두 줄로 나눔(white-space: pre). 줄바꿈을 따르지 않는 다른 자리에서는 빈칸 하나로 보임
  'option-add': "아래 '담기'를\n눌러 주세요",
  'cart-remove': "빼려는 메뉴 옆 '삭제'를 눌러 주세요",
};
export type HintKind = keyof typeof hintCopy;

/**
 * 4-2 다음 동작 강조가 하단 주문 바의 [주문 확인]·[주문하기]를 가리킬 때 고리와 함께 안내 자리에 띄우는 한 줄입니다.
 * 옵션 창의 말풍선 "아래 '담기'를 눌러 주세요"와 같은 꼴로 버튼 이름만 바꿉니다.
 */
export const highlightCopy = {
  'review-open': "아래 '주문 확인'을 눌러 주세요",
  'order-submit': "아래 '주문하기'를 눌러 주세요",
} as const;

/**
 * 시연 스위치의 3-1 남은 단계 안내입니다(steps_left = 주문이 끝나기 전까지 남은 화면 수).
 * 문구는 주문 화면 디자인 명세의 힌트 문구 "앞으로 2단계 남았어요"에서 수만 바꿉니다.
 */
export const stepsLeftCopy = (steps: number) => `앞으로 ${steps}단계 남았어요`;

/** 3-1 안내의 격려 문장입니다. 문구는 시나리오 트리 3-1의 임시 문구입니다. */
export const encourageCopy = '천천히 하셔도 괜찮아요.';

/**
 * 시연 스위치의 3-1 안내(message_id steps_left_notice) 한 줄입니다: 남은 단계 문장과 격려 문장을 한 알림에 함께 띄웁니다.
 * 남은 단계 수를 모르면(null) 격려 문장만 띄웁니다.
 * 화면에서는 문장 하나를 한 덩어리로 두어 줄이 바뀌면 문장 사이에서만 바뀌게 합니다(queueNoticeParts, MessagePlace의 noticeUnits).
 */
export const queueNoticeParts = (steps: number | null) => steps === null ? [encourageCopy] : [`${stepsLeftCopy(steps)}.`, encourageCopy];
export const queueNoticeCopy = (steps: number | null) => queueNoticeParts(steps).join(' ');
/** 알림 자리에 지금 보이는 문구가 3-1 안내이면 그 문장들을, 다른 알림이면 null을 돌려줍니다(문장 단위 줄바꿈은 3-1 안내에만). */
export const noticeUnitsFor = (notice: string, parts: string[] | null) => parts && parts.join(' ') === notice ? parts : null;
