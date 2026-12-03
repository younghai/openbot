# Security Policy

## Security Model

OpenBot is a self-hosted, single-owner AI bot platform with tool execution (shell, Python, filesystem, browser, and external channels). Its defense layers are:

1. **Loopback-first binding and mandatory remote auth.** The server binds `127.0.0.1` by default. Binding a non-loopback host (`0.0.0.0`) refuses to start unless `OPENBOT_AUTH_TOKEN` or the file named by `OPENBOT_AUTH_TOKEN_FILE` provides a token (or it is explicitly overridden with `OPENBOT_ALLOW_UNAUTHENTICATED=1`). The container setup keeps the token in a file inside the data volume, so it is in no process environment. Failed auth attempts are rate-limited per IP, and `?token=` query auth is restricted to `/ws`, `/api/media/*`, and `/api/files/content`.
2. **Cross-origin protection.** Browser requests and WebSocket upgrades from foreign origins are refused using `Sec-Fetch-Site` and `Origin` checks unless explicitly listed in `OPENBOT_ALLOWED_ORIGINS`.
3. **Tool gateway and approvals.** Every tool passes through `executeTool` (policy -> approval -> workspace checkpoint -> audit -> execution). Side-effect tools default to `ask`, and delegated chains enforce the strictest policy along the chain.
4. **Command, sandbox, and env isolation.** Destructive shell patterns are statically blocked, child processes strip server secrets (`OPENBOT_AUTH_TOKEN`, `OPENBOT_SECRET`, API keys/tokens/passwords), and every terminal command and Python session is read-confined: on Linux by Landlock (system paths and the command's own workspace are reachable; the vault key, the database, backups, the token file and other processes' `/proc/<pid>/environ` are not), on macOS by a Seatbelt denylist. The production image runs as non-root `node` with every capability dropped, `no-new-privileges`, and 10 MB rotating logs.
5. **DNS-resolving SSRF guard.** `browser.fetch` and `browser.open` block URL credentials, private/loopback/CGNAT/link-local IPv4 and IPv6 literals, hostnames resolving to non-public IPs, and private redirect targets.
6. **External content boundary.** Web, scholarly, and dynamic tool outputs are wrapped with a content boundary and prompt-injection detector.
7. **Encrypted credentials at rest.** Stored API keys and channel tokens are encrypted with AES-256-GCM using `data/.secret` (mode `0600`) or `OPENBOT_SECRET`, and are never echoed back in API responses.

## Reporting a Vulnerability

If you discover a security issue, please report it privately via GitHub Security Advisories on `younghai/openbot` rather than opening a public issue. Include reproduction steps, affected files or endpoints, and potential impact.
