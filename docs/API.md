# OpenBot API contract (server on :8787)

Base URL `/api`. All responses JSON unless noted. Postgres-free: node:sqlite at repo `data/openbot.db`.

## REST

- `GET /api/health` → `{ok, version}`
- `GET /api/bootstrap` → `{ bots, conversations, channelMembers, computers, providers, toolSources, routines, jobs, skills, credentials, computerProviderKinds }`
  - bot: `{id, name, emoji, persona, provider_id, computer_id, tts_provider, status: 'active'|'paused', created_at}`
  - conversation: `{id, kind: 'dm'|'channel', title, bot_id, created_at}`
  - channelMembers: `[{conversation_id, bot_id}]`
  - computer: `{id, name, kind:'team'|'private', provider:'local'|'docker'|'e2b'|'daytona'|'createos'|'boat', config, created_at, status:{available, detail}}`
  - provider: `{id, name, kind:'openai-compatible'|'anthropic'|'mock', base_url, model, is_default, hasKey}`
  - toolSource: `{id, name, kind:'mcp'|'openapi'|'composio'|'pipedream'|'treg', config, enabled, status, status_detail, tools: string[]}`
  - routine: `{id, bot_id, name, cron, prompt, enabled, last_run_at, failure_count}`
  - job: `{id, bot_id, conversation_id, prompt, source:'user'|'routine', status:'pending'|'running'|'done'|'cancelled'|'error', created_at}`
  - skills: `[{name, description}]`, credentials: `[{key, present}]`
- `POST /api/bots` `{name, emoji?, persona?, providerId?, computerId?, ttsProvider?}` → 201 `{id, conversationId}`
- `PATCH /api/bots/:id` `{name?, emoji?, persona?, providerId?, computerId?, ttsProvider?, status?}` (status 'paused' holds its queue)
- `DELETE /api/bots/:id`
- `GET /api/bots/:id/memories` → `[{id, bot_id, content, created_at}]`; `DELETE /api/memories/:id`
- `POST /api/conversations` `{kind:'dm', botId}` | `{kind:'channel', title, botIds:[]}` → `{id,...}`
- `GET /api/conversations/:id/messages` → `[{id, conversation_id, bot_id, role:'user'|'assistant'|'tool'|'system', content, tool_name, tool_args(json str), tool_result(json str), meta(json str), created_at}]`
- `POST /api/conversations/:id/messages` `{content}` → 202 `{jobId}`
- `GET /api/queue`; `POST /api/queue/:id/cancel` → `{ok}`
- `GET /api/audit?limit=&botId=` → `[{id, bot_id, conversation_id, tool, args, decision:'allow'|'deny'|'error', detail, created_at}]`
- `POST /api/computers` `{name, kind, provider, image?, apiUrl?, apiKey?}` → 201; `DELETE /api/computers/:id`; `POST /api/computers/:id/test` → `{available, detail}` (503 when unavailable)
- `GET /api/computer-providers` → `{local:{available,detail}, docker:{...}, e2b, daytona, createos, boat}`
- `POST /api/providers` `{name, kind:'openai-compatible'|'anthropic'|'mock', baseUrl?, apiKey?, model, isDefault?}`; `PATCH /api/providers/:id`; `DELETE /api/providers/:id`; `POST /api/providers/:id/test` → `{ok, model, reply}` | 502 `{ok:false, error}`
- `POST /api/tool-sources` `{name, kind, url?|specUrl?|spec?|baseUrl?|apiKey?|authType?|headerName?}` → `{id, status, detail, tools}`; `POST /api/tool-sources/:id/refresh`; `DELETE /api/tool-sources/:id`
- `POST /api/routines` `{botId, cron, prompt, name?}`; `PATCH /api/routines/:id` `{enabled?, prompt?}`; `DELETE /api/routines/:id`
- `GET /api/skills`
- `GET /api/settings` → `{credentials:[{key,present}]}`; `PUT /api/settings/credentials` `{key, value}` (value empty string deletes)
- `POST /api/voice/tts` `{text, provider:'elevenlabs'|'openai'|'cartesia'|'fish'|'browser', voice?}` → audio bytes | 400 `{error, fallback:'browser'}`
- `POST /api/voice/stt` multipart `file` → `{text}` | 400 `{error, hint}`
- `GET /api/media/<file>` → screenshot png (path comes from desktop.screenshot tool results, meta.attachments)

