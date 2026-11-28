import { describe, it, expect } from "vitest";
import { originAllowed } from "../src/origin.js";

// 회귀: 브라우저는 다른 사이트 페이지가 "읽는" 것은 막지만 "보내는" 것은 막지 않는다. 토큰 없는 로컬
// 인스턴스에서 다른 사이트가 REST로 봇을 만들 수 있었고(201), WebSocket은 아예 같은 출처 규칙이 없어서
// 외부 출처 연결이 열리고 모든 이벤트를 읽었다(측정).
describe("originAllowed", () => {
  const host = "127.0.0.1:8940";

  it("lets a request with no Origin through — curl, scripts, the desktop shell", () => {
    expect(originAllowed({ host })).toBe(true);
    expect(originAllowed({ origin: "", host, fetchSite: "cross-site" })).toBe(true);
  });

  describe("when the browser says where the request comes from (Sec-Fetch-Site)", () => {
    it("trusts its own page", () => {
      expect(originAllowed({ origin: "http://localhost:5188", host: "localhost:8940", fetchSite: "same-origin" })).toBe(true);
      expect(originAllowed({ origin: "https://bots.example.com", host: "127.0.0.1:8940", fetchSite: "same-origin" })).toBe(true);
      expect(originAllowed({ origin: "http://127.0.0.1:8940", host, fetchSite: "none" })).toBe(true);
    });
    it("refuses what it calls another site, even when the Host happens to match", () => {
      expect(originAllowed({ origin: "https://evil.example", host: "evil.example", fetchSite: "cross-site" })).toBe(false);
    });
    it("refuses another port on the same machine: another page is another page", () => {
      expect(originAllowed({ origin: "http://localhost:3000", host: "localhost:3000", fetchSite: "same-site" })).toBe(false);
    });
    it("still admits an origin the operator named", () => {
      expect(originAllowed({ origin: "https://ui.example.com", host, fetchSite: "cross-site" }, "https://ui.example.com")).toBe(true);
    });
  });

  describe("without that header (older Safari, a script that sends an Origin)", () => {
    it("lets the page's own origin through, whatever letter case and trailing slash", () => {
      expect(originAllowed({ origin: "http://127.0.0.1:8940", host })).toBe(true);
      expect(originAllowed({ origin: "HTTP://127.0.0.1:8940/", host })).toBe(true);
      expect(originAllowed({ origin: "http://localhost:5188", host: "localhost:5188" })).toBe(true);
    });
    it("admits the same host under https: behind a proxy that terminates TLS that is the page's own origin, and the server cannot tell", () => {
      expect(originAllowed({ origin: "https://127.0.0.1:8940", host })).toBe(true);
      expect(originAllowed({ origin: "https://bots.example.com", host: "bots.example.com" })).toBe(true);
    });
    it("refuses another site, and the same host on another port", () => {
      expect(originAllowed({ origin: "https://evil.example", host })).toBe(false);
      expect(originAllowed({ origin: "http://127.0.0.1:9999", host })).toBe(false);
      expect(originAllowed({ origin: "http://127.0.0.1", host: "127.0.0.1:8940" })).toBe(false);
    });
    it("refuses an opaque origin and something that is not an origin", () => {
      expect(originAllowed({ origin: "null", host })).toBe(false);
      expect(originAllowed({ origin: "not a url", host })).toBe(false);
    });
    it("refuses when the Host is missing, so nothing can match by accident", () => {
      expect(originAllowed({ origin: "http://127.0.0.1:8940" })).toBe(false);
    });
    it("admits the origins named in the list, and only those", () => {
      expect(originAllowed({ origin: "https://ui.example.com/", host }, "https://ui.example.com, https://other.example")).toBe(true);
      expect(originAllowed({ origin: "https://other.example", host }, "https://ui.example.com ,https://other.example")).toBe(true);
      expect(originAllowed({ origin: "https://third.example", host }, "https://ui.example.com")).toBe(false);
      expect(originAllowed({ origin: "https://evil.example", host }, "")).toBe(false);
    });
  });
});
