import { useState } from "react";
import { api } from "../../api";
import type { Bootstrap } from "../../types";

export function CredentialSection({ boot, refresh }: { boot: Bootstrap; refresh: () => void }): JSX.Element {
  const [values, setValues] = useState<Record<string, string>>({});
  return (
    <>
      <h2>음성 & 외부 서비스 키</h2>
      <p className="muted">
        ElevenLabs/OpenAI/Cartesia/Fish 키로 음성 합성(TTS)과 받아쓰기(Whisper)를, Composio/Pipedream 키로 앱 연동을 켭니다. 브라우저 음성은 키가 없어도 동작합니다.
      </p>
      {boot.credentials.map((c) => (
        <div key={c.key} className="card row">
          <div>
            <code>{c.key}</code> {c.present ? <span className="badge ok">저장됨</span> : <span className="badge off">없음</span>}
          </div>
          <div className="row">
            <input
              type="password"
              placeholder="새 값"
              value={values[c.key] ?? ""}
              onChange={(e) => setValues((v) => ({ ...v, [c.key]: e.target.value }))}
            />
            <button
              className="btn primary"
              disabled={!(values[c.key] ?? "").trim()}
              onClick={async () => {
                await api.putCredential(c.key, values[c.key]);
                setValues((v) => ({ ...v, [c.key]: "" }));
                refresh();
              }}
            >
              저장
            </button>
            {c.present && (
              <button className="btn danger" onClick={async () => { await api.putCredential(c.key, ""); refresh(); }}>
                삭제
              </button>
            )}
          </div>
        </div>
      ))}
      <p className="muted small">
        음성 제공자 선택은 각 봇 만들기/편집에서 합니다 (browser / elevenlabs / openai / cartesia / fish).
      </p>
    </>
  );
}