## WebSocket `/ws`

Client → server:
- `{type:'ping'}`
- `{type:'chat.send', conversationId, content}`

Server → client:
- `{type:'hello', version}`
- `{type:'pong'}`
- `{type:'chat.accepted', jobId, conversationId}`
- `{type:'chat.message', conversationId, botId, role:'user'|'assistant', content}` (persisted messages incl. other conversations — filter by conversationId)
- `{type:'delta', botId, conversationId, text, jobId}` (streaming deltas)
- `{type:'tool_start', botId, conversationId, tool, args, jobId}` / `{type:'tool_end', ..., result}`
- `{type:'chat.error', jobId, conversationId, error}`
- `{type:'queue.update', job:{...}}`

## Voice UI contract

- Dictation: browser Web Speech API (`webkitSpeechRecognition`, lang ko-KR default) — no key needed. Server STT only when OPENAI_API_KEY stored.
- Speak replies: `POST /api/voice/tts` with the bot's `tts_provider`; on HTTP 400 body `{fallback:'browser'}` → use `speechSynthesis`. Play returned audio via `<audio>` blob URL.
- Call mode: continuous loop — dictate → send → on final assistant message for that jobId → speak → listen again. Stop button exits.

## Model presets

- `GET /api/presets` — 모델 프리셋 목록 (데이터 레지스트리 `apps/server/src/presets.ts`).
- `GET /api/presets/:id/models` — 프리셋의 설치된 모델 목록. 현재 Ollama(`/api/tags` 프록시, capabilities 포함)만 자동 발견 지원.

OpenAI 호환 provider는 SSE 스트리밍으로 응답하며(비스트리밍 응답도 수용), tool_calls 델타 조각을 서버에서 조립합니다.

## Tool approvals

- `GET /api/approvals?status=pending|approved|denied|expired` — 승인 요청 목록 (최신 200건).
- `POST /api/approvals/:id/approve` / `POST /api/approvals/:id/deny` — 대기 중 요청 결정. 이미 결정된 요청은 409.
- `GET /api/tool-policies` — 도구별 allow/ask 정책 (`tool_policies` 테이블. 행이 없는 도구는 기본 'ask').
- WS 이벤트: `approval.requested {approval}` · `approval.decided {id, status}`.
- 미결 요청은 10분 후, 서버 재시작 시 만료(=거부) 처리된다. 부작용 도구 목록과 흐름은 README "도구 승인 큐" 참고.

## Tool source catalog + stdio MCP

- `GET /api/tool-catalog` — 원클릭 등록용 카탈로그(Context7·DeepWiki HTTP 키불필요, filesystem·fetch·memory·sequential-thinking stdio).
- `POST /api/tool-sources` 확장: `transport:"stdio"` + `command`/`args`/`env` 로 npx 방식 MCP 공식 서버를 로컬 자식프로세스로 실행한다(라인 구분 JSON-RPC, rpc 60초 타임아웃, 서버 종료 시 자식 정리). 기본 transport는 http(`url` 사용).

## Daily-use additions (2026-10-31)

- `GET /api/tool-policies/presets` — 정책 프리셋 목록 + 현재 매칭 프리셋(derive). `POST /api/tool-policies/presets/:id/apply` — safe | workshop | lock​ed 적용.
- `POST /api/media/attachments` — multipart `file` (이미지 전용, 최대 10MB). `{path,url,name,contentType}` 반환.
- `POST /api/conversations/:id/messages` 확장 — `attachments: [{path,name,contentType}]` (최대 4). 이미지는 멀티모달(image_url)로 공급자에게 전달됨.
- 신규 도구: `search.web {query}` (키 불필요, 읽기 전용 정책).
- WS 이벤트 추가: `thinking {botId, conversationId, chars}` — reasoning 누적 글자수.

## Work management + platform (2026-10-31 2차)

