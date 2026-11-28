/**
 * What the Python tool tells a model about the interpreter it runs on.
 *
 * The description used to promise "data analysis" and say nothing about packages. A real model
 * (qwen2.5:14b) read that as pandas, found it missing, and spent the whole turn trying to install
 * it — Jupyter's `!pip install`, then subprocess + pip, then the terminal: 14 calls, all failing,
 * and the turn ended with no answer (measured 2026-11-28). The only thing it was told was "read
 * the traceback and fix the code". A model does not guess its way out of that: it is told what is
 * here, and what to do when something is not.
 *
 * No imports: the sentences are unit-tested on their own.
 */

/** Packages a bot is likely to reach for. Only the ones importable here are ever named to a model. */
export const COMMON_PACKAGES = ["pandas", "numpy", "matplotlib", "openpyxl", "scipy", "requests", "bs4", "yaml", "PIL"];

/** What is known about the interpreter; `packages` is null when it could not be asked. */
export interface PythonEnv {
  version: string | null;
  packages: string[] | null;
}

const STDLIB = "csv, json, statistics, collections, re, datetime, math";
const NO_INSTALL = "패키지 설치는 지원하지 않으니 pip을 다시 실행하지 마세요.";

function alternatives(env: PythonEnv): string {
  const here = env.packages?.length ? `설치된 패키지(${env.packages.join(", ")})나 ` : "";
  return `${here}표준 라이브러리(${STDLIB})로 같은 일을 하세요.`;
}

/** The tool description's account of the interpreter: what is here, and that nothing gets installed. */
export function describeEnv(env: PythonEnv): string {
  const here = env.packages === null ? "확인할 수 없음" : env.packages.length ? env.packages.join(", ") : "없음";
  return (
    `이 환경의 Python${env.version ? ` ${env.version}` : ""}에 설치된 자주 쓰는 패키지: ${here}. `
    + `목록에 없는 패키지는 없다고 보고, 설치 대신 표준 라이브러리(${STDLIB})로 해결하세요. `
    + "!로 시작하는 셸 명령(!pip install 등)은 SyntaxError가 납니다."
  );
}

/** What to say in place of "read the traceback" when the failure is one the tool can name. */
export function pythonHint(code: string, stderr: string, env: PythonEnv): string | undefined {
  if (/^\s*!\s*\S/m.test(code)) {
    return "`!`로 시작하는 줄은 셸 명령이라 Python에서는 실행되지 않습니다. " + NO_INSTALL + " " + alternatives(env);
  }
  const missing = /No module named '([\w.]+)'/.exec(stderr);
  if (missing) return `'${missing[1]}' 모듈은 이 Python에 없습니다. ` + NO_INSTALL + " " + alternatives(env);
  if (/\bpip\d?\b/.test(code)) return NO_INSTALL + " " + alternatives(env);
  // The model writes a Markdown string with \n in it, the tool call turns that into a real line
  // break, and the literal is left open. To the model its own code looks right, so it sends the
  // same code again: twelve times, until the turn ran out (measured).
  if (/SyntaxError: unterminated string literal/.test(stderr)) {
    return "문자열이 그 줄에서 끝나지 않았습니다. 도구로 보낸 코드에서 `\\n`은 실제 줄바꿈이 됩니다. 문자열 안의 줄바꿈은 `\\\\n`으로 쓰거나, 여러 줄 글은 삼중 따옴표(\"\"\"…\"\"\")로 감싸세요.";
  }
  return undefined;
}
