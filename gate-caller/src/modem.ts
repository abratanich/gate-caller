// The GSM modem over its serial ports. Each port is a socat child (raw, no echo): socat sets the termios the
// Huawei sticks need and exits when the USB device goes away, which is how a modem reset is noticed.
import { EventEmitter } from 'node:events';
import { openSync, writeSync, closeSync, constants } from 'node:fs';
import { log } from './log';

export interface Port {
  write(data: string | Uint8Array): void;
  onData(fn: (chunk: Uint8Array) => void): void;
  close(): void;
  exited: Promise<number>;
}

// direct: writes go straight to the device, one write() per call (the audio port takes exactly one 320-byte frame
// per write; through the socat pipe frames merged into bursts and the modem played them stretched, 07.12.2026).
export type PortFactory = (path: string, baud: number, opts?: { direct?: boolean }) => Port;

export const socatPort: PortFactory = (path, baud, opts) => {
  const p = Bun.spawn(['socat', '-', `GOPEN:${path},b${baud},raw,echo=0`], { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  const listeners: ((c: Uint8Array) => void)[] = [];
  (async () => { for await (const c of p.stdout) for (const l of listeners) l(c); })().catch(() => {});
  (async () => { const t = await new Response(p.stderr).text(); if (t.trim()) log.debug(`socat ${path}: ${t.trim()}`); })().catch(() => {});
  // No O_CREAT: a missing device must fail, never become a regular file in /dev (07.12.2026).
  let fd = -1;
  if (opts?.direct) fd = openSync(path, constants.O_WRONLY | constants.O_NOCTTY);
  return {
    write(d) {
      try {
        if (fd >= 0) writeSync(fd, typeof d === 'string' ? Buffer.from(d, 'latin1') : d);
        else { p.stdin.write(d); p.stdin.flush(); }
      } catch (e) { log.warn(`write ${path} failed: ${e}`); }
    },
    onData(fn) { listeners.push(fn); },
    close() { try { p.kill(); } catch {} if (fd >= 0) { try { closeSync(fd); } catch {} fd = -1; } },
    exited: p.exited,
  };
};

// Unsolicited result codes the gate and the voice line act on.
export type Urc =
  | { kind: 'ring' }
  | { kind: 'clip'; number: string }
  | { kind: 'ccwa'; number: string }
  | { kind: 'orig' }
  | { kind: 'conf' }
  | { kind: 'conn' }
  | { kind: 'cend'; cause: string }
  | { kind: 'nocarrier' }
  | { kind: 'busy' }
  | { kind: 'noanswer' }
  | { kind: 'dtmf'; digit: string };

export function parseUrc(line: string): Urc | null {
  const l = line.trim();
  if (!l) return null;
  if (l === 'RING' || l.startsWith('+CRING')) return { kind: 'ring' };
  let m = l.match(/^\+CLIP:\s*"([^"]*)"/);
  if (m) return { kind: 'clip', number: m[1] };
  m = l.match(/^\+CCWA:\s*"([^"]*)"/);
  if (m) return { kind: 'ccwa', number: m[1] };
  if (l.startsWith('^ORIG:')) return { kind: 'orig' };
  if (l.startsWith('^CONF:')) return { kind: 'conf' };
  if (l.startsWith('^CONN:')) return { kind: 'conn' };
  m = l.match(/^\^CEND:(.*)$/);
  if (m) return { kind: 'cend', cause: m[1].trim() };
  if (l === 'NO CARRIER') return { kind: 'nocarrier' };
  if (l === 'BUSY') return { kind: 'busy' };
  if (l === 'NO ANSWER') return { kind: 'noanswer' };
  m = l.match(/^\+DTMF:\s*(\S)/);
  if (m) return { kind: 'dtmf', digit: m[1] };
  return null;
}

const FINAL = /^(OK|ERROR|\+CME ERROR.*|\+CMS ERROR.*|NO CARRIER|BUSY|NO ANSWER|COMMAND NOT SUPPORT)$/;

// Splits a byte stream into lines (CR or LF separated).
export class LineSplitter {
  private buf = '';
  private dec = new TextDecoder('latin1');
  push(chunk: Uint8Array): string[] {
    this.buf += this.dec.decode(chunk, { stream: true });
    const parts = this.buf.split(/\r|\n/);
    this.buf = parts.pop() ?? '';
    return parts.map((s) => s.trim()).filter(Boolean);
  }
}

export class Modem extends EventEmitter {
  private cmd!: Port;
  private extra: Port[] = [];
  private waiter: ((line: string) => void) | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private opSince = 0;
  alive = false;

  constructor(private o: { cmdPath: string; extraPaths: string[]; baud: number; factory?: PortFactory }) { super(); }

  // Milliseconds the current AT command has been running (0 when idle): the watchdog reads it.
  heldFor(): number { return this.opSince ? Date.now() - this.opSince : 0; }

  open(): void {
    const f = this.o.factory ?? socatPort;
    this.cmd = f(this.o.cmdPath, this.o.baud);
    this.attach(this.cmd, true);
    this.extra = this.o.extraPaths.map((p) => { const port = f(p, this.o.baud); this.attach(port, false); return port; });
    this.alive = true;
    this.cmd.exited.then(() => { if (this.alive) { this.alive = false; this.emit('lost'); } });
  }

  close(): void {
    this.alive = false;
    this.cmd?.close();
    for (const p of this.extra) p.close();
    this.extra = [];
  }

  private attach(port: Port, isCmd: boolean) {
    const sp = new LineSplitter();
    port.onData((c) => {
      for (const line of sp.push(c)) {
        log.debug(`${isCmd ? 'RX' : 'RX2'}: ${line}`);
        const u = parseUrc(line);
        // Calls and DTMF come from the command port; call progress (^ORIG/^CONN/^CEND) from any port.
        if (u && (isCmd || ['orig', 'conf', 'conn', 'cend'].includes(u.kind))) this.emit('urc', u);
        if (isCmd && this.waiter) this.waiter(line);
      }
    });
  }

  // One AT command at a time; resolves with every line up to the final result code (or what came before the timeout).
  at(command: string, timeoutMs = 3000): Promise<string> {
    const run = () => new Promise<string>((resolve) => {
      const lines: string[] = [];
      this.opSince = Date.now();
      const done = () => { clearTimeout(t); this.waiter = null; this.opSince = 0; resolve(lines.join('\n')); };
      const t = setTimeout(done, timeoutMs);
      this.waiter = (line) => { lines.push(line); if (FINAL.test(line)) done(); };
      log.debug(`TX: ${command}`);
      this.cmd.write(`${command}\r`);
    });
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => {});
    return p;
  }

  async init(): Promise<void> {
    for (const c of ['ATZ', 'ATE0', 'AT+CMEE=1', 'AT+CLIP=1', 'AT+CRC=1', 'AT+CVHU=0', 'AT+DDET=1', 'AT+CCWA=1']) {
      const r = await this.at(c, 3000);
      if (!/OK/.test(r)) log.warn(`init ${c}: ${r || 'no answer'}`);
    }
    log.info('modem initialized');
  }
}

export function normalizeNumber(n: string): string {
  const d = n.replace('+38', '').replace(/[+\s-]/g, '');
  return d.length > 10 ? d.slice(-10) : d;
}