- Tasks: `POST /api/tasks` {title, detail?, assigneeBotId?, dueAt?} · `GET /api/tasks` · `PATCH /api/tasks/:id` {status? backlog|doing|review|done, assigneeBotId?, title?, detail?, dueAt?} · `DELETE /api/tasks/:id` · `POST /api/tasks/:id/run` — 담당 봇 큐로 작업 전달(봇은 `task.update` 도구로 상태 보고).
- `GET /api/search?q=` — 대화 메시지·봇·메모리·작업 통합 검색(LIKE).
- `GET /api/stats` — 봇별 메시지/도구호출/토큰/루틴/24h 잡 + 전체 요약.
- `POST /api/backup` — SQLite `VACUUM INTO` 백업(data/backups/, 최근 10개 유지).
- Notifications: `GET /api/notifications?unread=1` · `POST /api/notifications/read-all`. WS 이벤트 `task.updated`, `notification.new`. 모든 WS 이벤트에 `v:1` 스키마 버전.
- `GET /api/conversations/:id/messages?before=<created_at>&limit=` — 커서 페이지네이션(기본 최신 60건).
- 라우트는 `apps/server/src/routes/` 도메인별 7파일로 분할, mutation 입력은 zod 검증, 서버 onError가 예외를 로깅 후 500 반환.

## QwenPaw-inspired additions (2026-10-31 3차)

- Files: `GET /api/files?scope=memory|workspace&computerId=&path=` · `GET /api/files/content?...` (텍스트 JSON 또는 이미지 바이너리) · `PUT /api/files/content` — 워크스페이스/메모리 브라우저·편집(경로 이탈 400).
- Checkpoints: `GET /api/checkpoints` · `POST /api/checkpoints/:id/restore` (파괴적: 스냅샷 시점으로 교체) · `DELETE /api/checkpoints/:id`. 승인된 terminal.exec/fs.write 직전 자동 생성.
- `GET /api/search` 응답에 `memoryFiles: [{path, snippet}]` 추가 (data/memory 파일 색인).
- 신규 도구: `memory.read {path?}` · `memory.write {path, content}` (봇 전용 메모리 디렉터리 스코프). 정책 allow.
- 명령 가드: terminal.exec가 위험 패턴(sudo, rm -rf /, mkfs, dd of=/dev/, curl|sh, 포크폭탄, shutdown 등)을 ToolDenial로 차단 — 감사 decision=deny.
- Telegram: `TELEGRAM_BOT_TOKEN` 자격증명 저장 시 게이트웨이 자동 기동(getUpdates 롱폴, /start 바인딩, 승인 인라인 버튼 `tg:ap:<id>`/`tg:dn:<id>`).

## Native desktop computer-use (2026-11-01)

- 신규 도구: `desktop.list_apps {}` · `desktop.snapshot {app, windowId?, root?, skeleton?, waitFor?}` · `desktop.act {action, ref|combo|app, text?, waitFor?}` — agent-desktop(accessibility tree) 래핑. 정책: 관찰 allow / 조작 ask.
- 에러 계약: 도구 실패 메시지에 `[CODE · 재시도 안전/위험 — 제안]` 힌트(retryHint). STALE_REF/AMBIGUOUS_TARGET은 재스냅샷 안내 포함.
- 부팅 시 고아 running 잡 → `interrupted`로 표시하고 사람이 리뷰한 뒤 재시도하거나 무시한다(`GET /api/queue/interrupted`, 2026-12-03 참고).

## Security hardening (2026-11-04, deepseek-bot patterns)

- 인젝션 게이트: 외부 도구 결과에 `_contentBoundary` 상시, 지시문 패턴 시 `_injectionFlagged`·`_injectionWhy[]` 추가(모양 보존).
- `POST /api/conversations/:id/messages` 응답 확장: 스티어링 단어 처리 시 `{jobId: null, steered: "steered_stop"|"steered_usage"|"steered_mute"|"steered_unmute"}`. WS 이벤트 `chat.steered`.
- 로컬 터미널은 sandbox-exec denylist 하에 실행(해제 `OPENBOT_DISABLE_SANDBOX=1`). 텔레그램 `TELEGRAM_ALLOWED_USERS` 자격증명으로 사용자 제한.

## Stability & UX (2026-11-05~06)

- WS 이벤트 추가: `conversation.renamed {conversationId, title}` — 첫 교환 후 자동 제목.
- 컨텍스트 오버플로 복구: 모델 컨텍스트 초과 에러 시 강제 압축(50%) 후 1회 재시도. `OPENBOT_JOB_TIMEOUT_MS`(기본 30분) 와치독으로 조용한 hang 차단.
- 텔레그램: 3800자 초과 답변을 줄바꿈 경계에서 분할, `(n/m)` 순서 마커 부착.

