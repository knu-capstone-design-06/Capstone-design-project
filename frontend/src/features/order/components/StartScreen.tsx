import type { ReactNode, Ref } from 'react';
import { startCopy } from '../copy.ts';
import { Icon } from './icons.tsx';
import { storeName } from './StoreRow.tsx';
import './startScreen.css';

/**
 * 첫 화면입니다. 매장 이름과 시작 안내 한 줄이 화면 가운데에 서고, 화면 전체가 누름 자리 하나입니다(누르면 메뉴 선택).
 * 주문 화면을 <dialog>의 showModal로 덮기만 하므로(여는 쪽은 OrderPage) 그 아래의 세션·터치 기록·특징 전송은 그대로이고,
 * 이 누름은 메뉴 화면의 누름으로 터치 기록에 남습니다(order-start). Esc로는 닫지 않습니다. 누름 말고는 OrderPage가 첫 화면의 1-1
 * 차례에서 같은 처리(onStart)로 내립니다. notice는 그 차례의 "보조기구 인식됨" 알림이며, 누름 자리 위 아래쪽에 서고 누름은 받지 않습니다.
 */
export function StartScreen({ ref, onStart, notice = null }: { ref: Ref<HTMLDialogElement>; onStart: () => void; notice?: ReactNode }) {
  return <dialog ref={ref} className="start-screen" aria-labelledby="start-store" onCancel={event => event.preventDefault()} onClose={onStart}>
    <button type="button" className="start-press" data-log-target="order-start" onClick={onStart}>
      {/* 두 줄 사이의 빈칸은 배치에 쓰이지 않고, 접근성 이름과 화면 읽기에서 매장 이름과 안내를 띄어 읽게 합니다. */}
      <span id="start-store" className="start-store">{storeName}</span>{' '}
      <span className="start-prompt"><Icon name="touch_app" />{startCopy.prompt}</span>
    </button>
    {notice}
  </dialog>;
}
