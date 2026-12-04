# EC2 비공개 시연 배포 기록

2026년 11월 30일(KST), 서울 EC2에 키오스크를 배포했다. 개발 PC에서 Session Manager 터널로 접속해 터치 주문과 실제 마이크 음성 주문을 확인했다. 시연용 Supabase에 저장한 모의 주문이 백엔드 재시작과 EC2 중지·시작 뒤에도 유지됐다.

## 배포 환경

| 항목 | 확인한 설정 |
| --- | --- |
| AWS 호스트 | 개인 AWS 계정에서 콘솔로 생성한 `capstone-api-dev`, 서울 `ap-northeast-2`, `t3.small`, Amazon Linux 2023.12.20261127(x86_64) |
| 루트 디스크 | `gp3` 30 GiB. 실제 조회 결과 **암호화 미적용** |
| 네트워크 | 보안 그룹 인바운드 규칙 0개, 공인 IPv4 할당, IMDSv2 필수 |
| 실행 도구 | Docker Engine 25.0.18, Compose v2.40.3, Buildx 0.12.2-m.2, Git 2.50.1 |
| 배포 커밋 | [`b49556588a6e493861a2f2eb556c5f8302930b80`](https://github.com/knu-capstone-design-06/Capstone-design-project/commit/b49556588a6e493861a2f2eb556c5f8302930b80) |
| 애플리케이션 | Compose 프로젝트 `capstone-demo`에서 프론트엔드·백엔드·AI 엔진 실행. 세 서비스 모두 `healthy` 확인 |
| 접속 경로 | 개발 PC `127.0.0.1:18080` → SSM 포트 포워딩 → EC2 `127.0.0.1:8080` → 프론트 프록시의 `/backend/` |
| 주문 저장 | 시연용 Supabase의 `kiosk_backend` 역할과 TLS 연결. 상품 17개 조회 확인 |
| 음성 주문 | `OPENAI_API_KEY` 설정, 모델 `gpt-4o-mini`, `VOICE_EXECUTE_TOOLS=true` |
| Jev | `JEV_STAGES=off`. 관련 PR 병합 후 시연 설정과 함께 검증 예정 |

백엔드 직접 확인 포트 `8000`은 EC2 루프백에만 바인딩했고, AI 엔진의 `8001`은 Compose 내부 네트워크에서 사용한다. 시연 PC 접속 절차는 [비공개 배포 절차](private-demo-deployment.md#3-배포-및-ssm-접속)를 따른다.

### 환경 설정과 복귀

[기준 배포 절차 2장](private-demo-deployment.md#2-실행할-버전과-환경-준비)은 환경 파일을 `$HOME/capstone-demo/env/<릴리스 SHA>/<설정 이름>.env`에 보관한다. 이번 호스트는 Git 저장소 밖의 `/opt/capstone-demo/demo.env` 한 개를 모든 릴리스에서 참조했다. 마지막 검증 설정은 이 기록에서 **`db-voice`**로 부른다. Supabase 저장과 OpenAI 음성 도구 실행을 켰고 Jev 단계는 `off`였다. `db-voice`는 설정 조합 이름이며 당시 파일명은 `demo.env`였다.

음성을 켤 때 부팅 서비스가 참조하는 같은 `demo.env`를 갱신했다. 이에 따라 터치 주문 검증 때의 활성 설정은 음성 설정이 켜진 상태로 바뀌었다. 터치 전용 환경 파일을 별도 사본으로 보관했는지는 배포 기록에서 확인되지 않았다. 이 호스트에서 릴리스 SHA만 되돌려도 환경 파일은 그대로이므로, 이전 설정까지 복귀하려면 해당 설정을 별도 사본 또는 팀 비밀 저장소에서 준비한다. [기준 배포 절차 5장](private-demo-deployment.md#5-이전-버전으로-복귀)으로 복귀할 때는 이 설정을 해당 릴리스의 `db-voice.env`로 준비하고 설정 이름에 `db-voice`를 입력한다.

## 검증 결과

| 단계 | 실행 방법 | 확인 결과 |
| --- | --- | --- |
| 기본 배포 | SSM 터널로 화면과 백엔드에 접근하고 새 세션에서 터치 주문 API 흐름을 실행 | 프론트 HTTP `200`, 백엔드 상태와 AI 엔진 연결 정상. 상품 17개, 아이스 아메리카노 1잔 담기, 모의 주문 발급, 같은 키 재전송 시 기존 주문번호, 새 세션의 빈 장바구니 확인 |
| Supabase 저장과 백엔드 재시작 | TLS로 DB 모드에 연결해 모의 주문을 만든 후 백엔드 컨테이너를 재시작하고 동일 요청을 전송 | 동일한 HTTP `201`, 전체 응답과 주문번호 반환. 해당 세션에 주문·주문 항목 각 1건, 재전송 기록 수와 장바구니 버전 유지 |
| EC2 중지·시작 | 테스트 주문을 저장한 뒤 EC2를 정상 중지하고 시작. 첫 기동에서 컨테이너가 정지 상태임을 확인해 자동 시작 설정을 추가하고, 두 번째 정상 중지·시작으로 검증 | OS 부팅, SSM 온라인 복귀, 컨테이너 세 개의 자동 시작을 확인. 기존 주문을 재전송해 같은 응답과 주문번호를 받고 Supabase 주문 1건 유지 확인. 개발 PC 터널을 다시 열어 접속과 상품 조회 확인 |
| 음성 주문 API | 인식 문장 “아이스 아메리카노 한 잔 담아줘”를 보내고 OpenAI 결과 및 장바구니·주문을 조회 | `completed`, `cart_updated`, 아이스 아메리카노 1잔, 모의 주문 발급과 해당 주문의 Supabase 저장 확인 |
| 실제 마이크 시연 | 개발 PC 브라우저의 마이크로 같은 문장을 말하고, 장바구니에 담긴 상품을 화면에서 모의 주문으로 확정 | 음성 입력으로 1잔이 담기고 모의 주문 완료. 시연 시간 이후 Supabase에서 해당 상품·온도·수량의 모의 주문 1건과 같은 세션의 음성 장바구니 변경 기록 확인 |

각 주문 검증에는 별도 테스트 세션을 사용했다. 마지막 실제 마이크 시연의 DB 대조는 시연 시간·상품·온도·수량과 음성 장바구니 변경 기록을 기준으로 했다.

## EC2 부팅 시 자동 시작

EC2에 `/etc/systemd/system/capstone-demo.service`를 등록했다. 이 서비스는 Docker와 네트워크 준비 뒤 `/opt/capstone-demo/start-demo.sh`를 실행한다. 스크립트는 `current-release`에 기록된 SHA를 읽어 해당 릴리스의 Compose 파일과 `release-images.yml`, `demo.env`를 사용한다. 이미 준비한 이미지로 세 서비스를 시작하고 Compose 상태 검사 완료를 기다린다.

Session Manager 셸에서 서비스 및 프록시 상태를 확인한다.

```bash
sudo systemctl is-enabled capstone-demo.service
sudo systemctl is-active capstone-demo.service
sudo journalctl -b -u capstone-demo.service --no-pager -n 30
curl -fsS http://127.0.0.1:8080/backend/health
curl -fsS http://127.0.0.1:8080/backend/api/v1/connectivity
```

EC2 중지 전에 만든 주문을 기동 후 다시 대조하려면 [비공개 배포 절차의 DB 재전송 검증](private-demo-deployment.md#4-시연-검증)에 따라 테스트 세션과 최초 요청 본문·키를 유지한다. 개발 PC의 기존 SSM 터널이 종료되면 새로 연결한 뒤 `http://127.0.0.1:18080/`을 연다.

## 후속 확인

- Jev는 관련 기능이 병합된 버전을 배포한 뒤 검증한다. 현재 범위는 개발 PC에서의 터치·음성 주문이다. [PR #107](https://github.com/knu-capstone-design-06/Capstone-design-project/pull/107) · [PR #112](https://github.com/knu-capstone-design-06/Capstone-design-project/pull/112)
- 음성 키 활성화 후에는 컨테이너 재생성과 실제 마이크 주문을 확인했다. 음성 활성 상태에서 EC2 전체를 다시 중지·시작하는 검증은 후속 항목이다.
- [기준 배포 절차](private-demo-deployment.md#1-호스트-준비)는 암호화된 루트 디스크를 사용한다. 현재 시연 호스트의 30 GiB 볼륨은 암호화가 꺼져 있다. 암호화 전환은 새 암호화 볼륨을 준비해 교체하는 별도 작업으로 기록한다. [AWS EBS 암호화 안내](https://docs.aws.amazon.com/ebs/latest/userguide/ebs-encryption.html)
- 자동 시작을 새 호스트에서도 재현할 수 있도록 비밀값을 제외한 `capstone-demo.service` 유닛과 `start-demo.sh`의 내용을 배포 절차에 추가한다. 배포·복귀 때 `current-release`를 갱신하는 시점과 자동 시작 확인 방법도 함께 기록한다.
