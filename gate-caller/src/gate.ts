// The gate opener, behaviour unchanged from 2.x: an allowed caller is hung up on and the gate number is rung;
// anything else is rejected; HA queues calls through POST /call. It takes the line from a voice call when it needs it.
import type { Modem, Urc } from './modem';
import { normalizeNumber } from './modem';
import type { Line } from './line';
import { log } from './log';

export type Notify = (event: string, data?: Record<string, unknown>) => void;

export interface GateOptions {
  allowed: { number: string; name: string }[];
  gateNumber: string;
  ringDurationS: number;
  postHangupDelayS: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Gate {
  queue: { target: string; duration: number; callerName: string }[] = [];
  private chain: Promise<unknown> = Promise.resolve();
  private ringing = false;
  private lastCaller = { n: '', t: 0 };
  private callEnd: (() => void) | null = null;

  constructor(private m: Modem, private o: GateOptions, private line: Line, private notify: Notify) {}

  callerName(caller: string): string {
    const c = normalizeNumber(caller);
    for (const a of this.o.allowed) if (a.number && normalizeNumber(a.number) === c) return a.name || caller;
    return '';
  }

  onUrc(u: Urc) {
    if (u.kind === 'ring') this.ringing = true;
    if (u.kind === 'nocarrier' || u.kind === 'busy' || u.kind === 'noanswer' || u.kind === 'cend') { this.ringing = false; this.callEnd?.(); }
    if (u.kind === 'clip' && this.ringing) { this.ringing = false; void this.onCaller(u.number, false); }
    if (u.kind === 'ccwa') void this.onCaller(u.number, true);
  }

  private async onCaller(caller: string, waiting: boolean) {
    const now = Date.now();
    if (this.lastCaller.n === caller && now - this.lastCaller.t < 5000) return;
    this.lastCaller = { n: caller, t: now };
    const name = this.callerName(caller);
    if (name) {
      log.info(`allowed: ${name} (${caller}), opening the gate`);
      this.notify('call_received', { caller, caller_name: name, allowed: true });
      await this.exclusive(async () => {
        await this.m.at('ATH', 3000);
        await sleep(this.o.postHangupDelayS * 1000);
        if (await this.callNumber(this.o.gateNumber, this.o.ringDurationS)) this.notify('gate_opened', { caller, caller_name: name, target: this.o.gateNumber });
      });
    } else {
      log.warn(`rejected caller: ${caller}`);
      // A stranger waiting behind a voice call is dropped without touching the call in progress.
      await this.m.at(waiting ? 'AT+CHLD=0' : 'ATH', 3000);
      this.notify('call_rejected', { caller });
    }
  }

  // Runs fn with the line, one gate operation at a time.
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = async () => {
      await this.line.takeForGate();
      try { return await fn(); } finally { this.line.release('gate'); }
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => {});
    return p;
  }

  async callNumber(number: string, durationS: number): Promise<boolean> {
    log.info(`calling ${number} for ${durationS}s`);
    this.notify('calling', { number });
    const r = await this.m.at(`ATD${number};`, 10000);
    if (/ERROR/.test(r)) {
      log.error(`call failed: ${r}`);
      this.notify('call_failed', { number, error: r });
      return false;
    }
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => { this.callEnd = null; resolve(); }, durationS * 1000);
      this.callEnd = () => { clearTimeout(t); this.callEnd = null; resolve(); };
    });
    await this.m.at('ATH', 3000);
    this.notify('call_completed', { number });
    return true;
  }

  enqueue(target: string, duration: number, callerName: string): number {
    this.queue.push({ target, duration, callerName });
    const position = this.queue.length;
    void this.exclusive(async () => {
      const task = this.queue.shift();
      if (!task) return;
      let ok = false;
      try { ok = await this.callNumber(task.target, task.duration); }
      catch (e) { this.notify('call_failed', { number: task.target, error: String(e) }); }
      if (ok && this.o.gateNumber && task.target === this.o.gateNumber)
        this.notify('gate_opened', { caller: task.callerName || 'api', caller_name: task.callerName || 'HA API', target: this.o.gateNumber });
      await sleep(1000);
    });
    return position;
  }
}
