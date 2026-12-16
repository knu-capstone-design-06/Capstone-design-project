# 프론트엔드 MVP 작업 현황

- 확인일 2026-12-06
- 구현 기준 `main` `415eaf0`. 주문·수동 접근성·음성 주문과 안내·터치 관측·장면별 지원을 시연할 수 있습니다.
- [프론트 README](../frontend/README.md), [주문 기능 상세](../frontend/src/features/order/README.md), [터치 로그 검토](Touch-Log-Review.md)

## main에 반영된 기능

| 영역 | 프론트 구현 범위 | 검증·제한 |
| --- | --- | --- |
| 상품·장바구니·모의 주문 | 상품 그림·분류·쪽 넘김, 옵션·수량 선택, Cart 추가·변경·삭제, 장바구니 전체 보기, 주문 확인·완료·서버 주문번호 표시. 기본 API 모드는 backend 응답 사용 | 실제 backend의 주요 터치 주문·응답 유실 재확인은 2026-10-14 Docker에서 검증. 실제 결제·재고 차감은 미연결 |
| 주문 오류·연속 입력 | 요청 중 변경 차단, 버전 충돌 처리, 같은 키·본문의 수동 재확인, 불완전한 응답 검사. 창 닫기·화면 전환 후 [처음으로]·주요 주문 버튼과 삭제 후 [되돌리기]에는 500ms 보호 적용 | [담은 메뉴 보기]는 바로 누를 수 있음. 보호 중 무시한 입력이 더 오면 그때부터 다시 대기. 실제 장비의 연속 입력·장애 검증은 별도 |
| 수동 접근성·화면 높이 | 큰 글씨(200%)·큰 버튼·간편 화면·단계별 안내·낮은 화면·고대비를 화면 도움 창에서 전환. 낮은 화면은 위쪽 [화면 위로 올리기]로 해제 | 기준 1080×1920, Windows·브라우저 배율 100%. 시험 기기의 F11·터치 도달 범위 확인 필요. 높은 화면은 제외 |
| 설정·새 이용 | 새 주문·새로고침은 새 서버 세션·빈 Cart로 시작합니다. 기본 설정의 첫 화면이 뜨면 수동 화면 설정과 화면 읽기·누름 소리도 초기화합니다. `VITE_START_SCREEN=false`에서는 수동 화면 설정을 로컬에 유지합니다 | [기본 화면으로]에서 수동 화면 설정을 초기화할 수 있습니다. 서버 제안으로 켠 설정은 새 주문·새로고침에서 해제합니다 |
| 음성 입력·Cart 재조회 | 메뉴·주문 확인에서 음성 입력을 이어 가고 `VOICE_EXECUTE_TOOLS=true`에서 `cart_updated`가 오면 최신 Cart를 다시 읽습니다. 접수 응답이 불확실하면 같은 키·본문으로 다시 보내고, 접수 후에는 서버의 종료 상태를 조회합니다 | 처리 중 주문 확정을 제한하며, 마이크를 꺼도 결과 반영을 기다리는 경로가 있습니다. 음성 주문 실행은 기본 꺼짐입니다 |
| 화면 읽기·음성 안내 | 수동 화면 읽기는 브라우저 음성을 사용합니다. 음성 주문 안내는 `VOICE_SPEECH_ENABLED=true`와 키가 있으면 서버 음성을 사용하고, 서버 사용이 어렵거나 재생 시작 전에 실패하면 브라우저 음성으로 읽습니다 | #116·#117에서 대체 재생과 AI 음성 고지 배치를 검증했습니다 |
| 로컬 터치 기록 | 포인터·화면 방문·설정·주문/선택/음성 상태 기록, 브라우저 콘솔의 `window.kioskTouchLogDraft`에서 요약·JSON 내보내기 | 개발용 터치 로그 확인 창은 #105에서 제거했습니다. 원시 기록은 로컬에 보관합니다 |
| 특징 전송 | 연속한 약 1초 구간의 횟수 4개와 방문 전경 누적 `dwell_ms`를 `/features`로 전송. 공동 파일럿의 `VITE_TOUCH_INTERACTION_DRAFT=true`에서만 `touch.interaction`·`touch.scene_signals`를 추가합니다 | `VITE_AI_ENGINE_URL`을 주면 같은 PC의 비전 실행기 `/touch-windows`로도 터치 통계를 보냅니다. 비전 관측값·태그는 엔진에서 backend로 직접 보냅니다 |
| 지원 제안·수락 후 적용 | backend의 시연 결정에 따라 음성 주문·낮은 화면·크게 보기·이어서/처음부터 주문 여부를 묻고, 남은 단계 안내와 다음 버튼 강조를 표시합니다. `/support-reactions`로 수락·거절·되돌리기와 2-2 응답을 보냅니다 | 기본 응답은 `preset: none`입니다. `DECISION_SEND_SUPPORT=true`에서 장면별 규칙표의 결정을 보내고, `JEV_CHOICE_APPLY=true`와 Jev 키·`state_scores`를 함께 설정한 경우 3-1에 Jev 선택을 적용합니다. 4-1, 4-2와 확대 시도로 여는 2-1은 주문 화면을 `VITE_TOUCH_INTERACTION_DRAFT=true`로 빌드하거나 그 값으로 개발 서버를 띄워야 화면에 나타납니다 |
| 개발 샘플 | `VITE_ORDER_SAMPLE=true` 개발 서버에서 17개 상품·모의 주문·음성 인식 테스트 제공 | backend 주문·음성·특징 API를 호출하지 않음. 프로덕션에서는 샘플 설정을 무시하고 서버 오류를 샘플로 대체하지 않음 |

