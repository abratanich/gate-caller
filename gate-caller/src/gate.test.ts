import { test, expect } from 'bun:test';
import { Modem, parseUrc, type Port, type PortFactory } from './modem';
import { Gate } from './gate';
import { Line } from './line';
import { VoiceSession, FRAME, type Client } from './voice';

const enc = new TextEncoder();
const dec = new TextDecoder();

function fakeModem() {
  const ports = new Map<string, { writes: (string | Uint8Array)[]; emit: (s: string | Uint8Array) => void; closed: boolean; exit: () => void }>();
  const factory: PortFactory = (path) => {
    const listeners: ((c: Uint8Array) => void)[] = [];
    let exit!: () => void;
    const exited = new Promise<number>((r) => { exit = () => r(0); });
    const st = { writes: [] as (string | Uint8Array)[], emit: (s: string | Uint8Array) => { const b = typeof s === 'string' ? enc.encode(s) : s; for (const l of listeners) l(b); }, closed: false, exit };
    ports.set(path, st);
    const port: Port = {
      write(d) {
        st.writes.push(d);
        // AT commands on an AT port are answered OK
        if (typeof d === 'string' && d.startsWith('AT') && path !== '/a') queueMicrotask(() => st.emit('\r\nOK\r\n'));
      },
      onData(fn) { listeners.push(fn); },
      close() { st.closed = true; },
      exited,
    };
    return port;
  };
  const m = new Modem({ cmdPath: '/c', extraPaths: ['/x'], baud: 115200, factory });
  m.open();
  const cmds = () => ports.get('/c')!.writes.filter((w): w is string => typeof w === 'string').map((s) => s.trim());
  return { m, ports, factory, cmds, urc: (s: string, port = '/c') => ports.get(port)!.emit(`\r\n${s}\r\n`) };
}

const until = async (f: () => boolean, ms = 2000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error('timeout'); await Bun.sleep(5); } };

function setup() {
  const f = fakeModem();
  const line = new Line();
  const events: [string, any][] = [];
  const notify = (e: string, d: any = {}) => events.push([e, d]);
  const gate = new Gate(f.m, { allowed: [{ number: '+380671112233', name: 'Owner' }], gateNumber: '0501234567', ringDurationS: 0.1, postHangupDelayS: 0 }, line, notify);
  f.m.on('urc', (u) => gate.onUrc(u));
  return { ...f, line, events, gate, notify };
}

function client() {
  const msgs: any[] = []; const bin: Uint8Array[] = []; let closed = false;
  const c: Client = { json: (x) => msgs.push(x), binary: (d) => bin.push(d), close: () => { closed = true; } };
  return { c, msgs, bin, closed: () => closed };
}

test('parseUrc reads the codes the gate and the voice line use', () => {
  expect(parseUrc('+CLIP: "+380671112233",145,,,,0')).toEqual({ kind: 'clip', number: '+380671112233' });
  expect(parseUrc('+CCWA: "0671112233",129,1')).toEqual({ kind: 'ccwa', number: '0671112233' });
  expect(parseUrc('^CONN:1,0')).toEqual({ kind: 'conn' });
  expect(parseUrc('^CEND:1,24,29,16')).toEqual({ kind: 'cend', cause: '1,24,29,16' });
  expect(parseUrc('RING')).toEqual({ kind: 'ring' });
  expect(parseUrc('^RSSI:15')).toBeNull();
});

test('an allowed caller is hung up on and the gate is rung', async () => {
  const s = setup();
  s.urc('RING'); s.urc('+CLIP: "0671112233",129,,,,0');
  await until(() => s.events.some(([e]) => e === 'gate_opened'));
  expect(s.cmds()).toEqual(['ATH', 'ATD0501234567;', 'ATH']);
  expect(s.events.find(([e]) => e === 'gate_opened')![1].caller_name).toBe('Owner');
  expect(s.line.owner).toBe('idle');
});

test('a stranger is rejected and the gate is not rung', async () => {
  const s = setup();
  s.urc('RING'); s.urc('+CLIP: "0991234567",129,,,,0');
  await until(() => s.events.some(([e]) => e === 'call_rejected'));
  expect(s.cmds()).toEqual(['ATH']);
});

