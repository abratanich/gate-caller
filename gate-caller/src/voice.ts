// A voice call for a remote speaker (the house robot): it dials, and once the other side answers it streams the call
// audio both ways as PCM 8 kHz s16le mono over the WebSocket. The modem wants exactly one 320-byte frame every 20 ms
// on its audio port: bursts reset the stick (seen 07.12.2026), so frames are paced here and silence fills the gaps.
import type { Modem, PortFactory, Port, Urc } from './modem';
import { socatPort } from './modem';
import type { Line } from './line';
import type { Notify } from './gate';
import { log } from './log';

export const FRAME = 320; // 20 ms at 8 kHz, 16 bit
const MAX_QUEUE = 50 * 30; // 30 s of audio waiting to be played

export interface Client {
  json(msg: Record<string, unknown>): void;
  binary(data: Uint8Array): void;
  close(): void;
}

export interface VoiceOptions { audioPath: string; baud: number; maxMinutes: number; answerTimeoutS: number; factory?: PortFactory }

export class VoiceSession {
  private ended: Promise<void> | null = null;
  private answered = false;
  private audio: Port | null = null;
  private queue: Uint8Array[] = [];
  private pending = new Uint8Array(0);
  private timers: ReturnType<typeof setTimeout>[] = [];
  private off: (() => void) | null = null;

  constructor(private m: Modem, private o: VoiceOptions, private line: Line, private client: Client, private notify: Notify) {}

  async dial(number: string): Promise<void> {
    if (!/^\+?\d{3,15}$/.test(number)) { this.client.json({ event: 'error', error: 'bad number' }); this.client.close(); return; }
    if (!this.line.takeForVoice(this)) { this.client.json({ event: 'error', error: 'busy' }); this.client.close(); return; }
    const onUrc = (u: Urc) => {
      if (u.kind === 'conn' && !this.answered) void this.onAnswered();
      else if (u.kind === 'cend') void this.end(this.answered ? 'remote_hangup' : 'not_answered');
      else if (u.kind === 'busy') void this.end('busy');
      else if (u.kind === 'noanswer') void this.end('no_answer');
      else if (u.kind === 'nocarrier') void this.end(this.answered ? 'remote_hangup' : 'not_answered');
    };
    this.m.on('urc', onUrc);
    this.off = () => this.m.off('urc', onUrc);
    log.info(`voice: dialing ${number}`);
    this.notify('voice_dialing', { number });
    this.client.json({ event: 'dialing' });
    this.timers.push(setTimeout(() => { if (!this.answered) void this.end('no_answer'); }, this.o.answerTimeoutS * 1000));
    this.timers.push(setTimeout(() => void this.end('max_duration'), this.o.maxMinutes * 60_000));
    const r = await this.m.at(`ATD${number};`, 10000);
    if (/ERROR/.test(r)) await this.end('dial_error');
  }

  private async onAnswered() {
    this.answered = true;
    await this.m.at('AT^DDSETEX=2', 3000);
    if (this.ended) return;
    try { this.audio = (this.o.factory ?? socatPort)(this.o.audioPath, this.o.baud, { direct: true }); }
    catch (e) { log.error(`voice: audio port: ${e}`); await this.end('audio_error'); return; }
    this.audio.onData((c) => this.client.binary(c));
    this.audio.exited.then(() => { if (!this.ended) void this.end('audio_lost'); });
    log.info('voice: answered, audio up');
    this.notify('voice_answered');
    this.client.json({ event: 'answered' });
    void this.pace();
  }

  private async pace() {
    const silence = new Uint8Array(FRAME);
    const start = performance.now();
    let speech = 0, lag = 0, i = 0;
    for (; !this.ended && this.audio; i++) {
      const f = this.queue.shift();
      if (f) speech++;
      this.audio.write(f ?? silence);
      const wait = start + (i + 1) * 20 - performance.now();
      if (wait > 0) await Bun.sleep(wait); else lag = Math.max(lag, -wait);
    }
    log.info(`voice: played ${i} frames (${speech} of speech) in ${((performance.now() - start) / 1000).toFixed(1)} s, worst lag ${Math.round(lag)} ms`);
  }

  // Audio from the client, any chunk size: cut to frames and queued.
  feed(data: Uint8Array) {
    if (!this.answered || this.ended) return;
    const all = new Uint8Array(this.pending.length + data.length);
    all.set(this.pending); all.set(data, this.pending.length);
    let o = 0;
    for (; o + FRAME <= all.length; o += FRAME) this.queue.push(all.slice(o, o + FRAME));
    this.pending = all.slice(o);
    if (this.queue.length > MAX_QUEUE) this.queue.splice(0, this.queue.length - MAX_QUEUE);
  }

  // Drops what is queued to play (the speaker was interrupted).
  flush() { this.queue = []; this.pending = new Uint8Array(0); }

  async dtmf(digit: string) {
    if (this.answered && !this.ended && /^[0-9*#A-D]$/.test(digit)) await this.m.at(`AT^DTMF=1,${digit}`, 3000);
  }

  end(reason: string): Promise<void> {
    if (this.ended) return this.ended;
    this.ended = (async () => {
      for (const t of this.timers) clearTimeout(t);
      this.off?.();
      this.audio?.close();
      this.audio = null;
      await this.m.at('AT+CHUP', 3000); // harmless when the call is already gone
      log.info(`voice: ended (${reason})`);
      this.notify('voice_ended', { reason });
      this.client.json({ event: 'ended', reason });
      this.client.close();
      this.line.release('voice');
    })();
    return this.ended;
  }
}
