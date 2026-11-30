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

백엔드 직접 확인 포트 `8000`은 EC2 루프백에만 바인딩했고, AI 엔진의 `8001`은 Compose 내부 네트워크에서 사용한다. 서버의 환경변수는 Git 저장소 밖의 `/opt/capstone-demo/demo.env`에서 관리한다. 시연 PC 접속 절차는 [비공개 배포 절차](private-demo-deployment.md#3-배포-및-ssm-접속)를 따른다.
