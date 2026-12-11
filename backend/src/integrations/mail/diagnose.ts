import dns from 'node:dns';
import net from 'node:net';
import tls from 'node:tls';
import { isBlockedIp } from '../../lib/safe-fetch';
import { imapClient, type ResolveAll } from './smtp';

/**
 * "Diagnose" for an SMTP mailbox (docs/mailcrm.md §Diagnose): a staged probe that says exactly where
 * sending breaks. A port of Quickly's smtp_diagnose.py, over raw sockets so every server line can go
 * in the report:
 *
 *   dns → tcp → tls → ehlo → auth → mail_from → rcpt_to → data → imap
 *
 * Each stage has 8 s and the whole probe 30 s (a retry with the other TLS mode included). The probe
 * sends a real, tiny message (header `X-MailCRM-Diagnose: 1`) to the given recipient, by default the
 * mailbox itself, because "login works but the relay refuses the sender" only shows at MAIL FROM.
 *
 * Credentials never reach the transcript: AUTH lines are masked and the base64 LOGIN lines dropped.
 * The caller checks the host against private ranges first (assertHostAllowed); `resolve` and
 * `connect` are injectable so the tests run against a local fake server.
 */

export const STAGE_NAMES = ['dns', 'tcp', 'tls', 'ehlo', 'auth', 'mail_from', 'rcpt_to', 'data', 'imap'] as const;
export type StageName = (typeof STAGE_NAMES)[number];
export type TlsMode = 'ssl' | 'starttls' | 'plain';

export const DEFAULT_STAGE_TIMEOUT_S = 8;
export const DEFAULT_TOTAL_TIMEOUT_S = 30;

/** Cloudflare proxies HTTP(S) only: a mail host behind the orange cloud has every port "closed". */
export const CLOUDFLARE_RANGES = [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18',
  '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17',
  '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
];

const cloudflare = new net.BlockList();
for (const c of CLOUDFLARE_RANGES) {
  const [base, bits] = c.split('/');
  cloudflare.addSubnet(base!, Number(bits), 'ipv4');
}

export function isCloudflareIp(ip: string): boolean {
  return net.isIPv4(ip) && cloudflare.check(ip, 'ipv4');
}

const CRED_PATTERNS = [/(AUTH\s+(?:PLAIN|LOGIN)\s+)\S+/gi, /([Pp]assword[=:\s]+)\S+/g];
const B64_LINE = /^[A-Za-z0-9+/=]{8,}$/;

export function redact(text: string): string {
  let out = text ?? '';
  for (const p of CRED_PATTERNS) out = out.replace(p, (_m, keep: string) => `${keep}***redacted***`);
  return out;
}

function isCredentialLine(line: string): boolean {
  let body = line.trim();
  if (body.startsWith('C:')) body = body.slice(2).trim();
  return B64_LINE.test(body);
}

export function inferModeForPort(port: number): TlsMode | null {
  if (port === 465) return 'ssl';
  if (port === 587) return 'starttls';
  return null;
}

export interface StageResult {
  name: string;
  ok: boolean;
  detail: string;
  raw: string[];
}

export interface DiagnosticReport {
  host: string;
  port: number;
  mode: TlsMode;
  ok: boolean;
  verdict: string;
  hints: string[];
  suggested_mode: TlsMode | null;
  alternate: DiagnosticReport | null;
  stages: StageResult[];
  duration_ms: number;
  timeouts?: { stage_seconds: number; total_seconds: number; elapsed_seconds: number; total_exhausted: boolean };
}

