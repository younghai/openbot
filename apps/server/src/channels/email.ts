/**
 * Email channel (Cue pattern): bots can send email.
 * SMTP only. Reading mail is not implemented, so no IMAP_* credential is offered
 * (Settings used to show four IMAP fields that nothing read). Credentials in the vault:
 * SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS.
 */
import net from "node:net";
import tls from "node:tls";
import { credentialFor } from "../voice.js";
import { registerTool, ToolDenial } from "../tools/gateway.js";

export interface SmtpConfig {
  host: string;
  port: number;
  user: string;
  pass: string;
  implicitTls?: boolean;
  rejectUnauthorized?: boolean;
}

function smtpConfig(): SmtpConfig | null {
  const host = credentialFor("SMTP_HOST");
  const port = Number(credentialFor("SMTP_PORT") ?? 587);
  const user = credentialFor("SMTP_USER");
  const pass = credentialFor("SMTP_PASS");
  if (!host || !user || !pass) return null;
  return { host, port, user, pass, rejectUnauthorized: true };
}

function createLineReader(socket: net.Socket | tls.TLSSocket) {
  let buf = "";
  const lines: string[] = [];
  let waiter: { resolve: (line: string) => void; reject: (err: Error) => void } | null = null;
  let closedErr: Error | null = null;

  const onData = (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    for (;;) {
      const idx = buf.indexOf("\r\n");
      if (idx === -1) break;
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      if (waiter) {
        const w = waiter;
        waiter = null;
        w.resolve(line);
      } else {
        lines.push(line);
      }
    }
  };
  const onError = (err: Error) => {
    closedErr = err;
    if (waiter) {
      const w = waiter;
      waiter = null;
      w.reject(err);
    }
  };
  const onClose = () => onError(new Error("SMTP connection closed unexpectedly"));
  socket.on("data", onData);
  socket.on("error", onError);
  socket.on("close", onClose);

  async function nextLine(): Promise<string> {
    if (lines.length > 0) return lines.shift()!;
    if (closedErr) throw closedErr;
    return new Promise((resolve, reject) => {
      waiter = { resolve, reject };
    });
  }

  async function readResponse(): Promise<{ code: number; text: string }> {
    const collected: string[] = [];
    for (;;) {
      const line = await nextLine();
      collected.push(line);
      // Multi-line SMTP response uses "XYZ-...", final line uses "XYZ ..." or "XYZ"
      if (/^\d{3}(?: |$)/.test(line)) {
        return { code: parseInt(line.slice(0, 3), 10), text: collected.join("\n") };
      }
    }
  }

  function detach(): void {
    socket.off("data", onData);
    socket.off("error", onError);
    socket.off("close", onClose);
  }

  return { readResponse, detach };
}

function sanitizeHeader(v: string): string {
  return v.replace(/[\r\n]+/g, " ").trim();
}

function dotStuff(body: string): string {
  return body.replace(/\r?\n/g, "\r\n").replace(/^\./gm, "..");
}