## Team sharing + channel + caps (2026-11-08, OpenMausBot patterns)

- `GET /api/teams/export` — 전체 봇·채널·루틴을 Markdown(YAML frontmatter)으로. 시크릿 자동 제거.
- `POST /api/teams/import` — `{markdown, dryRun}`. dryRun=true면 preview만 반환. false면 봇/채널/루틴 생성.
- `POST /api/bots/:id/duplicate` — 봇 복제(페르소나·이모지·TTS, 대화는 새로).
- `GET /api/usage-caps` · `PUT /api/usage-caps/:botId` — 봇별 월간 토큰 상한(enabled 시 runAgent에서 거부).
- 채널: `instructions`(공유 지시문)·`responder_mode`(all/lead/auto) 컬럼. auto는 로컬 모델 분류 턴으로 최적 응답자 선택.

## Bot templates (2026-11-09)

- `GET /api/bot-templates` — 5종 목적별 프리셋 목록(뉴스·리서처·코딩·비서·분석).
- `POST /api/bot-templates/:id/create` `{name?}` — 봇+루틴+정책+첫 메시지를 한 번에 생성.

## Research tools (2026-11-09)

- `arxiv.search {query, maxResults?}` — arXiv Atom API. `{papers: [{source,id,title,authors,abstract,published,url,pdfUrl,categories}]}`. 정책 allow.
- `pubmed.search {query, maxResults?}` — NCBI E-utilities 2단계. `{papers: [{source,id,authors,published,url,journal,doi}]}`. 정책 allow.
- `research.report {researchQuestion, literature, hypothesis, experimentDesign, findings, conclusion, references?}` — 7섹션 Markdown을 워크스페이스 `research/`에 쓰고 FTS5 색인. 정책 ask.
- 모든 논문 결과에 인젝션 가드 적용(`arxiv.`·`pubmed.` 프리픽스).

## Found by running a real model (2026-11-28)

qwen2.5:14b(Ollama)를 일회용 인스턴스에 올려 위 경로들을 직접 돌린 뒤 바뀐 것들. 모의 모델로는 전부 초록이었다. 같은 점검은 `pnpm --filter @openbot/server test:real`.

**에이전트 루프**

- 도구 호출이 실패했고 그 턴에서 다시 성공하지 못한 채 최종 답이 나오면, 그 답은 화면에 스트리밍하지도 저장하지도 않고 모델에게 한 번 되물린다(임시 system 메시지, 기록에 남지 않음). 사용자가 검색·조회·출처를 부탁했는데 조회 도구 없이 답한 경우도 같다. 되물린 뒤의 답만 `chat.message`로 나가고 저장된다.
- 검색을 되물릴 때는 `search.web` 하나만 도구로 주고 `tool_choice: "required"`를 보낸다(실측: 도구 45개 그대로는 0/5, 하나만 놓으면 5/5 — 그런데 대화에 따라 하나만 놓아도 답만 내는 경우가 있었다). 그래도 답만 내면 루프가 **모델 대신 검색을 실행**한다: 검색어는 먼저 사람의 말에서 주제를 읽어 정하고(`agent/lookupQuery.ts`), 모델에게 도구 없이 검색어 한 줄을 부탁해 쓸 만한 모양일 때만 그것을 쓴다. `search.web`은 보통 호출과 같은 게이트·감사·기록으로 부른다(대화 기록에는 `meta.source: "lookup"`인 도구 호출 턴으로 남는다). `tool_choice`를 모르는 서버가 400을 돌려주면 빼고 다시 보낸다. Anthropic provider는 `{type: "any"}`로 바꾼다.
- 스트림을 읽으면서 답변의 끝부분이 같은 블록을 연속 3회 이상, 합계 400자 이상 되풀이하면 호출을 끊는다(`agent/repetition.ts`; 대시 줄·표 구분선처럼 글자 2종짜리 반복은 제외). 캡처: 차트를 base64 인라인 이미지로 쓰다 같은 64자가 4,389 프레임 나왔고 180초 뒤 타임아웃 — 이제 약 25초에 `모델이 같은 글자를 반복 출력해서 이 응답을 끊었습니다`로 끝난다. 시스템 프롬프트에 인라인 이미지를 쓰지 말라는 한 문장도 들어 갔다.
- 실패한 채 남은 도구가 있는 상태에서 턴이 끝나면, 모델이 마지막에 뭐라 했든 답변 끝에 `⚠️ 이 턴은 도구 … 없이 끝났습니다 — 그 도구는 끝내 성공하지 못했고…`를 붙인다. 되물림을 한 번 받은 뒤 모델이 "코드를 다시 작성하겠습니다"만 남기고 턴을 끝낸 일이 있었다(실측).
- 모델 서버가 5xx로 답하면(실측: Ollama의 러너가 요청 도중 죽음 — `llama-server process has terminated: signal: killed`) 같은 요청을 2초 뒤 한 번만 다시 보낸다. 이미 스트리밍된 글은 입력 중 말풍선에서 겹쳐 보이다가 턴이 끝나면 저장된 답으로 대체된다.
- 모델이 쓴 검색어 앞에 도구 이름이 붙어 있으면(`search.web Model Context Protocol`) 떼고 쓴다.
- 모델 응답에 글도 도구 호출도 없으면 한 번 더 부르고, 그래도 비면 `"모델이 아무 내용 없이 응답했습니다…"`를 저장한다(`meta.error: "empty model response"`). 전엔 빈 assistant 행이 저장됐다.
- 도구 호출 12회 한도에 걸리면 `"도구를 12번 넘게 호출해 이 턴은 여기서 멈췄습니다…"`를 저장한다(`meta.error: "max tool iterations"`). 전엔 빈 행이었다.
- 시스템 프롬프트의 지침에 "도구가 돌려준 것만 보고하라, 실패하면 실패라고 말하라, 출처는 검색 결과에 있는 것만 써라"가 들어 갔다.