export interface DiagnoseInput {
  host: string;
  port: number;
  useStartTls?: boolean;
  useSsl?: boolean;
  username?: string;
  password?: string;
  fromEmail?: string;
  toEmail?: string;
  imapHost?: string;
  imapPort?: number;
  imapUsername?: string;
  imapPassword?: string;
  imapSsl?: boolean;
  stageTimeoutS?: number;
  totalTimeoutS?: number;
  /** Tests: resolve names and open sockets without the network. */
  resolve?: ResolveAll;
  /** Tests: accept the fake server's self-signed certificate. */
  rejectUnauthorized?: boolean;
  /**
   * Refuse private/internal addresses: an SSRF guard for hosts someone typed. MailCRM leaves it off,
   * because its Zoho servers come from env. Checked on the very addresses the probe then connects
   * to, so a DNS answer can't change between check and connect.
   */
  blockPrivate?: boolean;
}

class Deadline {
  private readonly expires: number;
  constructor(seconds: number) {
    this.expires = Date.now() + Math.max(1, seconds) * 1000;
  }
  remaining(stageMs: number): number {
    return Math.min(stageMs, Math.max(500, this.expires - Date.now()));
  }
  get exhausted(): boolean {
    return Date.now() >= this.expires;
  }
}

/** Line-oriented SMTP over a plain or TLS socket; every line goes into `stage.raw`. */
class SmtpConn {
  private buffer = '';
  private lines: string[] = [];
  private waiter: ((line: string | null) => void) | null = null;
  private closed = false;
  private readonly onData = (chunk: Buffer) => {
    this.buffer += chunk.toString('utf8');
    let i: number;
    while ((i = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, i).replace(/\r$/, '');
      this.buffer = this.buffer.slice(i + 1);
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        w(line);
      } else this.lines.push(line);
    }
  };
  private readonly onEnd = () => {
    this.closed = true;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w(null);
    }
  };

  constructor(
    readonly sock: net.Socket,
    public stage: StageResult,
    private readonly timeoutMs: () => number,
  ) {
    sock.on('data', this.onData);
    sock.on('end', this.onEnd);
    sock.on('close', this.onEnd);
    sock.on('error', this.onEnd);
  }

  /** Stop reading this socket (before handing it to tls.connect for STARTTLS). */
  detach(): void {
    this.sock.off('data', this.onData);
    this.sock.off('end', this.onEnd);
    this.sock.off('close', this.onEnd);
    this.sock.off('error', this.onEnd);
  }

  private readLine(): Promise<string> {
    if (this.lines.length) return Promise.resolve(this.lines.shift()!);
    if (this.closed) return Promise.reject(new Error('server closed the connection'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        reject(new Error('timed out waiting for the server'));
      }, this.timeoutMs());
      this.waiter = (line) => {
        clearTimeout(timer);
        if (line === null) reject(new Error('server closed the connection'));
        else resolve(line);
      };
    });
  }

  sendLine(line: string, redacted = false): void {
    this.stage.raw.push(`C: ${redacted ? redact(line) : line}`);
    this.sock.write(`${line}\r\n`);
  }

  async readResponse(): Promise<string[]> {
    const out: string[] = [];
    for (;;) {
      const line = redact(await this.readLine());
      out.push(line);
      this.stage.raw.push(`S: ${line}`);
      // "250-…" continues a multi-line reply, "250 …" ends it.
      if (line.length === 3 || (line.length >= 4 && line[3] === ' ')) break;
    }
    return out;
  }

  async cmd(line: string, redacted = false): Promise<string[]> {
    this.sendLine(line, redacted);
    return this.readResponse();
  }

  get last(): string {
    const l = this.stage.raw[this.stage.raw.length - 1] ?? '';
    return l.split(' ').slice(1).join(' ');
  }

  close(): void {
    this.detach();
    this.sock.destroy();
  }
}

function code(lines: string[]): number {
  const m = /^(\d{3})/.exec((lines[lines.length - 1] ?? '').trim());
  return m ? Number(m[1]) : 0;
}

