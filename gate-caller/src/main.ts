// Gate Caller 3: the gate opener of 2.x (same options, MQTT entities, HTTP API) plus a voice line for a remote speaker.
import mqtt from 'mqtt';
import { timingSafeEqual } from 'node:crypto';
import { realpathSync, existsSync } from 'node:fs';
import { Modem } from './modem';
import { Gate } from './gate';
import { Line } from './line';
import { VoiceSession, type Client } from './voice';
import { log, setLevel } from './log';

interface Options {
  modem_port: string; control_port?: string; audio_port?: string; modem_baud: number;
  allowed_numbers: { number: string; name: string }[]; gate_number: string;
  gate_ring_duration: number; post_hangup_delay: number; api_port: number;
  mqtt_host: string; mqtt_port: number; mqtt_user: string; mqtt_pass: string; log_level: string;
  voice_token?: string; voice_max_minutes?: number; voice_enabled?: boolean; ha_url?: string;
}

const o: Options = await Bun.file(process.env.OPTIONS_PATH ?? '/data/options.json').json();
setLevel(o.log_level);
const allowed = (o.allowed_numbers ?? []).filter((a) => a?.number);
if (!allowed.length) { log.error('No allowed numbers configured! Set them in addon settings.'); process.exit(1); }
if (!o.gate_number) { log.error('Gate number not configured! Set it in addon settings.'); process.exit(1); }

const TOPIC = 'gate_caller';
const now = () => new Date().toLocaleString('sv-SE').slice(0, 19);

// --- MQTT, HA discovery: the same entities as 2.x, plus the voice line state
let client: mqtt.MqttClient | null = null;
const device = { identifiers: ['gate_caller'], name: 'Gate Caller', model: 'GSM Modem Gate Opener', manufacturer: 'gate-caller' };
const pub = (t: string, v: unknown) => client?.publish(t, typeof v === 'string' ? v : JSON.stringify(v), { retain: true });
function discovery() {
  const cfg = (kind: string, id: string, c: Record<string, unknown>) => pub(`homeassistant/${kind}/gate_caller/${id}/config`, { ...c, device });
  cfg('sensor', 'last_call', { name: 'Gate Last Call', unique_id: 'gate_caller_last_call', state_topic: `${TOPIC}/last_call`, value_template: '{{ value_json.event }}', json_attributes_topic: `${TOPIC}/last_call`, icon: 'mdi:phone-incoming' });
  cfg('sensor', 'modem_status', { name: 'Gate Modem Status', unique_id: 'gate_caller_modem_status', state_topic: `${TOPIC}/status`, value_template: '{{ value_json.state }}', json_attributes_topic: `${TOPIC}/status`, icon: 'mdi:cellphone-wireless' });
  cfg('sensor', 'opens_today', { name: 'Gate Opens Today', unique_id: 'gate_caller_opens_today', state_topic: `${TOPIC}/opens_today`, json_attributes_topic: `${TOPIC}/opens_today/attrs`, icon: 'mdi:gate-open' });
  cfg('sensor', 'last_opener', { name: 'Gate Last Opener', unique_id: 'gate_caller_last_opener', state_topic: `${TOPIC}/last_opener`, value_template: "{{ value_json.name | default('—') }}", json_attributes_topic: `${TOPIC}/last_opener`, icon: 'mdi:account-check' });
  cfg('binary_sensor', 'calling', { name: 'Gate Calling', unique_id: 'gate_caller_calling', state_topic: `${TOPIC}/calling`, payload_on: 'ON', payload_off: 'OFF', device_class: 'opening', icon: 'mdi:gate' });
  cfg('binary_sensor', 'voice', { name: 'Voice Call', unique_id: 'gate_caller_voice', state_topic: `${TOPIC}/voice`, payload_on: 'ON', payload_off: 'OFF', icon: 'mdi:phone-in-talk' });
  log.info('MQTT HA Discovery published');
}
if (o.mqtt_host) {
  client = mqtt.connect(`mqtt://${o.mqtt_host}:${o.mqtt_port}`, { clientId: 'gate_caller', username: o.mqtt_user || undefined, password: o.mqtt_pass || undefined, reconnectPeriod: 5000 });
  client.on('connect', () => { log.info(`MQTT connected to ${o.mqtt_host}:${o.mqtt_port}`); discovery(); pub(`${TOPIC}/status`, { state: modem.alive ? 'online' : 'error', modem: o.modem_port }); });
  client.on('error', (e) => log.warn(`MQTT: ${e.message}`));
}