**도구가 모델에게 말하는 것**

- `python.exec`의 설명에 그 기계의 Python 버전과 설치된 자주 쓰는 패키지가 적힌다(등록 때 한 번 확인). 결과의 `hint`는 경우를 가려 말한다: 모듈 없음(→ pip 금지, 표준 라이브러리·설치된 패키지로), 코드 안의 pip, `!`로 시작하는 셸 명령, `unterminated string literal`(→ `\n`은 실제 줄바꿈이 된다, 삼중 따옴표를 써라).
- OpenAI 호환 provider의 스트림 요청에 `stream_options: {include_usage: true}`가 들어 간다. 없으면 Ollama가 사용량을 주지 않아 매 호출의 usage가 `{}`였고 `used_30d`가 0이었다.
- `search.web` 결과의 `source`: `duckduckgo` | `google-news` | `wikipedia`. DuckDuckGo가 비었고 질의가 뉴스형(`news`·`뉴스`·`속보`·`출처`…)이면 Google 뉴스 RSS(`https://news.google.com/rss/search`)가 답한다. Wikipedia는 첫 결과의 제목이 질의를 담을 때까지 끝에서 한 단어씩 덜어내며 다시 묻고(최대 4회 더), 찾은 문서를 제목 일치도로 재순위한다.

**채널 게이트웨이**

- Discord: HELLO(op 10)를 받은 뒤에 한 번만 IDENTIFY한다. op 9(Invalid Session)에는 그 연결을 닫고 닫힘 핸들러로 **한 번** 다시 연결한다. `DISCORD_ALLOWED_GUILDS`가 메시지와 버튼 누름에 적용된다(비어 있으면 모든 서버).
- Slack: `SLACK_BOT_TOKEN`만 있으면 된다(`SLACK_APP_TOKEN`은 더 필요하지 않다). `conversations.list`(60분마다)로 봇이 들어간 채널을 읽고 한 라운드(3초)에 한 채널씩 `conversations.history`를 폴링한다. 처음 본 채널은 그 시각 이후의 메시지만 읽는다. 승인 공지에 버튼이 없다 — 폴링으로는 누름이 전달되지 않으므로 OpenBot 화면에서 결정한다.
- 이 둘은 자격증명 없이 가짜 소켓·가짜 API에 맞춘 유닛 테스트(`test/channels-gateway.test.ts`)로만 검증했다.

**유닛 테스트와 사람의 데이터**