function tlsSummary(sock: tls.TLSSocket): string {
  const bits = [`TLS ${sock.getProtocol() ?? '?'}`];
  const cert = sock.getPeerCertificate();
  if (cert && Object.keys(cert).length) {
    if (cert.subject?.CN) bits.push(`CN=${cert.subject.CN}`);
    if (cert.issuer?.O) bits.push(`issuer=${cert.issuer.O}`);
    if (cert.valid_to) bits.push(`expires=${cert.valid_to}`);
  }
  return bits.join('  ');
}

export function authHint(username: string, serverLine: string): string {
  const low = serverLine.toLowerCase();
  if (!username.includes('@')) {
    return `Authentication was rejected. cPanel/Plesk mailboxes require the FULL address as the username (e.g. user@domain, not user) — the configured username is '${username}'.`;
  }
  if (low.includes('app password') || low.includes('application-specific')) {
    return 'Authentication was rejected. This looks like Gmail/Workspace — generate an app password and use it instead of the account password.';
  }
  return 'Authentication was rejected. Check the password (Gmail needs an app password), and confirm the relay allows this mailbox to authenticate for sending.';
}

function openTcp(address: string, port: number, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: address, port });
    const timer = setTimeout(() => {
      sock.destroy();
      reject(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }));
    }, timeoutMs);
    sock.once('connect', () => {
      clearTimeout(timer);
      resolve(sock);
    });
    sock.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function upgradeTls(sock: net.Socket, host: string, timeoutMs: number, rejectUnauthorized: boolean): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const t = tls.connect({ socket: sock, servername: net.isIP(host) ? undefined : host, rejectUnauthorized, minVersion: 'TLSv1.2' });
    const timer = setTimeout(() => {
      t.destroy();
      reject(new Error('TLS handshake timed out'));
    }, timeoutMs);
    t.once('secureConnect', () => {
      clearTimeout(timer);
      resolve(t);
    });
    t.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

const newStage = (name: string): StageResult => ({ name, ok: false, detail: '', raw: [] });

interface ProbeArgs {
  host: string;
  port: number;
  mode: TlsMode;
  username: string;
  password: string;
  fromEmail: string;
  toEmail: string;
  stageMs: number;
  deadline: Deadline;
  imap: { host: string; port: number; ssl: boolean; username: string; password: string } | null;
  resolve: ResolveAll;
  rejectUnauthorized: boolean;
  blockPrivate: boolean;
}

