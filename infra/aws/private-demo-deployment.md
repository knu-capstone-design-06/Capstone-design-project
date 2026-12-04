# EC2 비공개 시연 배포 및 검증

서울 리전(`ap-northeast-2`)의 시연용 EC2에서 Docker Compose로 주문 시연을 실행한다. 기준 호스트는 개인 AWS 계정에서 콘솔로 준비한 Amazon Linux 2023(x86_64) 인스턴스다. 시연 PC는 SSM 포트 포워딩으로 EC2의 프론트에 접속하고, 브라우저는 같은 출처의 `/backend/` 경로를 사용한다.

```text
시연 PC 127.0.0.1:18080 → SSM → EC2 127.0.0.1:8080 (frontend)
  └─ /backend/ → Compose 내부 backend:8000 → 내부 ai-engine:8001
                                      └─ DB 모드일 때 시연용 Supabase
```

## 1. 호스트 준비

1. 서울 리전의 EC2 콘솔에서 시연 인스턴스 한 대를 확인한다. 초기 사양은 `t3.small`과 암호화한 `gp3` 루트 디스크 30 GiB다. 보안 그룹은 인바운드 규칙 0개로 두고 SSM과 패키지 저장소에 연결할 수 있는 아웃바운드 경로를 사용한다. 공인 IPv4를 할당하는 구성에서는 인터넷 게이트웨이로 나가는 경로가 있는 서브넷을 사용한다. [EC2 콘솔 생성 안내](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-launch-instance-wizard.html)
2. 인스턴스에 `AmazonSSMManagedInstanceCore` 권한을 가진 EC2용 인스턴스 프로파일을 연결한다. 시연 인스턴스가 `Running`이고 상태 검사를 통과하면 EC2 콘솔에서 **연결 → Session Manager**로 셸을 연다. 시연 PC의 AWS 사용자에게는 대상 인스턴스와 `AWS-StartPortForwardingSession` 문서에 대한 `ssm:StartSession` 권한을 부여한다. 시연 PC에서 `Online`을 직접 조회하려면 사용자 정책에 `ssm:DescribeInstanceInformation`도 별도로 허용한다. 이 조회 작업의 정책 문에는 `Resource: "*"`를 사용한다. [SSM 인스턴스 권한](https://docs.aws.amazon.com/systems-manager/latest/userguide/setup-instance-permissions.html) · [Session Manager 사용자 정책 예시](https://docs.aws.amazon.com/systems-manager/latest/userguide/getting-started-restrict-access-quickstart.html)
3. 시연 PC에 AWS CLI v2와 Session Manager 플러그인을 준비한다. 시연 인스턴스가 속한 개인 계정용 프로파일을 사용한다. 예를 들어 브라우저 인증을 사용하는 경우 `aws login --profile capstone-personal --region ap-northeast-2`로 연결한다. [AWS CLI 로그인 안내](https://docs.aws.amazon.com/cli/latest/reference/login/) · [Session Manager 플러그인 설치](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html)

콘솔에서 수동 생성한 Amazon Linux 2023 호스트에서는 SSM 셸에서 다음 명령으로 Docker Engine과 Git을 설치한다. Docker가 이미 설치된 호스트에서는 서비스와 버전을 확인한다. [Amazon Linux Docker 설치](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/install-docker.html)

```bash
sudo cloud-init status --wait
sudo dnf install -y docker git
sudo systemctl enable --now docker
sudo systemctl is-active docker
sudo docker info --format '{{.ServerVersion}}'
```

아래 명령으로 Compose와 이미지 빌드에 사용하는 Buildx 플러그인을 확인한다. 플러그인이 없으면 공식 안내에 따라 설치한 뒤 재확인한다. 아래 배포 명령은 `sudo docker compose`를 사용하므로 수동 설치 시 플러그인을 `/usr/local/lib/docker/cli-plugins`에 둔다. [Docker Compose 수동 설치 안내](https://docs.docker.com/compose/install/linux/#install-the-plugin-manually) · [Docker Buildx 설치 안내](https://github.com/docker/buildx#installing)

```bash
sudo docker compose version
sudo docker compose up --help | grep -F -- '--wait-timeout'
sudo docker buildx version
```

## 2. 실행할 버전과 환경 준비

SSM 셸에서 승인된 읽기 권한으로 저장소를 `~/capstone-demo/repo`에 준비한다. 배포와 이전 버전 복귀에 같은 Compose 프로젝트 이름을 사용한다. 시연마다 배포 커밋 SHA, 환경 설정 이름, `sudo docker version`과 `sudo docker compose version`의 버전을 기록한다.

```sh
deploy_root="$HOME/capstone-demo"
repo="$deploy_root/repo"
umask 077
mkdir -p "$deploy_root/releases"

git -C "$repo" fetch origin main
printf '배포할 승인된 main 커밋 SHA: '
read -r release
release_id=$(git -C "$repo" rev-parse --verify "${release}^{commit}")
git -C "$repo" merge-base --is-ancestor "$release_id" origin/main
```

커밋 확인이 성공하면 아래를 실행한다. 같은 SHA의 릴리스 디렉터리를 이미 준비했다면 해당 디렉터리를 재사용한다.

```sh
release_dir="$deploy_root/releases/$release_id"
if [ ! -d "$release_dir" ]; then
  git -C "$repo" worktree add --detach "$release_dir" "$release_id"
fi
```

환경 파일은 Git 저장소 밖의 `env/<릴리스 SHA>/<설정 이름>.env`에 보관한다. 먼저 기본 연결과 터치 주문을 확인한다. 같은 SHA에서 DB나 음성 설정을 변경할 때는 `touch`, `db-voice`처럼 다른 이름을 선택해서 이전에 검증한 설정을 보존한다. 개인 EC2에서 팀의 Supabase 또는 OpenAI를 사용하는 데 팀이 동의한 경우에 DB·음성 설정을 추가한다.

```bash
printf '배포할 환경 설정 이름: '
read -r config_name
umask 077
mkdir -p "$deploy_root/env/$release_id"
demo_env="$deploy_root/env/$release_id/$config_name.env"
touch "$demo_env"
chmod 600 "$demo_env"
```

해당 파일에 승인된 비밀 저장소의 값을 호스트에서 입력한다. 팀과 공유하는 실행 기록에는 설정 이름과 활성화 여부만 남긴다.

| 시연 범위 | 환경변수 |
| --- | --- |
| 기본 연결 및 터치 주문 | `OPENAI_API_KEY=`, `JEV_API_KEY=`, `JEV_STAGES=off`, `VOICE_EXECUTE_TOOLS=false`, `DATABASE_URL=` |
| DB 저장 및 재시작 검증 | 검증용 프로젝트의 `kiosk_backend` 전용 TLS 연결 문자열을 `DATABASE_URL`에 설정한다. 사전에 마이그레이션과 상품 시드 상태를 확인한다. [DB 설정](../../db/README.md) |
| 실제 음성 주문까지 시연 | 팀의 `OPENAI_API_KEY`를 서버에 주입하고 `VOICE_EXECUTE_TOOLS=true`를 설정한다. 시연 PC 브라우저에서 마이크 권한을 허용한다. [백엔드 음성 설정](../../backend/README.md) |
| 서버 음성 안내까지 시연 | 위 음성 설정에 더해 `VOICE_SPEECH_ENABLED=true`를 설정한다(선택: `OPENAI_TTS_MODEL`, `OPENAI_TTS_VOICE`, `OPENAI_TTS_TIMEOUT_SECONDS`). 꺼져 있거나 합성에 실패하면 화면은 브라우저 음성으로 읽는다. [서버 음성 안내](../../docs/Voice-MCP-Implementation.md#서버-음성-안내-2026-12-03) |

## 3. 배포 및 SSM 접속

릴리스별 이미지 태그를 만드는 Compose 파일을 EC2의 저장소 밖에 둔다. `dc`는 실행 셸의 환경변수가 선택한 환경 파일의 값을 덮어쓰지 않도록 필요한 변수만 넘긴다. 같은 SHA의 이미지 세 개를 이미 빌드했다면 `dc build`를 생략한다. 이전 이미지, 릴리스 디렉터리와 검증한 환경 파일은 다음 배포가 검증될 때까지 보관한다. [Compose 환경변수 우선순위](https://docs.docker.com/compose/how-tos/environment-variables/variable-interpolation/)

```sh
cat > "$deploy_root/release-images.yml" <<'YAML'
services:
  frontend:
    image: capstone-demo-frontend:${RELEASE_ID:?set RELEASE_ID}
  backend:
    image: capstone-demo-backend:${RELEASE_ID:?set RELEASE_ID}
  ai-engine:
    image: capstone-demo-ai-engine:${RELEASE_ID:?set RELEASE_ID}
YAML

dc() {
  sudo env -i HOME=/root PATH=/usr/local/bin:/usr/bin:/bin \
    RELEASE_ID="$release_id" docker compose -p capstone-demo \
    --env-file "$demo_env" -f "$release_dir/docker-compose.yml" \
    -f "$deploy_root/release-images.yml" "$@"
}

dc config --quiet
dc build
dc up -d --no-build --pull never --wait --wait-timeout 180
dc ps
curl -fsS http://127.0.0.1:8080/backend/health
```

각 명령의 성공을 확인하고 다음 명령으로 진행한다. 설정 유효성만 확인할 때는 `config --quiet`를 사용한다. 시작 실패 시 `dc ps`, `dc logs --tail=80 backend frontend ai-engine`으로 원인을 확인하고, 공유하는 로그에서는 인증정보와 세션 식별자를 가린다. [Compose config](https://docs.docker.com/reference/cli/docker/compose/config/) · [Compose up](https://docs.docker.com/reference/cli/docker/compose/up/)

시연 PC의 별도 PowerShell에서 AWS CLI 프로파일을 고른다. 첫 명령의 계정 ID를 EC2 콘솔의 계정 ID와 대조한다. 두 계정이 같고 `Online`이 출력되면 포트 포워딩을 연다.

```powershell
$awsProfile = Read-Host '시연용 개인 AWS CLI 프로파일 이름'
aws sts get-caller-identity --profile $awsProfile --region ap-northeast-2 --query Account --output text
$instanceId = Read-Host '위 계정과 서울 리전을 확인한 시연 EC2 인스턴스 ID'
aws ssm describe-instance-information --profile $awsProfile --region ap-northeast-2 `
  --filters "Key=InstanceIds,Values=$instanceId" --query 'InstanceInformationList[0].PingStatus' --output text
```

상태 조회 권한이 없어 `AccessDenied`가 나오면, 조회 권한이 있는 운영자가 같은 계정의 서울 리전 **Systems Manager → Fleet Manager → Managed nodes**에서 해당 인스턴스 ID가 `Online`인지 확인한다. `Online`이 확인되면 포트 포워딩 권한이 있는 시연 PC에서 다음 명령을 실행한다. [Fleet Manager 상태 확인](https://docs.aws.amazon.com/systems-manager/latest/userguide/fleet-manager-troubleshooting-managed-nodes.html)

터널을 연 PowerShell 창을 유지하고 브라우저에서 `http://127.0.0.1:18080/`을 사용한다.

```powershell
aws ssm start-session --profile $awsProfile --region ap-northeast-2 `
  --target $instanceId --document-name AWS-StartPortForwardingSession `
  --parameters 'portNumber=8080,localPortNumber=18080'
```

## 4. 시연 검증

서울 리전 선택, EC2 생성, SSM 접속, 앱 실행은 각각 확인한다. 실제 EC2 검증 기록은 서울 인스턴스의 SSM `Online`, 호스트에서의 `/backend/health`, 시연 PC 터널에서의 `/backend/health`를 확인한 뒤 작성한다. 시연 PC에서 실제 접속 확인을 해도 G10에서 브라우저·네트워크·마이크를 별도로 검증한다. 아래는 주문 시연의 확인 범위다.

1. 시연 PC에서 `/backend/health` 응답의 `status=ok`, `service=backend`를 확인한다. 같은 터널에서 저장소의 `backend/`를 작업 위치로 두고 아래 검사를 실행한다. `PASS`와 종료 코드 0은 프록시 경유, 내부 AI 연결, 세션 발급, 특징 전송이 성공했음을 뜻한다. [연결 검사 설명](../../backend/DEPLOYMENT_READINESS.md#연결-스모크-검사)

   ```powershell
   python -m app.modules.connectivity.smoke --base-url http://127.0.0.1:18080/backend
   ```

   서버 음성 안내를 켠 검증에서는 같은 터널에서 아래 요청이 `200`과 `audio/mpeg`를 돌려주는지 확인한다. `503`의 `speech_disabled`는 `VOICE_SPEECH_ENABLED=true` 또는 `OPENAI_API_KEY`가 backend 컨테이너에 닿지 않은 것이다.

   ```powershell
   $api = 'http://127.0.0.1:18080/backend/api/v1'
   $sessionId = (Invoke-RestMethod -Method Post -Uri "$api/sessions").session_id
   $speech = Invoke-WebRequest -Method Post -Uri "$api/sessions/$sessionId/voice/speech" `
       -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes('{"text":"주문하시겠어요?"}'))
   "$($speech.StatusCode) $($speech.Headers['Content-Type']) $($speech.RawContentLength)"
   ```

2. 브라우저에서 상품 목록을 열고 테스트 세션으로 상품 1개를 담아 모의 주문을 확정한다. 화면에 모의 주문번호가 표시되고 새 주문 시작 시 빈 장바구니가 보이면 통과다. 음성 실행을 켠 검증에서는 실제 마이크로 장바구니 반영을 확인한 뒤 화면에서 모의 주문을 확정한다.
3. DB 모드에서는 브라우저 주문과 별개인 테스트 세션으로 아래 API 검사를 실행한다. PowerShell은 같은 창을 유지해 원래 주문의 세션·본문·키를 재사용한다. 해당 키와 응답 본문은 시연 기록에 복사하지 않는다. [주문 API 계약](../../contract/frontend-backend.openapi.yaml)

   ```powershell
   $api = 'http://127.0.0.1:18080/backend/api/v1'
   $sessionId = (Invoke-RestMethod -Method Post -Uri "$api/sessions").session_id
   $session = "$api/sessions/$sessionId"
   $cart = Invoke-RestMethod -Uri "$session/cart"
   $cartBody = @{
       product_id = 'americano'
       temperature = 'iced'
       quantity = 1
       expected_version = $cart.version
   } | ConvertTo-Json -Compress
   $cart = Invoke-RestMethod -Method Post -Uri "$session/cart/items" `
       -Headers @{ 'Idempotency-Key' = [guid]::NewGuid().ToString() } `
       -ContentType 'application/json' -Body $cartBody
   $orderHeaders = @{ 'Idempotency-Key' = [guid]::NewGuid().ToString() }
   $orderBody = @{ expected_version = $cart.version } | ConvertTo-Json -Compress
   $orderResponse = Invoke-WebRequest -UseBasicParsing -Method Post -Uri "$session/orders" `
       -Headers $orderHeaders -ContentType 'application/json' -Body $orderBody
   $order = $orderResponse.Content | ConvertFrom-Json
   if ($orderResponse.StatusCode -ne 201 -or $order.status -ne 'simulated' -or
       !$order.order_id -or !$order.order_number) {
       throw '모의 주문 결과 확인 실패'
   }
   ```

4. EC2의 SSM 셸에서 `dc restart backend` 후 `dc up -d --no-build --pull never --wait --wait-timeout 180`을 실행한다. 새 연결 검사에서 `PASS`를 확인한 뒤, 앞의 PowerShell 창에서 같은 주문 요청을 다시 보낸다. Python으로 전체 JSON의 필드와 값을 대조한다. 객체의 키 순서는 무시하고 품목 배열의 순서는 유지한다. JSON은 한글 내용이 보존되도록 UTF-8로 인코딩해 표준 입력으로 넘기며 응답 본문은 출력하지 않는다.

   ```powershell
   $replayedResponse = Invoke-WebRequest -UseBasicParsing -Method Post -Uri "$session/orders" `
       -Headers $orderHeaders -ContentType 'application/json' -Body $orderBody
   if ($replayedResponse.StatusCode -ne $orderResponse.StatusCode) {
       throw '재시작 후 주문 응답의 HTTP 상태가 달라졌습니다.'
   }
   @($orderResponse.Content, $replayedResponse.Content) | ForEach-Object {
       [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($_))
   } | python -c 'import base64,json,sys; a,b=(json.loads(base64.b64decode(line)) for line in sys.stdin); sys.exit(int(json.dumps(a,sort_keys=True)!=json.dumps(b,sort_keys=True)))'
   if ($LASTEXITCODE -ne 0) {
       throw '재시작 후 이전 주문 응답 재전송 실패'
   }
   'PASS: 재시작 후 동일 주문 결과'
   ```

   DB 검증 담당자는 해당 테스트 세션의 주문 행이 한 건인지도 확인한다. 검증 기록에는 배포 SHA, 서울 리전, 저장 모드, SSM·호스트·터널 연결 결과, 터치·음성·재전송 결과와 미실행 항목을 남긴다. 아래 링크는 이전 개발 PC에서의 검증 기록이다. [DB 검증 기록](../../docs/DB-Voice-Order-Integration-Verification-2026-11-16.md)

## 5. 이전 버전으로 복귀

배포 뒤 연결이나 주문 검증에 실패하면 시연을 멈추고 마지막으로 검증한 SHA와 환경 설정 이름을 함께 확인한다. 복귀할 환경 파일이 없다면 해당 버전의 승인된 설정을 비밀 저장소에서 먼저 복원한다. 이전 릴리스가 사용할 DB의 스키마와 상품 시드도 확인한다. 스키마가 호환되지 않으면 별도 DB 복구 판단을 따른다. [백업·복구 절차](../../db/BACKUP_RESTORE.md)

배포에 사용한 SSM 셸에서 아래를 실행한다. 새 셸에서는 2절의 `deploy_root`와 3절의 `dc` 함수를 먼저 설정한다.

```sh
printf '복귀할 마지막 검증 릴리스의 전체 SHA: '
read -r release_id
printf '해당 릴리스에서 검증한 환경 설정 이름: '
read -r config_name
release_dir="$deploy_root/releases/$release_id"
demo_env="$deploy_root/env/$release_id/$config_name.env"
if [ ! -f "$demo_env" ] || [ ! -r "$demo_env" ]; then
  printf '이전 환경 파일을 복원한 뒤 다시 실행하세요.\n' >&2
  false
else
  sudo docker image inspect \
    "capstone-demo-frontend:$release_id" "capstone-demo-backend:$release_id" \
    "capstone-demo-ai-engine:$release_id" --format '{{.Id}}' &&
    dc config --quiet &&
    dc up -d --no-build --pull never --wait --wait-timeout 180 &&
    dc ps
fi
```

복귀 후 같은 터널에서 연결 검사와 새 세션의 모의 주문을 다시 확인한다. 첫 배포에 실패해 검증된 이전 이미지가 없으면 시연을 중단하고 실패 원인을 확인한다.

시연이 끝나면 포트 포워딩을 닫고 다음 검증까지 서버를 보관할지 정한다. EC2를 중지해도 보관하는 EBS 볼륨에는 비용이 발생할 수 있다. [EC2 중지 시 요금 안내](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/how-ec2-instance-stop-start-works.html)
