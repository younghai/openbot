# VPS 배포 가이드 — 상시 대기 (Always-On)

OpenBot은 로컬 퍼스트가 기본이지만, 단일 사용자 VPS에 배포하면 노트북이 잠들어도 봇이 24/7 작동합니다. Telegram·Discord·Slack 채널로 원격 접속하세요.

> ⚠️ **인증 없이 공개하지 마세요.** OpenBot은 `OPENBOT_HOST=0.0.0.0` 등 비루프백 주소에 바인딩할 때 `OPENBOT_AUTH_TOKEN`이 없으면 기동을 거부합니다. 가능하면 `OPENBOT_BIND_IP=127.0.0.1`로 두고 앞에 Caddy·nginx HTTPS 리버스 프록시를 두세요.

## 1. VPS 준비 (Ubuntu 22.04+, 1GB RAM)

```bash
ssh root@your-vps
apt update && apt upgrade -y
curl -fsSL https://get.docker.com | sh
```

## 2. OpenBot 배포

```bash
git clone <your-repo> openbot && cd openbot
cp .env.example .env

# 접근 토큰과 암호화 키 생성 (.env에 기록)
sed -i "s|^OPENBOT_AUTH_TOKEN=.*|OPENBOT_AUTH_TOKEN=$(openssl rand -hex 24)|" .env
echo "OPENBOT_SECRET=$(openssl rand -hex 32)" >> .env

# 리버스 프록시 없이 직접 IP로 열어야 한다면(비권장) OPENBOT_BIND_IP=0.0.0.0 으로 변경
# Caddy를 같은 서버에 둔다면 기본값 OPENBOT_BIND_IP=127.0.0.1 유지 + OPENBOT_TRUST_PROXY=1

docker compose up -d --build
# Playwright 브라우저 자동화까지 컨테이너에 포함하려면:
# INSTALL_PLAYWRIGHT=1 docker compose up -d --build
```

접근 토큰을 설정하면 모든 `/api/*` 요청(`/api/health` 제외)은 `Authorization: Bearer <토큰>`을 요구하고, WebSocket과 미디어/파일 뷰어만 `?token=` 쿼리 폴백을 허용합니다. 연속 인증 실패 시 IP당 속도 제한(429)이 걸립니다.

루틴의 cron은 서버 시간대로 돌아갑니다. 컨테이너의 기본 시간대는 `Asia/Seoul`이고 `.env`의 `TZ`로 바꿉니다. 루틴 화면 위쪽에 지금 적용되는 시간대가 적혀 있습니다.

아래 명령에서 토큰을 편하게 쓰려면 셸에 불러 두세요:

```bash
set -a && source .env && set +a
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

데이터는 Docker 볼륨 `openbot-data`(`/data`)에 저장됩니다. API의 `POST /api/backup`은 `openbot.db`만 스냅샷으로 저장하므로, 다른 서버로 옮길 때는 암호화 키(`.secret` 또는 `OPENBOT_SECRET`)와 워크스페이스까지 묶어 보관하세요.

```bash
# 빠른 DB 스냅샷 (API)
curl -fsS -X POST http://127.0.0.1:8940/api/backup \
  -H "Authorization: Bearer ${OPENBOT_AUTH_TOKEN}"

# 전체 복원 가능한 아카이브 생성 (로컬/호스트 데이터 디렉터리 기준)
pnpm backup -- --data-dir ./data --out ./openbot-backup.tar.gz

# 복원 (서버 중지 후 실행, 무결성 검사 포함)
pnpm restore -- --archive ./openbot-backup.tar.gz --data-dir ./data --force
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

- [ ] `.env`에 `OPENBOT_AUTH_TOKEN` 설정 (비루프백 바인딩 시 필수)
- [ ] `OPENBOT_BIND_IP=127.0.0.1` + Caddy HTTPS 리버스 프록시 사용 (직접 노출 금지)
- [ ] `OPENBOT_SECRET`을 안전한 비밀번호 관리자에 별도 백업 (없으면 백업 DB의 자격증명 복호화 불가)
- [ ] Telegram `TELEGRAM_ALLOWED_USERS`, Discord `DISCORD_ALLOWED_GUILDS` 설정
- [ ] 정기적 백업 및 복원 검증 (`pnpm backup` / `pnpm restore`)
