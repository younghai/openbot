# VPS 배포 가이드 — 상시 대기 (Always-On)

OpenBot은 로컬 퍼스트가 기본이지만, 단일 사용자 VPS에 배포하면 노트북이 잠들어도 봇이 24/7 작동합니다. Telegram·Discord·Slack 채널로 원격 접속하세요.

> ⚠️ **인증 없이 공개하지 마세요.** OpenBot은 `OPENBOT_HOST=0.0.0.0` 등 비루프백 주소에 바인딩할 때 접근 토큰(`OPENBOT_AUTH_TOKEN` 변수 또는 `OPENBOT_AUTH_TOKEN_FILE`이 가리키는 파일)이 없으면 기동을 거부합니다. 가능하면 `OPENBOT_BIND_IP=127.0.0.1`로 두고 앞에 Caddy·nginx HTTPS 리버스 프록시를 두세요.

## 1. VPS 준비 (Ubuntu 22.04+, 1GB RAM)

```bash
ssh root@your-vps
apt update && apt upgrade -y
curl -fsSL https://get.docker.com | sh
```

## 2. OpenBot 배포

```bash
git clone https://github.com/younghai/openbot.git && cd openbot
cp .env.example .env

# 1) 접근 토큰을 데이터 볼륨 안에 만듭니다. 한 번만 실행하면 되고, 다시 실행하면 같은 토큰을 보여 줍니다.
docker compose run --rm --entrypoint node openbot -e 'const fs=require("fs"),p="/data/.auth-token";if(!fs.existsSync(p))fs.writeFileSync(p,require("crypto").randomBytes(24).toString("hex")+"\n",{mode:0o600});console.log("access token:",fs.readFileSync(p,"utf8").trim())'

# 2) 기동 (이미지를 서버에서 빌드합니다)
docker compose up -d --build

# Playwright 브라우저 자동화까지 컨테이너에 포함하려면:
# INSTALL_PLAYWRIGHT=1 docker compose up -d --build

# 리버스 프록시 없이 직접 IP로 열어야 한다면(비권장) OPENBOT_BIND_IP=0.0.0.0 으로 변경
# Caddy를 같은 서버에 둔다면 기본값 OPENBOT_BIND_IP=127.0.0.1 유지 + OPENBOT_TRUST_PROXY=1
```

토큰은 볼륨 안의 `/data/.auth-token`에만 있습니다. compose가 `OPENBOT_AUTH_TOKEN_FILE=/data/.auth-token`을 서버에 넘기고, 서버는 그 파일에서 토큰을 읽습니다. 환경 변수에 토큰이 없으니 `docker inspect`와 프로세스 환경, 봇이 실행하는 명령 어디에서도 보이지 않습니다. 출력된 값을 비밀번호 관리자에 보관하세요. 브라우저에서 처음 열 때 묻는 값입니다.

변수로 두고 싶다면 `.env`에 `OPENBOT_AUTH_TOKEN=`을 둡니다. 이쪽이 우선하지만 권장하지 않습니다. `docker inspect`에 평문으로 보입니다.

접근 토큰이 있으면 모든 `/api/*` 요청(`/api/health` 제외)은 `Authorization: Bearer <토큰>`을 요구하고, WebSocket과 미디어/파일 뷰어만 `?token=` 쿼리 폴백을 허용합니다. 연속 인증 실패 시 IP당 속도 제한(429)이 걸립니다.

### 봇이 실행하는 명령은 어디까지 읽을 수 있나

터미널 명령과 파이썬 세션은 Linux Landlock(macOS에서는 Seatbelt)으로 가둡니다. 명령은 시스템 경로(`/usr`, `/etc` 등)를 읽고 실행할 수 있고, 자기 워크스페이스와 `/tmp`에 쓸 수 있습니다. 그 밖은 커널이 막습니다. `/data/.secret`(자격증명 암호화 키), `openbot.db`, 백업, 접근 토큰 파일, 다른 프로세스의 환경(`/proc/<pid>/environ`)은 열 수 없고, 데이터 디렉터리 안에는 쓸 수도 없습니다. 봇이 무엇을 실행해도 풀리지 않습니다. 링크를 만들어 옮겨 읽기, 상위 폴더 이름을 바꿔 읽기, 격리 래퍼보다 먼저 실행될 코드 심기, 서버에 `SIGUSR1`을 보내 디버거 열기 모두 CI에서 닫혀 있는지 확인합니다.

**커널은 6.12 이상(ABI 6)을 꺼두세요.** 그 아래에서도 파일은 막히지만 시그널은 막히지 않아, 명령이 서버를 멈출 수 있습니다. 6.2 미만(ABI 3)에서는 데이터 디렉터리의 파일을 비우는(`truncate`) 것도 막히지 않습니다. ABI 6부터는 명령이 자기가 띄운 자식 프로세스에게만 시그널을 보낼 수 있습니다. 그래서 봇은 앞선 명령에서 뒤로 띄워 둔 프로세스를 끌 수 없고, 뒤에서 돌 작업은 같은 명령 안에서 끝내야 합니다.

