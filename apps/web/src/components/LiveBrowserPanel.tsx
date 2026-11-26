import React, { useEffect, useRef, useState } from "react";
import { subscribe, sendWs } from "../ws";
import { api } from "../api";

/**
 * 🖥️ 라이브 브라우저 패널 (CK Computer panel 패턴):
 * - 봇의 브라우저 화면을 WS로 스트리밍해 본다 (jpeg ~1.25fps)
 * - 제어권 이관 중(takeover)이면 클릭을 그대로 프록시하고, 반납 버튼이 생긴다
 * - 평소에는 보기만 가능 (봇에게 조작 요청은 채팅으로)
 *
 * 제어권 상태는 ChatView가 넘긴다. 이 패널은 제어권이 시작되어야 열리는데, 마운트된 뒤에야
 * 구독을 시작하므로 자기 힘으로는 이미 방송된 takeover.started를 받을 수 없다.
 */

const VIEW_W = 1280;
const VIEW_H = 800;

export function LiveBrowserPanel({
  computerId,
  botId,
  botName,
  takeoverActive,
  onClose,
}: {
  computerId: string;
  botId: string;
  botName: string;
  /** the person currently holds the browser (see computer.request_help) */
  takeoverActive: boolean;
  onClose: () => void;
}): JSX.Element {
  const [frame, setFrame] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const imgRef = useRef<HTMLImageElement | null>(null);

  useEffect(() => {
    sendWs({ type: "browser.watch", computerId, botId });
    return subscribe((event) => {
      if (event.type === "browser.frame" && event.computerId === computerId && event.botId === botId) setFrame(event.frame);
      else if (event.type === "browser.act.result" && !event.ok) setNote(event.error ?? "조작 실패");
    });
  }, [computerId, botId]);

  useEffect(() => () => sendWs({ type: "browser.unwatch" }), []);

  const sendCoords = (ev: React.MouseEvent<HTMLImageElement>): void => {
    const img = imgRef.current;
    if (!img) return;
    const rect = img.getBoundingClientRect();
    const x = Math.round(((ev.clientX - rect.left) / rect.width) * VIEW_W);
    const y = Math.round(((ev.clientY - rect.top) / rect.height) * VIEW_H);
    sendWs({ type: "browser.act", computerId, botId, action: { kind: "click", x, y } });
  };

  return (
    <div className="live-browser-panel">
      <div className="row" style={{ justifyContent: "space-between", padding: "4px 8px", borderBottom: "1px solid var(--border)" }}>
        <span className="small"><strong>🖥️ {botName}</strong> 라이브 브라우저 <span className="muted">{frame ? "· 연결됨" : "· 대기 중 (봇이 browser.open을 호출하면 시작)"}</span></span>
        <div className="row">
          {takeoverActive && (
            <button className="btn small primary" onClick={async () => {
              // through api.ts: with an access token set, a bare fetch was refused (401) and
              // "반납" did nothing — on exactly the deployments that need the token
              await api.browserRelease(computerId, botId);
              setNote("반납했습니다 — 봇이 이어서 진행합니다");
            }}>반납</button>
          )}
          <button className="btn small" onClick={onClose}>닫기</button>
        </div>
      </div>
      {(note || takeoverActive) && (
        <div className="small" style={{ padding: "4px 10px", color: takeoverActive ? "var(--warn, #fbbf24)" : "var(--muted)" }}>
          {takeoverActive ? "🙋 지금 화면을 직접 조작할 수 있습니다 — 필요한 단계를 마친 뒤 반납하세요" : note}
        </div>
      )}
      <div style={{ position: "relative", background: "#000", minHeight: 200, flex: 1, overflow: "hidden" }}>
        {frame
          ? <img ref={imgRef} src={frame} alt="live browser" style={{ width: "100%", display: "block", cursor: takeoverActive ? "crosshair" : "not-allowed" }} onClick={(e) => takeoverActive && sendCoords(e)} />
          : <div className="muted small" style={{ padding: 40, textAlign: "center" }}>봇이 브라우저를 열면 여기에 화면이 표시됩니다</div>}
        {!takeoverActive && frame && <div className="muted live-hint">보기 전용 — 로그인·CAPTCHA가 필요하면 봇에게 말하세요; 봇이 도움을 요청하면 직접 조작할 수 있습니다</div>}
      </div>
    </div>
  );
}
