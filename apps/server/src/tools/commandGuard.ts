import { ToolDenial } from "./gateway.js";

/**
 * Static command guard — the first line of defense BEFORE any approval:
 * categorically dangerous commands are refused even under an allow policy.
 * (QwenPaw Tool Guard pattern; runs inside the tool so denials hit the audit trail.)
 */
export const COMMAND_GUARD: { re: RegExp; why: string }[] = [
  { re: /\bsudo\b/i, why: "sudo 권한 상승" },
  { re: /\brm\b[^|;&]*\s-\w*[rf]\w*\s+(\/|~)/, why: "루트/홈 재귀 삭제 (rm -rf / 또는 ~)" },
  { re: /\brm\s+\/\s/, why: "루트 삭제" },
  { re: /\bmkfs(\.|\b)/, why: "파일시스템 포맷" },
  { re: /\bdd\b[^|;&]*of=\/dev\//, why: "블록 장치 직접 쓰기 (dd of=/dev)" },
  { re: /(curl|wget)[^|;&]*\|\s*(ba)?sh(\s|$)/, why: "다운로드 즉시 셸 실행 (curl|sh)" },
  { re: /\bchmod\s+-R\s+777\s+\//, why: "루트 전체 권한 개방" },
  { re: /:\(\)\s*\{\s*:\|:&\s*\};:/ , why: "포크 폭탄" },
  { re: /\b(shutdown|reboot|halt)\b/, why: "시스템 종료/재부팅" },
  { re: />\s*\/dev\/sd[a-z]/, why: "블록 장치 덮어쓰기" },
];

export function guardCommand(command: string): void {
  for (const g of COMMAND_GUARD) {
    if (g.re.test(command)) throw new ToolDenial(`command guard 차단: ${g.why}`);
  }
}