export async function smtpSendWithConfig(
  cfg: SmtpConfig,
  to: string,
  subject: string,
  body: string
): Promise<{ ok: boolean; error?: string }> {
  const rejectUnauthorized = cfg.rejectUnauthorized ?? true;
  let socket: net.Socket | tls.TLSSocket | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("SMTP timeout")), 15_000);
    });

    const run = async (): Promise<{ ok: boolean; error?: string }> => {
      const servername = net.isIP(cfg.host) ? undefined : cfg.host;
      const implicitTls = cfg.implicitTls ?? cfg.port === 465;
      socket = implicitTls
        ? tls.connect({ host: cfg.host, port: cfg.port, servername, rejectUnauthorized })
        : net.createConnection({ host: cfg.host, port: cfg.port });

      let reader = createLineReader(socket);
      const send = (cmd: string) => {
        socket!.write(`${cmd}\r\n`);
      };
      const expectCode = async (allowed: number[], step: string) => {
        const res = await reader.readResponse();
        if (!allowed.includes(res.code)) {
          throw new Error(`SMTP ${step} failed (${res.code}): ${res.text}`);
        }
        return res;
      };

      await expectCode([220], "greeting");
      send("EHLO openbot");
      const ehlo = await expectCode([250], "EHLO");

      if (!implicitTls) {
        if (!/STARTTLS/i.test(ehlo.text)) {
          throw new Error("SMTP server does not advertise STARTTLS (refusing plaintext authentication)");
        }
        send("STARTTLS");
        await expectCode([220], "STARTTLS");
        reader.detach();
        const plain = socket;
        const upgraded = await new Promise<tls.TLSSocket>((resolve, reject) => {
          const tlsSock = tls.connect(
            { socket: plain, servername, rejectUnauthorized },
            () => resolve(tlsSock)
          );
          tlsSock.once("error", reject);
        });
        socket = upgraded;
        reader = createLineReader(socket);
        send("EHLO openbot");
        await expectCode([250], "EHLO after STARTTLS");
      }

      send("AUTH LOGIN");
      await expectCode([334], "AUTH LOGIN");
      send(Buffer.from(cfg.user, "utf8").toString("base64"));
      await expectCode([334], "AUTH username");
      send(Buffer.from(cfg.pass, "utf8").toString("base64"));
      await expectCode([235], "AUTH password");

      send(`MAIL FROM:<${sanitizeHeader(cfg.user)}>`);
      await expectCode([250], "MAIL FROM");
      send(`RCPT TO:<${sanitizeHeader(to)}>`);
      await expectCode([250, 251], "RCPT TO");
      send("DATA");
      await expectCode([354], "DATA");

      const msg = [
        `From: ${sanitizeHeader(cfg.user)}`,
        `To: ${sanitizeHeader(to)}`,
        `Subject: ${sanitizeHeader(subject)}`,
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=utf-8",
        "",
        dotStuff(body),
        ".",
      ].join("\r\n");
      send(msg);
      await expectCode([250], "DATA end");
      send("QUIT");
      await reader.readResponse().catch(() => undefined);
      return { ok: true };
    };

    return await Promise.race([run(), deadline]);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (timer) clearTimeout(timer);
    if (socket) {
      try { (socket as net.Socket).destroy(); } catch { /* ignore */ }
    }
  }
}

async function smtpSend(to: string, subject: string, body: string): Promise<{ ok: boolean; error?: string }> {
  const cfg = smtpConfig();
  if (!cfg) return { ok: false, error: "SMTP 미설정 — SMTP_HOST/PORT/USER/PASS 자격증명을 저장하세요" };
  return smtpSendWithConfig(cfg, to, subject, body);
}

registerTool({
  name: "email.send",
  description: "Send an email via the configured SMTP server (supports port 465 implicit TLS and port 587 STARTTLS). Requires SMTP_HOST/PORT/USER/PASS credentials.",
  parameters: {
    type: "object",
    properties: {
      to: { type: "string", description: "recipient email address" },
      subject: { type: "string", description: "email subject" },
      body: { type: "string", description: "email body (plain text)" },
    },
    required: ["to", "subject", "body"],
  },
  async execute(_ctx, args) {
    const to = String(args.to ?? "").trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) throw new ToolDenial(`invalid email: ${to}`);
    return smtpSend(to, String(args.subject ?? ""), String(args.body ?? ""));
  },
});

registerTool({
  name: "email.status",
  description: "Check if SMTP email is configured. Returns setup instructions if not.",
  parameters: { type: "object", properties: {} },
  async execute() {
    const cfg = smtpConfig();
    return cfg
      ? { configured: true, host: cfg.host, port: cfg.port, user: cfg.user }
      : { configured: false, hint: "설정 → 음성 & 키에서 SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS를 저장하세요" };
  },
});
