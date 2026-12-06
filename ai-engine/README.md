# ai-engine 초기 실행 환경

Python 3.12 기반 FastAPI 서버입니다. `contract/backend-ai.openapi.yaml`(0.2.0)의 `GET /health`, `POST /v1/analyze`를 제공합니다. backend만 호출하는 내부 서버이며 DB·외부 AI API를 쓰지 않습니다. 같은 패키지의 비전 실시간 실행기(`app/modules/vision/live.py`)는 이 서버와 따로 도는 프로세스로, 주문 화면의 터치 창을 받고(`--serve`) 창마다 상황 태그를 backend로 보냅니다(`--backend-url`).

`/v1/analyze`는 점수를 계산하지 않고 명세의 예시 값을 그대로 돌려주는 **자리 표시**입니다. 지원 판단은 backend 판단 층(PR #77)이 규칙표(`rule_table_v3`)로 하며, 이 자리 표시 결과를 실제 UI 결정에 쓰면 안 됩니다.

## 로컬 실행 (PowerShell)

저장소 루트에서 Python 3.12를 사용해 실행합니다.

```powershell
py -3.12 -m venv ai-engine/.venv
ai-engine/.venv/Scripts/python.exe -m pip install -r ai-engine/requirements.txt
cd ai-engine
.venv/Scripts/python.exe -m uvicorn app.main:app --reload --host 127.0.0.1 --port 8001
```

http://127.0.0.1:8001/health 응답:

```json
{"status":"ok","service":"ai-engine"}
```

API 문서: http://127.0.0.1:8001/docs

backend를 호스트에서 직접 실행해 연결할 때는 backend의 `AI_ENGINE_URL=http://127.0.0.1:8001`로 둡니다.

## POST /v1/analyze

요청·응답 형식은 명세와 같습니다. 요청이 명세와 다르면 422로 거절합니다(필수 필드 누락, 음수 횟수, 0~1을 벗어난 비율, 시간대 없는 시각, 숫자 자리에 문자열).

자리 표시 동작 (`app/inference/placeholder.py`):

| 요청 | 응답 |
| --- | --- |
| 터치(`tap_count`, `back_count`)가 있거나 얼굴이 검출됨(`vision.face_detected=true`) | `measurable=true`, 명세 예시 점수, `model_version=dummy-0.1` |
| 둘 다 없음 | `measurable=false`, `states=null` |

입력 값에 따라 점수가 달라지지 않습니다. 이 판정은 `placeholder.py`의 `judge()` 한 곳에 있고, 지원 판단은 위와 같이 backend 판단 층(PR #77)이 합니다.

## Docker

Docker 엔진을 실행한 뒤 저장소 루트에서 프론트엔드·백엔드와 함께 실행합니다.

```powershell
docker compose up --build
```

루트 Compose에는 frontend·backend·ai-engine 세 서비스가 있습니다. ai-engine의 호스트 포트를 공개하지 않으며 backend가 `http://ai-engine:8001`로 호출합니다. 호스트 브라우저에서 `localhost:8001`로 접근하는 구성은 아닙니다.

기존 두 서버 실행·통신 검증 기록은 [PR #14](https://github.com/knu-capstone-design-06/Capstone-design-project/pull/14)를 참고합니다. 2026-10-07 문서 정리에서는 Docker 테스트를 재실행하지 않았습니다.

## 테스트

의존성 설치 후 `ai-engine/`에서 실행합니다. 표준 라이브러리 unittest와 FastAPI TestClient를 사용하므로 Docker나 backend가 필요하지 않습니다.

```powershell
python -m unittest discover -s tests -v
```

명세 예시 요청·응답, vision 생략/null, 판단 불가, 세션 ID 유지, 점수 범위, 잘못된 요청 거절, 명세와 같은 operationId를 확인합니다. 비전 모듈 테스트 `tests/test_vision.py`·`tests/test_situation.py`·`tests/test_vision_chain.py`·`tests/test_vision_links.py`·`tests/test_recording_camera.py`도 같은 명령으로 함께 실행됩니다. 관측값·보조 함수·시각 파일 테스트는 numpy·OpenCV만으로 돌고, 필요한 패키지(MediaPipe · ONNX Runtime 등)나 모델 파일이 없으면 그 테스트만 건너뜁니다(모듈 README '테스트').

## 구조

| 경로 | 역할 |
| --- | --- |
| `app/main.py` | 앱 생성, `/health`, 라우터 등록 |
| `app/modules/analyze/` | `/v1/analyze` 엔드포인트와 요청·응답 모델 |
| `app/inference/` | 모델 로딩·추론: `placeholder.py`(판단 자리 표시) · `vision.py`(MediaPipe 3종 불러오기 · 프레임 추론) · `head.py` · `head_direction.py`(머리 탐지기 · 카메라 시점 분류기) · `aid.py` · `phone.py`(보조기구 · 휴대폰 탐지기) · `aid_confirm.py`(휠체어 확인 · 지팡이 분류기). `placeholder.py` 말고는 비전 모듈이 씀. ONNX 모델 파일은 저장소에 없음 |
| `app/modules/vision/` | 비전 관측, 상황 태그 3개와 장면 태그 6개(MediaPipe, 머리 탐지기, 보조기구 · 휴대폰 탐지기와 휠체어 확인 · 지팡이 분류기 선택 입력), 실시간 실행기의 터치 입구와 상황 태그 보내기. 실행·테스트는 [모듈 README](app/modules/vision/README.md) |