async function probeOnce(a: ProbeArgs): Promise<DiagnosticReport> {
  const report: DiagnosticReport = {
    host: a.host, port: a.port, mode: a.mode, ok: false, verdict: '', hints: [],
    suggested_mode: null, alternate: null, stages: [], duration_ms: 0,
  };
  const stages = Object.fromEntries(STAGE_NAMES.map((n) => [n, newStage(n)])) as Record<StageName, StageResult>;
  report.stages = STAGE_NAMES.map((n) => stages[n]);
  const hints: string[] = [];
  const budget = () => a.deadline.remaining(a.stageMs);
  const done = (verdict: string) => {
    report.verdict = verdict;
    report.hints = hints;
    return report;
  };

  // ── DNS ──
  let ips: string[];
  try {
    ips = [...new Set((await a.resolve(a.host)).map((r) => r.address))].sort();
  } catch (err) {
    stages.dns.detail = `DNS resolution failed: ${(err as Error).message}`;
    stages.dns.raw.push(String((err as Error).message));
    hints.push('Hostname does not resolve — check the SMTP host spelling.');
    return done('The SMTP hostname does not resolve.');
  }
  stages.dns.raw.push(...ips.map((ip) => `A ${ip}`));
  if (a.blockPrivate && ips.some(isBlockedIp)) {
    stages.dns.detail = 'Resolved to a private/internal address.';
    hints.push(`${a.host} points at a private/internal address and cannot be used for SMTP/IMAP.`);
    return done('The SMTP hostname points at a private/internal address.');
  }
  const proxied = ips.filter(isCloudflareIp);
  if (proxied.length) {
    stages.dns.detail = `Resolved to Cloudflare edge IP(s): ${proxied.join(', ')} — this hostname is proxied (orange cloud).`;
    hints.push(
      "Mail hostname is Cloudflare-proxied. Cloudflare proxies only HTTP/HTTPS, so every SMTP/IMAP port looks 'closed' from here. Set that DNS record to DNS-only (grey cloud), or use the provider's canonical mail host (e.g. mail.privateemail.com).",
    );
    return done(
      `${a.host} resolves only to Cloudflare edge IPs — the DNS record is proxied (orange cloud). Cloudflare proxies HTTP/HTTPS only, so SMTP/IMAP traffic can never reach the mail server through it.`,
    );
  }
  stages.dns.ok = true;
  stages.dns.detail = `Resolved to ${ips.join(', ')}`;

  // ── TCP ──
  const target = ips.find((ip) => net.isIPv4(ip)) ?? ips[0]!;
  let sock: net.Socket;
  const t0 = Date.now();
  const tcpTimeout = budget();
  try {
    sock = await openTcp(target, a.port, tcpTimeout);
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === 'ETIMEDOUT') {
      stages.tcp.detail = `TCP timeout after ${Math.round(tcpTimeout / 1000)}s — packets are being dropped.`;
      hints.push(
        'TCP timeout: the machine running MailCRM cannot reach that port and the packets are dropped (firewall / egress block / cloud provider SMTP restriction). Check the host\'s outbound firewall rules.',
      );
    } else if (e.code === 'ECONNREFUSED') {
      stages.tcp.detail = 'Connection refused — host reachable but nothing is listening on this port.';
      hints.push('Connection refused: wrong port, or the mail service is down. Confirm the port (587 STARTTLS / 465 SSL) in the mail host\'s documentation.');
    } else {
      stages.tcp.detail = `TCP error: ${e.message}`;
      hints.push(`TCP connection failed: ${e.message}`);
    }
    return done(`Could not open a TCP connection to ${a.host}:${a.port} — the relay is unreachable from this machine.`);
  }
  stages.tcp.ok = true;
  stages.tcp.detail = `Connected in ${((Date.now() - t0) / 1000).toFixed(2)}s`;

  const convo = newStage('conversation');
  let conn: SmtpConn | null = null;

  const ehlo = async (c: SmtpConn): Promise<boolean> => {
    const before = c.stage.raw.length;
    let resp: string[];
    try {
      resp = await c.cmd('EHLO mailcrm-diagnose.local');
    } catch (err) {
      stages.ehlo.detail = `EHLO rejected: ${(err as Error).message}`;
      hints.push(`The relay rejected EHLO: ${(err as Error).message}`);
      return false;
    }
    stages.ehlo.raw.push(...c.stage.raw.slice(before));
    if (code(resp) !== 250) {
      stages.ehlo.detail = `EHLO rejected: ${resp[resp.length - 1] ?? '(no response)'}`;
      hints.push(`The relay rejected EHLO: ${resp[resp.length - 1] ?? 'no response'}`);
      return false;
    }
    const caps = resp.filter((l) => l.length > 4).map((l) => l.slice(4).trim());
    const authLine = caps.find((c2) => c2.toUpperCase().startsWith('AUTH')) ?? '';
    const sizeLine = caps.find((c2) => c2.toUpperCase().startsWith('SIZE')) ?? '';
    const parts = [authLine, sizeLine].filter(Boolean);
    if (caps.join(' ').toUpperCase().includes('STARTTLS')) parts.push('STARTTLS');
    stages.ehlo.ok = true;
    stages.ehlo.detail = parts.length ? `Advertised: ${parts.join(', ')}` : 'EHLO accepted (no AUTH capability advertised)';
    return true;
  };

  try {
    if (a.mode === 'ssl') {
      let t: tls.TLSSocket;
      try {
        t = await upgradeTls(sock, a.host, budget(), a.rejectUnauthorized);
      } catch (err) {
        sock.destroy();
        stages.tls.detail = `Implicit TLS handshake failed: ${(err as Error).message}`;
        hints.push(`Implicit TLS handshake failed: ${(err as Error).message}. Check the port (465 is SSL, 587 is STARTTLS) and that the certificate is valid.`);
        return done(`TLS handshake failed on ${a.host}:${a.port} (mode=${a.mode}).`);
      }
      stages.tls.ok = true;
      stages.tls.detail = tlsSummary(t);
      conn = new SmtpConn(t, convo, budget);
      await conn.readResponse().catch(() => undefined); // banner
      if (!(await ehlo(conn))) return done(`Connected over SSL, but the relay rejected EHLO on ${a.host}:${a.port}.`);
    } else {
      conn = new SmtpConn(sock, convo, budget);
      try {
        await conn.readResponse();
      } catch (err) {
        stages.ehlo.detail = `No SMTP banner: ${(err as Error).message}`;
        return done('The port answered but did not send an SMTP banner — it may not be an SMTP service.');
      }
      if (!(await ehlo(conn))) return done(`Connected, but the relay rejected EHLO on ${a.host}:${a.port}.`);
      if (a.mode === 'plain') {
        stages.tls.ok = true;
        stages.tls.detail = 'Skipped — plain mode selected.';
      } else {
        const caps = conn.stage.raw.join(' ').toUpperCase();
        if (!caps.includes('STARTTLS')) {
          stages.tls.detail = 'Server does not advertise STARTTLS.';
          hints.push(`The relay does not offer STARTTLS on port ${a.port}. Use implicit SSL (465) instead, or a port that supports STARTTLS.`);
          return done(`STARTTLS could not be established on ${a.host}:${a.port}.`);
        }
        const resp = await conn.cmd('STARTTLS');
        stages.tls.raw = conn.stage.raw.slice(-2);
        if (code(resp) !== 220) {
          stages.tls.detail = `STARTTLS refused: ${conn.last}`;
          hints.push('The relay refused STARTTLS. Try implicit SSL (465) instead.');
          return done(`STARTTLS could not be established on ${a.host}:${a.port}.`);
        }
        conn.detach();
        let t: tls.TLSSocket;
        try {
          t = await upgradeTls(sock, a.host, budget(), a.rejectUnauthorized);
        } catch (err) {
          stages.tls.detail = `STARTTLS handshake failed: ${(err as Error).message}`;
          hints.push(`STARTTLS handshake failed: ${(err as Error).message}`);
          return done(`STARTTLS could not be established on ${a.host}:${a.port}.`);
        }
        stages.tls.ok = true;
        stages.tls.detail = tlsSummary(t);
        conn = new SmtpConn(t, { ...newStage('conversation'), ok: true }, budget);
        await conn.cmd('EHLO mailcrm-diagnose.local'); // required again after STARTTLS
      }
    }

    // ── AUTH ──
    if (a.username) {
      const caps = conn.stage.raw.join(' ').toUpperCase();
      const mech = /AUTH[ =]([A-Z0-9 _-]+)/.exec(caps)?.[1]?.trim() || 'PLAIN LOGIN';
      let resp: string[];
      const before = conn.stage.raw.length;
      if (mech.includes('PLAIN')) {
        const token = Buffer.from(`\0${a.username}\0${a.password}`).toString('base64');
        resp = await conn.cmd(`AUTH PLAIN ${token}`, true);
      } else if (mech.includes('LOGIN')) {
        await conn.cmd('AUTH LOGIN');
        await conn.cmd(Buffer.from(a.username).toString('base64'), true);
        resp = await conn.cmd(Buffer.from(a.password).toString('base64'), true);
      } else {
        stages.auth.detail = `No supported AUTH mechanism (advertised: ${mech || 'none'})`;
        hints.push('The relay advertises no AUTH PLAIN/LOGIN mechanism — it may require a different TLS port or not allow relaying.');
        return done(`Authentication failed against ${a.host}:${a.port} — the credentials are rejected.`);
      }
      // Only the AUTH line and its reply; never the bare base64 LOGIN lines (they survive redact).
      stages.auth.raw = conn.stage.raw.slice(before).filter((l) => !isCredentialLine(l));
      if (code(resp) === 235) {
        stages.auth.ok = true;
        stages.auth.detail = 'Authenticated OK';
      } else {
        stages.auth.detail = `Authentication failed (${code(resp)}): ${conn.last}`;
        hints.push(authHint(a.username, conn.last));
        return done(`Authentication failed against ${a.host}:${a.port} — the credentials are rejected.`);
      }
    } else {
      stages.auth.detail = 'Skipped — no username configured.';
    }

    // ── MAIL FROM / RCPT TO / DATA ──
    let before = conn.stage.raw.length;
    let resp = await conn.cmd(`MAIL FROM:<${a.fromEmail}>`);
    stages.mail_from.raw = conn.stage.raw.slice(before);
    let c = code(resp);
    if (c !== 250) {
      stages.mail_from.detail = `MAIL FROM rejected (${c}): ${conn.last}`;
      hints.push(
        c >= 500 && c < 600
          ? 'The relay rejected your sender address (MAIL FROM) with a 5xx. This is relay policy — the sender is not permitted / is not a configured mailbox on the mail host, not a MailCRM bug. Use an address that belongs to the SMTP account (usually the same as the username).'
          : `MAIL FROM was refused (${c}): ${conn.last}`,
      );
      return done('Authentication works, but the relay rejects the sender address — sending is blocked by relay policy, not by MailCRM.');
    }
    stages.mail_from.ok = true;
    stages.mail_from.detail = 'Sender accepted';

    if (!a.toEmail) {
      stages.rcpt_to.ok = true;
      stages.rcpt_to.detail = 'Skipped — no recipient supplied for the probe.';
      stages.data.ok = true;
      stages.data.detail = 'Skipped — no recipient supplied for the probe.';
    } else {
      before = conn.stage.raw.length;
      resp = await conn.cmd(`RCPT TO:<${a.toEmail}>`);
      stages.rcpt_to.raw = conn.stage.raw.slice(before);
      c = code(resp);
      if (c !== 250 && c !== 251) {
        stages.rcpt_to.detail = `RCPT TO rejected (${c}): ${conn.last}`;
        hints.push(`The relay rejected the recipient (${a.toEmail}). Check the address, or use a mailbox that this relay is allowed to deliver to.`);
        await conn.cmd('RSET').catch(() => undefined);
        return done('The relay accepts the sender but rejects the test recipient.');
      }
      stages.rcpt_to.ok = true;
      stages.rcpt_to.detail = `Recipient accepted (${a.toEmail})`;

      before = conn.stage.raw.length;
      resp = await conn.cmd('DATA');
      if (code(resp) !== 354) {
        stages.data.raw = conn.stage.raw.slice(before);
        stages.data.detail = `DATA refused: ${conn.last}`;
        hints.push(`The relay refused DATA: ${conn.last}`);
        return done('The relay rejected the probe message at DATA — check content/policy rules.');
      }
      const body =
        `From: ${a.fromEmail}\r\nTo: ${a.toEmail}\r\nSubject: MailCRM SMTP diagnostic probe\r\n` +
        `Message-ID: <diagnose.${Math.floor(Date.now() / 1000)}@${a.host}>\r\nX-MailCRM-Diagnose: 1\r\n\r\n` +
        'This is an automated deliverability probe sent by the MailCRM "Diagnose mailbox" feature. No action is required.\r\n.\r\n';
      conn.sock.write(body);
      resp = await conn.readResponse();
      c = code(resp);
      stages.data.raw = conn.stage.raw.slice(before);
      if (c === 250) {
        stages.data.ok = true;
        stages.data.detail = 'Message accepted by the relay';
      } else {
        stages.data.detail = `Message rejected (${c}): ${conn.last}`;
        hints.push(
          c >= 500 && c < 600
            ? `The message was rejected at DATA (${c}): ${conn.last}. A 5xx here is a permanent content/policy rejection by the relay, not a transport problem.`
            : `The relay returned ${c} at DATA: ${conn.last} — try again later.`,
        );
        return done('The relay rejected the probe message at DATA — check content/policy rules.');
      }
    }
    await conn.cmd('QUIT').catch(() => undefined);
  } catch (err) {
    // A read timed out or the server hung up mid-conversation: name the stage it happened in.
    const failed = report.stages.find((s) => !s.ok);
    if (failed && !failed.detail) failed.detail = `Connection error: ${(err as Error).message}`;
    hints.push(`The SMTP conversation stopped: ${(err as Error).message}`);
    return done(`The relay stopped answering during ${failed?.name ?? 'the conversation'} on ${a.host}:${a.port}.`);
  } finally {
    conn?.close();
    sock.destroy();
  }

  // ── IMAP ──
  if (a.imap) {
    const stage = stages.imap;
    if (!a.imap.ssl) {
      hints.push('IMAP is configured without SSL. MailCRM supports SSL IMAP only (typically port 993) — STARTTLS on 143 is not implemented, so reply sync will not work with the current settings.');
    }
    stage.raw.push(`C: LOGIN ${a.imap.username} ***redacted***`);
    const client = imapClient(
      { host: a.imap.host, port: a.imap.port, ssl: a.imap.ssl, username: a.imap.username, password: a.imap.password },
      null,
      budget(),
    );
    try {
      await client.connect();
      const lock = await client.getMailboxLock('INBOX', { readOnly: true });
      lock.release();
      stage.ok = true;
      stage.detail = 'Login + INBOX select succeeded';
    } catch (err) {
      const e = err as { authenticationFailed?: boolean; message?: string; responseText?: string };
      const text = e.responseText ?? e.message ?? 'error';
      if (e.authenticationFailed) {
        stage.detail = `IMAP login failed: ${text}`;
        hints.push(authHint(a.imap.username, text));
      } else {
        stage.detail = `IMAP connection failed: ${text}`;
        hints.push(`IMAP connection to ${a.imap.host}:${a.imap.port} failed: ${text}`);
      }
    } finally {
      await client.logout().catch(() => undefined);
    }
  } else {
    stages.imap.ok = true;
    stages.imap.detail = 'IMAP not configured — skipped';
  }

  report.ok = report.stages.every((s) => s.ok);
  if (report.ok) {
    report.verdict =
      "All stages passed — MailCRM's SMTP path will work with these settings. If mail still does not arrive, the problem is downstream of the relay (e.g. the relay's own port-25 egress).";
  }
  report.hints = hints;
  return report;
}