적용됐는지는 `GET /api/computer-providers`의 `local.detail`에 `read-confined: Landlock ABI N`이 보이는지로 확인합니다. 이미지는 `OPENBOT_REQUIRE_SANDBOX=1`을 기본으로 둡니다: 무언가로든 명령을 가둘 수 없는 호스트에서는 명령을 실행하지 않습니다. `OPENBOT_DISABLE_SANDBOX=1`은 끄는 스위치입니다.

컨테이너는 root가 아닌 `node` 사용자로 돌고, `/app`(서버 코드와 격리 래퍼)는 root 소유로 남습니다. 리눅스 역량을 전부 내려놓았으며(`cap_drop: ALL`), setuid 승격을 막았습니다(`no-new-privileges`). 로그는 10MB 파일 세 개로 돌립니다. 메모리 한도를 두려면 `.env`에 `OPENBOT_MEMORY_LIMIT=2g`를 둡니다.

막지 못하는 것의 목록은 [SECURITY.md](../SECURITY.md)의 Known limits에 있습니다.

### 미리 빌드된 이미지

`v*` 태그를 푸시하면 `.github/workflows/release.yml`이 `ghcr.io/younghai/openbot:<태그>`와 `:latest`를 amd64·arm64로 올립니다. 올라간 이미지를 쓰려면 `.env`에 `OPENBOT_IMAGE`를 두고 `docker compose pull && docker compose up -d`를 실행합니다.

루틴의 cron은 서버 시간대로 돌아갑니다. 컨테이너의 기본 시간대는 `Asia/Seoul`이고 `.env`의 `TZ`로 바꿉니다. 루틴 화면 위쪽에 지금 적용되는 시간대가 적혀 있습니다.

아래 명령에서 토큰을 편하게 쓰려면 셸에 불러 두세요:

```bash
export OPENBOT_AUTH_TOKEN=$(docker compose exec openbot cat /data/.auth-token)
```

## 3. 채널 연결

채널 토큰은 환경 변수가 아니라 암호화된 SQLite 자격증명 저장소(`PUT /api/settings/credentials` 또는 웹 설정 화면)에 저장합니다. Telegram·Discord·Slack 토큰을 저장하면 서버를 재시작하지 않아도 게이트웨이가 바로 시작됩니다.

### Telegram
```bash
# @BotFather에서 토큰 발급 후
curl -fsS -X PUT http://127.0.0.1:8940/api/settings/credentials \
  -H "Authorization: Bearer ${OPENBOT_AUTH_TOKEN}" \
  -H 'content-type: application/json' \
  -d '{"key":"TELEGRAM_BOT_TOKEN","value":"<토큰>"}'

# 사용자 허용목록 (권장: 자신의 Telegram 숫자 ID)
curl -fsS -X PUT http://127.0.0.1:8940/api/settings/credentials \
  -H "Authorization: Bearer ${OPENBOT_AUTH_TOKEN}" \
  -H 'content-type: application/json' \
  -d '{"key":"TELEGRAM_ALLOWED_USERS","value":"<내 ID>"}'
```

### Discord
```bash
# Discord Developer Portal → Bot → Token
curl -fsS -X PUT http://127.0.0.1:8940/api/settings/credentials \
  -H "Authorization: Bearer ${OPENBOT_AUTH_TOKEN}" \
  -H 'content-type: application/json' \
  -d '{"key":"DISCORD_BOT_TOKEN","value":"<봇 토큰>"}'

# 서버 허용목록 (권장: 쉼표로 구분된 Guild ID)
curl -fsS -X PUT http://127.0.0.1:8940/api/settings/credentials \
  -H "Authorization: Bearer ${OPENBOT_AUTH_TOKEN}" \
  -H 'content-type: application/json' \
  -d '{"key":"DISCORD_ALLOWED_GUILDS","value":"<길드 ID>"}'
```

### Slack
Slack 게이트웨이는 채널 폴링 방식이므로 `SLACK_BOT_TOKEN` 하나만 필요합니다(`SLACK_APP_TOKEN`은 사용하지 않습니다).

```bash
# Slack App → OAuth & Permissions → Bot Token (xoxb-...)
curl -fsS -X PUT http://127.0.0.1:8940/api/settings/credentials \
  -H "Authorization: Bearer ${OPENBOT_AUTH_TOKEN}" \
  -H 'content-type: application/json' \
  -d '{"key":"SLACK_BOT_TOKEN","value":"xoxb-..."}'
```

## 4. 모델 연결

### 클라우드 API (권장: VPS에는 로컬 모델이 무겁다)
```bash
curl -fsS -X POST http://127.0.0.1:8940/api/providers \
  -H "Authorization: Bearer ${OPENBOT_AUTH_TOKEN}" \
  -H 'content-type: application/json' \
  -d '{"name":"openai","kind":"openai-compatible","baseUrl":"https://api.openai.com/v1","apiKey":"sk-...","model":"gpt-4o-mini","isDefault":true}'
```

