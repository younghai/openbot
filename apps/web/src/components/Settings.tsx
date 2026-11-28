import type { Bootstrap } from "../types";
import { TeamSection } from "./TeamSection";
import { SkillProposalsSection } from "./settings/SkillProposalsSection";
import { ProviderSection } from "./settings/ProviderSection";
import { ModelPullSection } from "./settings/ModelPullSection";
import { PromptLibrarySection } from "./settings/PromptLibrarySection";
import { CredentialSection } from "./settings/CredentialSection";
export function Settings({ boot, refresh, onMakeBot }: { boot: Bootstrap; refresh: () => void; onMakeBot?: () => void }): JSX.Element {
  return (
    <div className="page">
      {/* The wizard's "건너뛰고 먼저 설정 보기" lands here with no bot. The page then offered no way
          to make one — the next step was a button in another column. */}
      {boot.bots.length === 0 && onMakeBot && (
        <div className="card next-step">
          <div>
            <strong>모델을 정했으면 이제 첫 봇을 만듭니다.</strong>
            <div className="muted small">모델 없이도 만들 수 있습니다 — 흉내낸 답을 내다가, 모델을 연결하면 진짜로 답합니다.</div>
          </div>
          <button className="btn primary" onClick={onMakeBot}>봇 만들기 →</button>
        </div>
      )}
      <ProviderSection boot={boot} refresh={refresh} />
      <ModelPullSection refresh={refresh} />
      <PromptLibrarySection refresh={refresh} />
      <CredentialSection boot={boot} refresh={refresh} />
      <h2>스킬 라이브러리</h2>
      <p className="muted">
        SKILL.md 폴더 기반 스킬입니다. <code>data/skills/&lt;이름&gt;/SKILL.md</code>에 넣으면 봇이 <code>skills.read</code>로 읽습니다.
      </p>
      {boot.skills.map((s) => (
        <div key={s.name} className="card row">
          <div>
            <code>{s.name}</code>
            <div className="muted small">{s.description}</div>
          </div>
        </div>
      ))}
      <SkillProposalsSection refresh={refresh} />
      <TeamSection boot={boot} refresh={refresh} />
    </div>
  );
}