test('POST /call queue rings the target and counts a gate opening', async () => {
  const s = setup();
  s.gate.enqueue('0501234567', 0.05, 'Button');
  await until(() => s.events.some(([e]) => e === 'gate_opened'));
  expect(s.cmds()).toContain('ATD0501234567;');
  expect(s.events.find(([e]) => e === 'gate_opened')![1].caller_name).toBe('Button');
});

test('a voice call streams paced 320-byte frames both ways and ends on ^CEND', async () => {
  const s = setup();
  const k = client();
  const v = new VoiceSession(s.m, { audioPath: '/a', baud: 115200, maxMinutes: 1, answerTimeoutS: 5, factory: s.factory }, s.line, k.c, s.notify);
  await v.dial('0670000001');
  expect(s.line.owner).toBe('voice');
  s.urc('^CONN:1,0', '/x');
  await until(() => k.msgs.some((m) => m.event === 'answered'));
  expect(s.cmds()).toContain('AT^DDSETEX=2');
  v.feed(new Uint8Array(FRAME * 2 + 100).fill(7));
  await Bun.sleep(120);
  const audio = s.ports.get('/a')!.writes as Uint8Array[];
  expect(audio.length).toBeGreaterThanOrEqual(3);
  expect(audio.every((w) => w.length === FRAME)).toBe(true);
  expect(audio.filter((w) => w[0] === 7).length).toBe(2); // the two whole frames fed; silence around them
  s.ports.get('/a')!.emit(new Uint8Array(640).fill(3));
  expect(k.bin.length).toBe(1);
  s.urc('^CEND:1,24,29,16', '/x');
  await until(() => k.closed());
  expect(k.msgs.at(-1)).toEqual({ event: 'ended', reason: 'remote_hangup' });
  expect(s.line.owner).toBe('idle');
  expect(s.ports.get('/a')!.closed).toBe(true);
});

test('the line is refused to a second voice call', async () => {
  const s = setup();
  const a = client(), b = client();
  await new VoiceSession(s.m, { audioPath: '/a', baud: 115200, maxMinutes: 1, answerTimeoutS: 5, factory: s.factory }, s.line, a.c, s.notify).dial('0670000001');
  await new VoiceSession(s.m, { audioPath: '/a', baud: 115200, maxMinutes: 1, answerTimeoutS: 5, factory: s.factory }, s.line, b.c, s.notify).dial('0670000002');
  expect(b.msgs).toEqual([{ event: 'error', error: 'busy' }]);
});

test('the gate takes the line from a voice call', async () => {
  const s = setup();
  const k = client();
  const v = new VoiceSession(s.m, { audioPath: '/a', baud: 115200, maxMinutes: 1, answerTimeoutS: 5, factory: s.factory }, s.line, k.c, s.notify);
  await v.dial('0670000001');
  s.urc('^CONN:1,0', '/x');
  await until(() => k.msgs.some((m) => m.event === 'answered'));
  s.urc('+CCWA: "0671112233",129,1');
  await until(() => s.events.some(([e]) => e === 'gate_opened'));
  expect(k.msgs.find((m) => m.event === 'ended')?.reason).toBe('preempted_by_gate');
  const c = s.cmds();
  expect(c.indexOf('AT+CHUP')).toBeLessThan(c.indexOf('ATD0501234567;'));
});

test('a stranger waiting behind a voice call is dropped without ending it', async () => {
  const s = setup();
  const k = client();
  const v = new VoiceSession(s.m, { audioPath: '/a', baud: 115200, maxMinutes: 1, answerTimeoutS: 5, factory: s.factory }, s.line, k.c, s.notify);
  await v.dial('0670000001');
  s.urc('^CONN:1,0', '/x');
  await until(() => k.msgs.some((m) => m.event === 'answered'));
  s.urc('+CCWA: "0991234567",129,1');
  await until(() => s.events.some(([e]) => e === 'call_rejected'));
  expect(s.cmds()).toContain('AT+CHLD=0');
  expect(k.msgs.some((m) => m.event === 'ended')).toBe(false);
  expect(s.line.owner).toBe('voice');
  await v.end('client_hangup');
});

test('a bad number is refused before the line is taken', async () => {
  const s = setup();
  const k = client();
  await new VoiceSession(s.m, { audioPath: '/a', baud: 115200, maxMinutes: 1, answerTimeoutS: 5, factory: s.factory }, s.line, k.c, s.notify).dial('067;ATH');
  expect(k.msgs[0].error).toBe('bad number');
  expect(s.line.owner).toBe('idle');
});