### 로컬 모델 (VPS에 Ollama 설치)
```bash
docker run -d --name ollama --network openbot_default -p 127.0.0.1:11434:11434 ollama/ollama
docker exec ollama ollama pull qwen3.5:4b
curl -fsS -X POST http://127.0.0.1:8940/api/providers \
  -H "Authorization: Bearer ${OPENBOT_AUTH_TOKEN}" \
  -H 'content-type: application/json' \
  -d '{"name":"ollama","kind":"openai-compatible","baseUrl":"http://ollama:11434/v1","model":"qwen3.5:4b","isDefault":true}'
```

## 5. HTTPS (권장: Caddy 리버스 프록시)

`.env`에서 `OPENBOT_BIND_IP=127.0.0.1`과 `OPENBOT_TRUST_PROXY=1`을 유지하고, 호스트에 Caddy를 설치해 앞단에 둡니다.

```caddyfile
bots.example.com {
  reverse_proxy 127.0.0.1:8940
}
```

## 6. 백업과 복원

데이터는 Docker 볼륨 `openbot-data`(`/data`)에 저장됩니다. API의 `POST /api/backup`은 `openbot.db`만 스냅샷으로 저장합니다. 서버를 옮기거나 처음부터 다시 세울 때는 전체 아카이브를 쓰세요. 데이터베이스 스냅샷, 암호화 키 `.secret`, 워크스페이스·스킬·메모리·미디어·지식 원문, `mcp-memory.json`이 함께 들어갑니다.

```bash
# 전체 아카이브를 볼륨 안 /data/backups/에 만듭니다. 서버는 켠 채로 가능합니다.
docker compose run --rm backup

# 서버 밖으로 복사합니다. 서버 안에만 있는 백업은 백업이 아닙니다.
docker compose exec openbot ls /data/backups
docker compose cp openbot:/data/backups/openbot-full-<시각>.tar.gz .

# 복원: 서버를 멈추고, 같은 서비스로 restore 스크립트를 돌리고, 다시 켭니다.
docker compose stop openbot
docker compose run --rm backup scripts/restore.mjs --archive /data/backups/openbot-full-<시각>.tar.gz --data-dir /data --force
docker compose start openbot
```

다른 서버로 옮겼다면 아카이브를 그 서버의 볼륨에 넣고 같은 복원 명령을 쓰면 됩니다. `docker compose cp ./openbot-full-<시각>.tar.gz openbot:/data/backups/`는 서버가 꺼져 있어도 됩니다. 접근 토큰은 아카이브에 들어가지 않으므로 2단계의 명령으로 새로 만듭니다.

아카이브에서 빠지는 것은 접근 토큰, 실행 전 체크포인트, 브라우저 프로필(쿠키 저장소라 민감하고 크고, 브라우저가 켜져 있으면 찢어집니다), 이전 백업입니다. `.secret`도 빼려면 `docker compose run --rm backup scripts/backup.mjs --data-dir /data --no-secret`으로 만들고 키를 따로 보관하세요.

매일 새벽 3시에 만들고 30일이 지난 아카이브를 지우는 호스트 crontab 예시입니다:

```cron
0 3 * * * cd /opt/openbot && docker compose run --rm backup >/dev/null && docker compose exec -T openbot find /data/backups -name 'openbot-full-*.tar.gz' -mtime +30 -delete
```

## 7. 로컬 상시 대기 (macOS, VPS 없이)

먼저 프로덕션 빌드를 만든 뒤(`pnpm build`), `launchd`가 컴파일된 `node dist/index.js`를 실행하게 설정합니다.

```bash
# 방법 1: caffeinate (절전 방지)
caffeinate -d -i -s &

# 방법 2: launchd 서비스 (백그라운드 상시)
cat > ~/Library/LaunchAgents/com.openbot.server.plist << 'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.openbot.server</string>
  <key>ProgramArguments</key><array>
    <string>/opt/homebrew/bin/node</string>
    <string>dist/index.js</string>
  </array>
  <key>WorkingDirectory</key><string>/Users/YOU/Downloads/openbot/apps/server</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict></plist>
EOF
launchctl load ~/Library/LaunchAgents/com.openbot.server.plist
```

## 보안 체크리스트

- [ ] 접근 토큰을 볼륨 안에 만들었습니다 (2단계). 비밀번호 관리자에 보관
- [ ] `OPENBOT_BIND_IP=127.0.0.1` + Caddy HTTPS 리버스 프록시 사용 (직접 노출 금지)
- [ ] 전체 아카이브를 서버 밖에 보관. `.secret`이 들어 있으니 아카이브가 곧 자격증명 열쇠입니다
- [ ] `GET /api/computer-providers`의 로컬 컴퓨터 항목에 `read-confined: Landlock`이 보이는지 확인
- [ ] Telegram `TELEGRAM_ALLOWED_USERS`, Discord `DISCORD_ALLOWED_GUILDS` 설정
- [ ] 백업에서 한 번은 복원해 봄