// --- events: call log, MQTT, HA event bus
const callLog: Record<string, string>[] = [];
let opensToday = 0, opensDate = '';
const opensLog: Record<string, string>[] = [];
function notify(event: string, data: Record<string, unknown> = {}) {
  callLog.unshift({ time: now(), event, caller: String(data.caller ?? ''), target: String(data.number ?? data.target ?? ''), result: event });
  callLog.length = Math.min(callLog.length, 50);
  const payload = { event, time: now(), ...data };
  pub(`${TOPIC}/last_call`, payload);
  const today = now().slice(0, 10);
  if (today !== opensDate) { opensToday = 0; opensDate = today; opensLog.length = 0; }
  if (event === 'gate_opened') {
    opensToday++;
    const e = { time: payload.time, caller: String(data.caller ?? ''), name: String(data.caller_name || data.caller || 'unknown') };
    opensLog.unshift(e); opensLog.length = Math.min(opensLog.length, 30);
    pub(`${TOPIC}/opens_today/attrs`, { last_caller: e.caller, last_name: e.name, last_time: e.time, today: opensLog });
    pub(`${TOPIC}/last_opener`, e);
  }
  pub(`${TOPIC}/opens_today`, String(opensToday));
  if (event === 'calling' && data.number === o.gate_number) pub(`${TOPIC}/calling`, 'ON');
  else if (['gate_opened', 'call_completed', 'call_failed'].includes(event)) pub(`${TOPIC}/calling`, 'OFF');
  if (event === 'voice_dialing') pub(`${TOPIC}/voice`, 'ON');
  else if (event === 'voice_ended') pub(`${TOPIC}/voice`, 'OFF');
  if (event === 'daemon_started' || event === 'modem_reconnected') pub(`${TOPIC}/status`, { state: 'online', modem: o.modem_port });
  else if (event === 'modem_error') pub(`${TOPIC}/status`, { state: 'error', ...payload });
  const token = process.env.SUPERVISOR_TOKEN;
  if (token) fetch('http://supervisor/core/api/events/gate_caller', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ ...payload, timestamp: new Date().toISOString() }), signal: AbortSignal.timeout(5000) }).catch(() => {});
}

// --- modem
// Ports by real device: the stock config names the AT port by-id (…-if02-port0), which is the same device as /dev/ttyUSB2.
const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };
const sibling = (iface: string) => /-if0\d-port0$/.test(o.modem_port) ? o.modem_port.replace(/-if0\d-port0$/, `-if${iface}-port0`) : '';
const audioPort = o.audio_port || sibling('01') || '/dev/ttyUSB1';
const controlPort = o.control_port || sibling('02') || '/dev/ttyUSB2';
const extra = [controlPort].filter((p) => existsSync(p) && real(p) !== real(o.modem_port) && real(p) !== real(audioPort));
log.info(`ports: AT ${o.modem_port} (${real(o.modem_port)}), audio ${audioPort} (${real(audioPort)}), extra ${extra.join(', ') || 'none'}`);
const modem = new Modem({ cmdPath: o.modem_port, extraPaths: extra, baud: o.modem_baud });
const line = new Line();
const gate = new Gate(modem, { allowed, gateNumber: o.gate_number, ringDurationS: o.gate_ring_duration, postHangupDelayS: o.post_hangup_delay }, line, notify);
modem.on('urc', (u) => gate.onUrc(u));

let reconnecting = false;
async function reconnect(why: string) {
  if (reconnecting) return;
  reconnecting = true;
  log.warn(`modem: ${why}, reconnecting`);
  notify('modem_error', { error: why });
  for (let i = 1; i <= 5; i++) {
    modem.close();
    await Bun.sleep(3000);
    try {
      modem.open();
      await modem.init();
      if (/OK/.test(await modem.at('AT', 3000))) { notify('modem_reconnected'); reconnecting = false; return; }
    } catch (e) { log.error(`reconnect ${i}: ${e}`); }
  }
  log.error('cannot recover the modem, exiting for a supervisor restart');
  process.exit(1);
}
modem.on('lost', () => void reconnect('port closed'));

modem.open();
await modem.init();

// Health: an idle modem must answer AT; three misses in a row reopen it.
let misses = 0;
setInterval(async () => {
  if (line.owner !== 'idle' || reconnecting) return;
  if (/OK/.test(await modem.at('AT', 3000))) misses = 0;
  else if (++misses >= 3) { misses = 0; void reconnect('health check failed'); }
}, 30_000);

// Watchdog: a gate operation that holds the line far longer than any legal call means the modem wedged mid-call.
const LOCK_MAX_MS = (o.gate_ring_duration + 60) * 1000;
setInterval(() => {
  const held = line.owner === 'gate' ? Date.now() - line.since : modem.heldFor();
  if (held > LOCK_MAX_MS) { log.error(`line held ${Math.round(held / 1000)}s, modem wedged, forcing restart`); notify('modem_error', { error: 'line stuck, restarting' }); process.exit(1); }
}, 5000);