/** Stages after the first failure ran never: say so instead of an unexplained ❌. */
function fillUnrunStages(report: DiagnosticReport): void {
  const failed = report.stages.find((s) => !s.ok);
  if (!failed) return;
  for (const s of report.stages) if (s !== failed && !s.ok && !s.detail) s.detail = `Skipped — ${failed.name} failed first.`;
}

const modeLabel = (m: TlsMode) => (m === 'ssl' ? 'SSL' : 'STARTTLS');

export async function diagnose(input: DiagnoseInput): Promise<DiagnosticReport> {
  const host = input.host.trim();
  const port = input.port || 587;
  const mode: TlsMode = input.useSsl ? 'ssl' : input.useStartTls === false ? 'plain' : 'starttls';
  const inferred = inferModeForPort(port);
  const notes: string[] = [];
  if (inferred && inferred !== mode && mode !== 'plain') {
    notes.push(`Port ${port} normally uses ${modeLabel(inferred)}, but this mailbox is set to ${modeLabel(mode)}. Testing both modes.`);
  }
  const stageS = input.stageTimeoutS ?? DEFAULT_STAGE_TIMEOUT_S;
  const totalS = input.totalTimeoutS ?? DEFAULT_TOTAL_TIMEOUT_S;
  const username = (input.username ?? '').trim();
  const base = {
    host,
    port,
    username,
    password: input.password ?? '',
    fromEmail: (input.fromEmail || username).trim(),
    toEmail: (input.toEmail ?? '').trim(),
    stageMs: stageS * 1000,
    deadline: new Deadline(totalS),
    imap: (input.imapHost ?? '').trim()
      ? {
          host: input.imapHost!.trim(),
          port: input.imapPort || 993,
          ssl: input.imapSsl ?? true,
          username: (input.imapUsername ?? '').trim(),
          password: input.imapPassword ?? '',
        }
      : null,
    resolve: input.resolve ?? ((h: string) => dns.promises.lookup(h, { all: true, verbatim: true })),
    rejectUnauthorized: input.rejectUnauthorized ?? true,
    blockPrivate: input.blockPrivate ?? true,
  };
  const started = Date.now();
  const primary = await probeOnce({ ...base, mode });
  fillUnrunStages(primary);

  if (!primary.ok && !base.deadline.exhausted && mode !== 'plain') {
    const other: TlsMode = mode === 'ssl' ? 'starttls' : 'ssl';
    const failed = new Set(primary.stages.filter((s) => !s.ok).map((s) => s.name));
    // Retry only when the TLS mode could be the problem.
    if (failed.has('tls') || failed.has('ehlo') || inferred === other) {
      const alt = await probeOnce({ ...base, mode: other });
      fillUnrunStages(alt);
      if (alt.ok) {
        primary.suggested_mode = other;
        primary.alternate = alt;
        notes.push(`These settings work with ${other === 'ssl' ? 'implicit SSL' : 'STARTTLS'} on port ${port}. Switch the mailbox to that mode.`);
        primary.hints.push(`The same relay works with ${modeLabel(other)}. Change this mailbox to ${other === 'ssl' ? 'SSL (465)' : 'STARTTLS (587)'}.`);
      }
    }
  }
  const elapsed = Date.now() - started;
  primary.duration_ms = elapsed;
  primary.timeouts = {
    stage_seconds: stageS,
    total_seconds: totalS,
    elapsed_seconds: Math.round(elapsed / 10) / 100,
    total_exhausted: base.deadline.exhausted,
  };
  if (notes.length) primary.hints = [...notes, ...primary.hints];
  return primary;
}

