import { describe, it, expect } from "vitest";
import { COMMON_PACKAGES, describeEnv, pythonHint, type PythonEnv } from "../src/tools/pythonHints.js";

// 회귀: 실제 모델(qwen2.5:14b)이 pandas를 찾다가 실패하고, "traceback을 읽고 수정하세요"라는 안내만 받은
// 채 12회 동안 pip 설치만 시도했다(측정 2026-11-28). 도구는 여기에 무엇이 있는지, 없으면 뭘 해야 하는지 말해야 한다.
describe("the Python tool's account of its environment", () => {
  const mac: PythonEnv = { version: "3.14.7", packages: ["numpy", "PIL"] };

  it("names what is installed, and that the rest is not installed and cannot be", () => {
    const text = describeEnv(mac);
    expect(text).toContain("Python 3.14.7");
    expect(text).toContain("numpy, PIL");
    expect(text).toContain("설치 대신 표준 라이브러리");
    expect(text).toMatch(/csv/);
    expect(text).toContain("!pip install");
    for (const name of COMMON_PACKAGES.filter((p) => !mac.packages!.includes(p))) expect(text).not.toContain(`${name},`);
  });

  it("says so when nothing of the usual list is there, and when it could not be asked", () => {
    expect(describeEnv({ version: null, packages: [] })).toContain("자주 쓰는 패키지: 없음");
    expect(describeEnv({ version: null, packages: null })).toContain("자주 쓰는 패키지: 확인할 수 없음");
    expect(describeEnv({ version: null, packages: null })).not.toMatch(/Python \d/);
  });
});

describe("pythonHint", () => {
  const mac: PythonEnv = { version: "3.14.7", packages: ["numpy"] };
  const traceback = (last: string): string => `Traceback (most recent call last):\n  File "<openbot>", line 1, in <module>\n${last}`;

  it("a module that is not here is named, installing is ruled out, and the way forward is given", () => {
    const hint = pythonHint("import pandas as pd", traceback("ModuleNotFoundError: No module named 'pandas'"), mac);
    expect(hint).toContain("'pandas' 모듈은 이 Python에 없습니다");
    expect(hint).toContain("pip을 다시 실행하지 마세요");
    expect(hint).toContain("설치된 패키지(numpy)");
    expect(hint).toMatch(/표준 라이브러리\(csv/);
  });

  it("keeps the dotted name a model actually asked for", () => {
    expect(pythonHint("import os.pathx", traceback("ModuleNotFoundError: No module named 'os.pathx'"), mac)).toContain("'os.pathx'");
  });

  it("Jupyter's !pip is explained as a shell command, not left as a SyntaxError to reread", () => {
    const hint = pythonHint("!pip install pandas -q\nimport pandas", "SyntaxError: invalid syntax", mac);
    expect(hint).toContain("셸 명령");
    expect(hint).toContain("pip을 다시 실행하지 마세요");
  });

  it("a pip run through subprocess is told the same", () => {
    const code = "import subprocess\nsubprocess.check_call([sys.executable, '-m', 'pip', 'install', 'pandas'])";
    expect(pythonHint(code, "error: externally-managed-environment", mac)).toContain("패키지 설치는 지원하지 않으니");
  });

  // 회귀: 모델이 마크다운 문자열에 \n을 썼는데 도구 호출이 그것을 실제 줄바꿈으로 바꿔 문자열이 열린 채로
  // 남았다. 모델 눈에는 제 코드가 맞아 보여 똑같은 코드를 12번 다시 보냈다(측정).
  it("a string left open by a line break is explained, with the two ways out", () => {
    const stderr = '  File "<unknown>", line 6\n    headers = \'| Month | Total Sales |\n              ^\nSyntaxError: unterminated string literal (detected at line 6)';
    const hint = pythonHint("headers = '| Month | Total Sales |\n'\n", stderr, mac)!;
    expect(hint).toContain("실제 줄바꿈");
    expect(hint).toContain("`\\\\n`");
    expect(hint).toContain('삼중 따옴표("""…""")');
  });

  it("any other failure is left to the tool's own wording", () => {
    expect(pythonHint("1 / 0", traceback("ZeroDivisionError: division by zero"), mac)).toBeUndefined();
    expect(pythonHint("x = [1][5]", traceback("IndexError: list index out of range"), mac)).toBeUndefined();
  });

  it("does not promise a package list it does not have", () => {
    const hint = pythonHint("import pandas", traceback("ModuleNotFoundError: No module named 'pandas'"), { version: null, packages: null })!;
    expect(hint).not.toContain("설치된 패키지");
    expect(hint).toContain("표준 라이브러리");
  });
});
