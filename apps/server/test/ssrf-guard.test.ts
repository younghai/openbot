import http from "node:http";
import { describe, expect, it } from "vitest";
import { assertPublicHttpUrl, assertPublicHttpUrlAsync, isPublicAddress } from "../src/tools/gateway.js";
import { fetchPublic } from "../src/tools/browserTools.js";

describe("DNS and IPv4/IPv6 SSRF guard", () => {
  it("distinguishes public and private/special IPv4 and IPv6 addresses", () => {
    expect(isPublicAddress("93.184.216.34")).toBe(true);
    expect(isPublicAddress("1.1.1.1")).toBe(true);
    expect(isPublicAddress("2606:4700:4700::1111")).toBe(true);

    for (const priv of [
      "127.0.0.1",
      "10.0.0.1",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "224.0.0.1",
      "::1",
      "fc00::1",
      "fe80::1",
      "2001:db8::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:a9fe:a9fe",
    ]) {
      expect(isPublicAddress(priv), priv).toBe(false);
    }
  });

  it("blocks embedded credentials, local suffixes, and private IP literals", () => {
    expect(() => assertPublicHttpUrl("https://user:pass@example.com/")).toThrow(/credentials/i);
    expect(() => assertPublicHttpUrl("http://sub.localhost/test")).toThrow(/blocked/i);
    expect(() => assertPublicHttpUrl("http://printer.local/")).toThrow(/blocked/i);
    expect(() => assertPublicHttpUrl("http://[::ffff:127.0.0.1]/")).toThrow(/blocked/i);
    expect(() => assertPublicHttpUrl("http://169.254.169.254/latest/meta-data/")).toThrow(/blocked/i);
    expect(() => assertPublicHttpUrl("http://100.64.0.1/")).toThrow(/blocked/i);
  });

  it("blocks public hostnames that resolve via DNS to private addresses", async () => {
    await expect(
      assertPublicHttpUrlAsync("https://rebind.example.com/data", async () => [{ address: "169.254.169.254" }])
    ).rejects.toThrow(/resolves to a private/);

    await expect(
      assertPublicHttpUrlAsync("https://dual.example.com/", async () => [
        { address: "93.184.216.34" },
        { address: "127.0.0.1" },
      ])
    ).rejects.toThrow(/resolves to a private/);

    const ok = await assertPublicHttpUrlAsync("https://example.com/ok", async () => [{ address: "93.184.216.34" }]);
    expect(ok.href).toBe("https://example.com/ok");
  });

  it("blocks HTTP 302 redirects pointing at private/metadata addresses", async () => {
    const srv = http.createServer((_req, res) => {
      res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
      res.end();
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    const prevAllow = process.env.OPENBOT_SSRF_ALLOW_HOSTS;
    process.env.OPENBOT_SSRF_ALLOW_HOSTS = `127.0.0.1:${port}`;
    try {
      await expect(fetchPublic(`http://127.0.0.1:${port}/hop`)).rejects.toThrow(/blocked/i);
    } finally {
      if (prevAllow === undefined) delete process.env.OPENBOT_SSRF_ALLOW_HOSTS;
      else process.env.OPENBOT_SSRF_ALLOW_HOSTS = prevAllow;
      srv.close();
    }
  });
});