/** Plain-text report for "Copy report" (support threads). */
export function renderTextReport(r: DiagnosticReport): string {
  const lines = [
    'MailCRM SMTP diagnostic report',
    `Target: ${r.host}:${r.port}  mode=${r.mode}`,
    `Result: ${r.ok ? 'PASS' : 'FAIL'}  (${r.duration_ms} ms)`,
    '',
  ];
  for (const s of r.stages) {
    lines.push(`[${s.ok ? 'PASS' : 'FAIL'}] ${s.name}: ${s.detail}`);
    for (const raw of s.raw) lines.push(`       ${raw}`);
  }
  lines.push('');
  if (r.timeouts) {
    lines.push(
      `Timeouts: ${r.timeouts.stage_seconds}s per stage, ${r.timeouts.total_seconds}s overall (elapsed ${r.timeouts.elapsed_seconds}s${r.timeouts.total_exhausted ? ', overall budget exhausted' : ''})`,
    );
  }
  lines.push(`Verdict: ${r.verdict}`);
  if (r.suggested_mode) lines.push(`Suggested mode: ${modeLabel(r.suggested_mode)}`);
  if (r.hints.length) {
    lines.push('Hints:');
    for (const h of r.hints) lines.push(`  - ${h}`);
  }
  return lines.join('\n');
}