- 유닛 테스트는 `apps/server/test/setup.ts`가 파일마다 임시 데이터 디렉터리를 준다. vitest 아래에서 `OPENBOT_DATA_DIR`이 없으면 `config.ts`는 저장소의 `data/`로 떨어지지 않고 실패한다. 전엔 `knowledge.test.ts`가 가져오는 순간 DB를 열어 `pnpm test:unit`마다 그 DB에서 그날의 스키마 문장이 실행됐다.

**데스크톱 셸**

- 셸이 서버를 띄울 때 `OPENBOT_EXIT_WITH_PARENT=1`을 주고 서버의 stdin으로 파이프를 하나 붙잡는다. 그 환경 변수가 있으면 서버는 stdin이 닫히는 즉시 종료한다 — 셸이 죽으면(강제 종료 포함) 서버도 약 1초 뒤 끝난다. 변수가 없으면(평소 기동) 아무 일도 없다.

## Deployment hardening (2026-12-03)

**중단된 작업**

- 서버가 죽거나 재시작할 때 돌고 있던 잡은 `error`가 아니라 `interrupted`가 된다. 대화 화면은 그 잡의 카드를 보여 주고, 사람이 이미 수행된 작업을 확인한 뒤 결정한다.
- `GET /api/queue/interrupted` → `[{ job, actions }]` (최근 20개). `actions`는 그 잡 이후의 감사 로그 최대 25줄이라, 무엇이 이미 실행됐는지가 거기 있다.
- `POST /api/queue/:id/retry` → `202 { ok, retriedFrom, job }`. 같은 프롬프트로 새 잡을 넣고 원래 잡은 `retried`가 된다. 봇이나 대화가 이미 지워졌으면 `409`.
- `POST /api/queue/:id/dismiss` → `{ ok }`. 다시 돌리지 않고 `cancelled`로 끝낸다.
- 봇을 지우면 그 봇의 `pending`·`running`·`interrupted` 잡도 지워진다. 봇이 없는 `pending` 잡은 큐에 남지 않고 `error`로 끝난다.

**파일 저장 충돌**

- `PUT /api/files/content`에 `expectedMtimeMs`를 보내면, 그 사이에 파일이 바뀌었을 때 저장하지 않고 `409 { ok: false, conflict: true, currentMtimeMs }`를 돌려준다. `force: true`면 덮어쓴다. 파일 화면은 열 때 받은 `mtimeMs`를 보내므로, 봇이 방금 쓴 파일을 사람의 오래된 초안이 덮어쓰지 않는다.

**접근 토큰 파일**

- `OPENBOT_AUTH_TOKEN_FILE`이 가리키는 파일에서 토큰을 읽는다. `OPENBOT_AUTH_TOKEN`이 있으면 그쪽이 먼저다. `docker-compose.yml`은 `/data/.auth-token`을 쓴다.

**명령 격리**

- 봇이 실행하는 터미널 명령과 파이썬 세션은 Linux Landlock, macOS Seatbelt으로 가둔다. `GET /api/computer-providers`의 `local.detail`에 `read-confined: Landlock ABI <n>` 또는 `read-confined: sandbox-exec, one profile per workspace`로 적힌다. 아무것도 적혀 있지 않으면 그 호스트에는 격리가 없다. `OPENBOT_REQUIRE_SANDBOX=1`일 때(이미지의 기본값) 그 호스트에서는 명령이 실행되지 않고, `local.detail`에 그렇게 적힌다.

**루틴의 시간대**

- `GET /api/bootstrap`에 `timezone`(서버가 쓰는 IANA 이름)이 있다. 루틴 화면이 이 값을 보여 준다. `GET /api/health`의 `version`은 이미지 빌드 때 주입된 `OPENBOT_VERSION`이다.

**Parallel Search MCP**

- `OPENBOT_SEARCH_PROVIDER=parallel`이거나 `PARALLEL_API_KEY`가 있으면 `search.web`이 먼저 `https://search.parallel.ai/mcp`에 묻는다. 키 없이도 가벼운 계층으로 쓸 수 있다. 그 경우 검색어는 Parallel로 전송되며 결과의 `source`는 `parallel`이다. Parallel이 비었거나 실패하면 DuckDuckGo·Google 뉴스·Wikipedia 순서로 대체한다.