반복 800ms·24 CSS px와 현재 화면 방문의 전경 누적 `dwell_ms`는 프론트 파일럿 기준입니다. `dwell_ms`를 멈춘 시간으로 읽는 backend의 4-2 경로는 시연 스위치를 켜고 주문 화면에 `VITE_TOUCH_INTERACTION_DRAFT=true`가 있을 때만 사용합니다. [전송 정책](../frontend/src/features/order/README.md#서버-ui-변경-제안-연결-2026-11-17)과 [터치 로그 검토](Touch-Log-Review.md)를 참고합니다.

## 주요 병합 PR

| PR | 반영 사항 |
| --- | --- |
| [#103](https://github.com/knu-capstone-design-06/Capstone-design-project/pull/103) | 음성 화면 설정의 프론트 적용부. 실제 음성 API에서 설정 명령을 전달하는 경로는 후속입니다 |
| [#107](https://github.com/knu-capstone-design-06/Capstone-design-project/pull/107) | 비전·터치 기반 장면별 UI, 사용자 반응 전송, 메뉴에서 주문 확인까지 음성 요청 추적 |
| [#109](https://github.com/knu-capstone-design-06/Capstone-design-project/pull/109)·[#114](https://github.com/knu-capstone-design-06/Capstone-design-project/pull/114) | 같은 PC의 비전 실행기 터치 입구, backend 비전 창 송신, 보조기구 확인 |
| [#116](https://github.com/knu-capstone-design-06/Capstone-design-project/pull/116)·[#117](https://github.com/knu-capstone-design-06/Capstone-design-project/pull/117) | 서버 음성 합성·브라우저 대체 재생, 확대 화면에서도 보이는 AI 음성 고지 |
| [#112](https://github.com/knu-capstone-design-06/Capstone-design-project/pull/112) | 3-1에서 Jev 선택을 조건부 적용. 제때 온 유효한 선택이 없으면 남은 단계 안내 사용 |

## 검증 기록과 남은 확인

| 환경 | 확인 범위 |
| --- | --- |
| 2026-12-06 병합 빌드 `415eaf0` | GitHub [CI](https://github.com/knu-capstone-design-06/Capstone-design-project/actions/runs/47643494270)와 [Backend DB integration](https://github.com/knu-capstone-design-06/Capstone-design-project/actions/runs/47643494323) 통과 |
| #112 병합 전 자동 검사 | 작성자 기록 기준 프론트 단위 테스트 278개, 빌드 및 브라우저 검사 9개 파일 통과. 3-1 녹화 재생 3건에서 대기 후 다음 창에 Jev가 선택한 안내를 확인했습니다. [PR #112](https://github.com/knu-capstone-design-06/Capstone-design-project/pull/112) |
| 실제 키오스크 및 녹화 재생 | 2026-12-04 실제 키오스크에서 병합 전 통합 빌드로 라이브 카메라 시연. 별도 녹화 재생에서는 40건 중 두 실행에서 각각 39건과 38건이 기대대로 동작했습니다. 4-2의 4초 경로와 옵션 창의 3-1 재표시 조건에서 차이가 있었습니다. [PR #107 검증 기록](https://github.com/knu-capstone-design-06/Capstone-design-project/pull/107) |
| 2026-11-16 개발 PC | 기존 화면에서 실제 마이크·OpenAI·음성 Cart 변경·모의 주문·Supabase 저장 1건과 backend 재시작 후 주문 응답 재생을 검증했습니다. [DB 모드 검증 기록](DB-Voice-Order-Integration-Verification-2026-11-16.md) |

최종 시연 빌드의 장비 확인은 1080×1920, Windows·브라우저 100%, F11 전체 화면을 기준으로 합니다. 기본·큰 글씨·큰 버튼·낮은 화면 배치, 실제 마이크·스피커에서 음성 주문과 안내, 터치 창의 로컬 비전 실행기 전달(Local Network Access·CORS), 제안 수락·복귀부터 모의 주문 완료까지 확인합니다. [기기 확인 절차](../frontend/README.md#키오스크-화면-개발-및-검증-기준)에 점검 항목이 있습니다.

음성으로 글씨·화면 높이 등 UI 설정을 직접 바꾸는 경로는 backend 명령 계약과 프론트 연결이 남아 있습니다. 실제 결제·재고 차감은 모의 주문 시연 범위 밖입니다.