// --- HTTP API (2.x) and the voice WebSocket
type WsData = { session: VoiceSession | null };
// Voice is opened by voice_token when one is set, otherwise by any valid Home Assistant access token (checked
// against the local core API): whoever holds one already runs the house, so the line asks no new secret.
const voiceOn = o.voice_enabled !== false;
// Where the core API answers differs per install (plain 8123, or TLS on 443/8123 when HA serves its own certificate):
// the candidates are tried once and the first that answers is kept. Local TLS is not verified (the name is a LAN name).
const HA_CANDIDATES = [o.ha_url, 'http://127.0.0.1:8123', 'https://127.0.0.1:8123', 'https://127.0.0.1', 'http://homeassistant:8123', 'http://172.30.32.1:8123']
  .filter((u): u is string => !!u).map((u) => u.replace(/\/$/, ''));
let haUrl: string | null = null;
async function findHa(): Promise<string | null> {
  for (const u of HA_CANDIDATES) {
    try {
      const r = await fetch(`${u}/api/`, { signal: AbortSignal.timeout(3000), tls: { rejectUnauthorized: false } } as RequestInit);
      if (r.status === 401 || r.ok) { log.info(`voice auth: Home Assistant API at ${u}`); return u; }
    } catch {}
  }
  log.warn(`voice auth: no Home Assistant API at ${HA_CANDIDATES.join(', ')}`);
  return null;
}
const okTokens = new Map<string, number>(); // sha256 of a checked HA token -> valid until
async function voiceAuthorized(token: string): Promise<boolean> {
  if (!token) return false;
  if (o.voice_token) {
    const a = new TextEncoder().encode(token), b = new TextEncoder().encode(o.voice_token);
    return a.length === b.length && timingSafeEqual(a, b);
  }
  const key = new Bun.CryptoHasher('sha256').update(token).digest('hex');
  if ((okTokens.get(key) ?? 0) > Date.now()) return true;
  haUrl ??= await findHa();
  if (!haUrl) return false;
  try {
    const r = await fetch(`${haUrl}/api/`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000), tls: { rejectUnauthorized: false } } as RequestInit);
    if (r.ok) { okTokens.set(key, Date.now() + 10 * 60_000); return true; }
  } catch (e) { log.warn(`voice auth: HA unreachable at ${haUrl}: ${e}`); haUrl = null; }
  return false;
}
Bun.serve<WsData, never>({
  hostname: '0.0.0.0',
  port: o.api_port,
  async fetch(req, server) {
    const url = new URL(req.url);
    const json = (code: number, body: unknown) => Response.json(body, { status: code });
    if (url.pathname === '/voice') {
      if (!voiceOn) return json(403, { error: 'voice disabled' });
      const got = req.headers.get('x-voice-token') ?? (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
      if (!(await voiceAuthorized(got))) return json(401, { error: 'unauthorized' });
      return server.upgrade(req, { data: { session: null } }) ? undefined : json(400, { error: 'websocket expected' });
    }
    if (req.method === 'GET' && url.pathname === '/health') return json(200, { status: 'ok', modem: o.modem_port, queue: gate.queue.length, mqtt: !!client?.connected, line: line.owner, voice: voiceOn });
    if (req.method === 'GET' && url.pathname === '/queue') return json(200, { queue: gate.queue, length: gate.queue.length });
    if (req.method === 'GET' && url.pathname === '/log') return json(200, { log: callLog, total: callLog.length });
    if (req.method === 'POST' && url.pathname === '/call') {
      let body: any;
      try { body = await req.json(); } catch { return json(400, { error: 'invalid json' }); }
      const target = String(body?.target ?? ''), duration = Number(body?.duration ?? o.gate_ring_duration), callerName = String(body?.caller_name ?? '').trim();
      if (!target) return json(400, { error: 'target number required' });
      const position = gate.enqueue(target, duration, callerName);
      log.info(`API: queued call to ${target} (${duration}s), by='${callerName || '-'}', position #${position}`);
      return json(200, { status: 'queued', target, duration, caller_name: callerName, position });
    }
    return json(404, { error: 'not found' });
  },
  websocket: {
    async message(ws, msg) {
      const s = ws.data.session;
      if (typeof msg !== 'string') { s?.feed(new Uint8Array(msg)); return; }
      let m: any;
      try { m = JSON.parse(msg); } catch { return; }
      if (m.dial && !s) {
        const c: Client = { json: (x) => ws.send(JSON.stringify(x)), binary: (d) => ws.sendBinary(d), close: () => ws.close() };
        ws.data.session = new VoiceSession(modem, { audioPath: audioPort, baud: o.modem_baud, maxMinutes: o.voice_max_minutes ?? 15, answerTimeoutS: 60 }, line, c, notify);
        await ws.data.session.dial(String(m.dial));
      } else if (m.hangup) await s?.end('client_hangup');
      else if (m.flush) s?.flush();
      else if (m.dtmf) await s?.dtmf(String(m.dtmf));
    },
    close(ws) { void ws.data.session?.end('client_closed'); },
  },
});

log.info(`Gate Caller 3 up: modem ${o.modem_port}, API :${o.api_port}, voice ${voiceOn ? 'on' : 'off'}`);
notify('daemon_started');

for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => { pub(`${TOPIC}/status`, { state: 'offline' }); modem.close(); setTimeout(() => process.exit(0), 300); });
