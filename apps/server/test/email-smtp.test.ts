import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { smtpSendWithConfig } from "../src/channels/email.js";

let certDir = "";
let keyPem = "";
let certPem = "";

beforeAll(() => {
  certDir = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-smtp-cert-"));
  const keyPath = path.join(certDir, "key.pem");
  const certPath = path.join(certDir, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-keyout", keyPath, "-out", certPath,
      "-days", "1", "-subj", "/CN=127.0.0.1",
    ],
    { stdio: "pipe" }
  );
  keyPem = fs.readFileSync(keyPath, "utf8");
  certPem = fs.readFileSync(certPath, "utf8");
});

afterAll(() => {
  if (certDir) fs.rmSync(certDir, { recursive: true, force: true });
});

function handleSmtpLines(
  sock: net.Socket | tls.TLSSocket,
  opts: { allowStarttls?: boolean; rejectAuth?: boolean; onDone: (received: string) => void }
): void {
  let buf = "";
  let inData = false;
  let dataBuf = "";
  let authStep = 0;

  const onData = (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    for (;;) {
      const idx = buf.indexOf("\r\n");
      if (idx === -1) break;
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      if (inData) {
        if (line === ".") {
          inData = false;
          opts.onDone(dataBuf);
          sock.write("250 2.0.0 OK\r\n");
        } else {
          dataBuf += `${line}\n`;
        }
        continue;
      }
      if (authStep === 1) {
        authStep = 2;
        sock.write("334 UGFzc3dvcmQ6\r\n");
        continue;
      }
      if (authStep === 2) {
        authStep = 0;
        if (opts.rejectAuth) sock.write("535 5.7.8 Authentication failed\r\n");
        else sock.write("235 2.7.0 Authentication successful\r\n");
        continue;
      }
      if (line.startsWith("EHLO")) {
        if (opts.allowStarttls && !(sock instanceof tls.TLSSocket)) {
          sock.write("250-localhost\r\n250 STARTTLS\r\n");
        } else {
          sock.write("250-localhost\r\n250 AUTH LOGIN\r\n");
        }
      } else if (line === "STARTTLS") {
        sock.write("220 Ready to start TLS\r\n");
        sock.off("data", onData);
        const tlsSock = new tls.TLSSocket(sock, { isServer: true, key: keyPem, cert: certPem });
        handleSmtpLines(tlsSock, { ...opts, allowStarttls: false });
        return;
      } else if (line === "AUTH LOGIN") {
        authStep = 1;
        sock.write("334 VXNlcm5hbWU6\r\n");
      } else if (line.startsWith("MAIL FROM:") || line.startsWith("RCPT TO:")) {
        sock.write("250 OK\r\n");
      } else if (line === "DATA") {
        inData = true;
        sock.write("354 End data with <CR><LF>.<CR><LF>\r\n");
      } else if (line === "QUIT") {
        sock.write("221 Bye\r\n");
        sock.end();
      }
    }
  };
  sock.on("data", onData);
}

describe("SMTP TLS and STARTTLS client", () => {
  it("upgrades port 587 connection with STARTTLS and delivers mail", async () => {
    let delivered = "";
    const server = net.createServer((sock) => {
      sock.write("220 localhost ESMTP\r\n");
      handleSmtpLines(sock, { allowStarttls: true, onDone: (d) => { delivered = d; } });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as net.AddressInfo).port;
    try {
      const res = await smtpSendWithConfig(
        { host: "127.0.0.1", port, user: "bot@example.com", pass: "secret", rejectUnauthorized: false },
        "user@example.com",
        "Test STARTTLS",
        "Hello over STARTTLS"
      );
      expect(res).toEqual({ ok: true });
      expect(delivered).toContain("Subject: Test STARTTLS");
      expect(delivered).toContain("Hello over STARTTLS");
    } finally {
      server.close();
    }
  });

  it("delivers mail over implicit TLS (port 465 mode)", async () => {
    let delivered = "";
    const server = tls.createServer({ key: keyPem, cert: certPem }, (sock) => {
      sock.write("220 localhost ESMTP TLS\r\n");
      handleSmtpLines(sock, { onDone: (d) => { delivered = d; } });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as net.AddressInfo).port;
    try {
      const res = await smtpSendWithConfig(
        { host: "127.0.0.1", port, user: "bot@example.com", pass: "secret", implicitTls: true, rejectUnauthorized: false },
        "user@example.com",
        "Test Implicit TLS",
        "Hello over implicit TLS"
      );
      expect(res).toEqual({ ok: true });
      expect(delivered).toContain("Subject: Test Implicit TLS");
      expect(delivered).toContain("Hello over implicit TLS");
    } finally {
      server.close();
    }
  });

  it("refuses plaintext authentication when STARTTLS is not advertised and surfaces auth failure", async () => {
    const plainServer = net.createServer((sock) => {
      sock.write("220 localhost ESMTP\r\n");
      handleSmtpLines(sock, { allowStarttls: false, onDone: () => {} });
    });
    await new Promise<void>((r) => plainServer.listen(0, "127.0.0.1", r));
    const plainPort = (plainServer.address() as net.AddressInfo).port;

    const authFailServer = tls.createServer({ key: keyPem, cert: certPem }, (sock) => {
      sock.write("220 localhost ESMTP TLS\r\n");
      handleSmtpLines(sock, { rejectAuth: true, onDone: () => {} });
    });
    await new Promise<void>((r) => authFailServer.listen(0, "127.0.0.1", r));
    const failPort = (authFailServer.address() as net.AddressInfo).port;
    try {
      const r1 = await smtpSendWithConfig(
        { host: "127.0.0.1", port: plainPort, user: "a@b.com", pass: "p", rejectUnauthorized: false },
        "c@d.com", "Sub", "Body"
      );
      expect(r1.ok).toBe(false);
      expect(r1.error).toMatch(/STARTTLS/);

      const r2 = await smtpSendWithConfig(
        { host: "127.0.0.1", port: failPort, user: "a@b.com", pass: "bad", implicitTls: true, rejectUnauthorized: false },
        "c@d.com", "Sub", "Body"
      );
      expect(r2.ok).toBe(false);
      expect(r2.error).toMatch(/535/);
    } finally {
      plainServer.close();
      authFailServer.close();
    }
  });
});
