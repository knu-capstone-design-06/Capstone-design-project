// 화면의 시간 값입니다. 각 값의 출처를 함께 적습니다.

/**
 * 같은 자리를 두 번 누른 것으로 보는 시간: Windows의 기본 두 번 클릭 간격(500 ms).
 * 제안 카드가 나타난 뒤 이 시간 동안 대답 버튼은 누름을 받지 않습니다(카드가 뜬 자리를 막 누르던 손가락이 대답이 되지 않게).
 */
export const doubleClickMs = 500;

/**
 * 고객이 한 일(담기·수량·빼기·적용·직원 호출)의 짧은 알림이 스스로 사라지는 시간: Android Snackbar의 LENGTH_LONG(2,750 ms)을
 * 시작값으로 씁니다(모바일 플랫폼 상수). 그 전에 다음 터치가 오면 그때 닫힙니다.
 */
export const briefNoticeMs = 2750;

/**
 * 첫 화면에서 받은 1-1 말로 주문 묻기의 차례(OrderPage)에서 "보조기구 인식됨" 알림이 뜬 때부터 잰 시간: 데모 영상 장면 1-1의 값입니다
 * (영상 1.6초에 알림이 뜨고 2.0초에 메뉴 화면으로 넘어가며, 2.8 ~ 2.96초에 알림이 사라짐).
 * - aidNoticeLiftMs: 첫 화면을 스스로 내리는 때(400 ms)
 * - aidNoticeStayMs: 알림이 사라지기 시작하는 때(1,200 ms)
 * - aidNoticeFadeMs: 알림이 사라지는 데 걸리는 시간(160 ms). 알림이 나타날 때도 같은 시간 동안 나타납니다.
 */
export const aidNoticeLiftMs = 400;
export const aidNoticeStayMs = 1200;
export const aidNoticeFadeMs = 160;
