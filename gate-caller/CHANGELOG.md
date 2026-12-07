# Changelog

## 3.1.3

- The Voice Token help text said an empty token disables the voice line; since 3.1.0 an empty token means
  any valid Home Assistant access token opens it (Voice Line switches it off).

## 3.1.2

- Fix: call audio played stretched (slow, low voice): frames went to the modem through the socat pipe,
  which merged them into bursts. The audio port is now written directly, one 320-byte frame per write
  (opened without O_CREAT, so a missing device never becomes a file in /dev). socat still reads it.
- The end of a voice call logs frames played, speech frames, elapsed time and the worst pacing lag.

## 3.1.1

- Fix: voice auth looked for the core API only at `http://127.0.0.1:8123`; an install that serves
  HA over its own TLS (443 or 8123) refused every client. The addon now tries the usual local
  addresses once (plain and TLS, `ha_url` first) and keeps the first that answers.

## 3.1.0

- Voice auth without a new secret: with `voice_token` empty, `/voice` accepts any valid Home Assistant
  access token (header `x-voice-token` or `Authorization: Bearer`), checked against the local core API
  (`ha_url`, default `http://127.0.0.1:8123`) and cached for 10 minutes. `voice_enabled` (default on)
  turns the line off. The token is no longer accepted in the URL.

## 3.0.1

- Fix: the AT port named by-id (`…-if02-port0`) is the same device as `/dev/ttyUSB2`, and 3.0.0 opened it
  twice, so the two readers stole each other's modem answers. Ports are now compared by real path;
  `audio_port`/`control_port` default to the by-id siblings (`-if01`/`-if02`) of `modem_port`.

## 3.0.0

- Rewritten in TypeScript on Bun (Python removed). Gate behaviour, options,
  MQTT entities and the HTTP API (`POST /call`, `/health`, `/queue`, `/log`) are unchanged.
- New: voice line. A client opens `ws://<host>:<api_port>/voice` with the
  `voice_token` (header `x-voice-token` or `?token=`), sends `{"dial":"<number>"}` and gets
  `dialing` / `answered` / `ended` events; after `answered` the call audio flows both ways as
  binary PCM 8 kHz s16le mono. `{"hangup":true}`, `{"flush":true}`, `{"dtmf":"1"}` are accepted.
  The modem wants exactly one 320-byte frame every 20 ms on its audio port (bursts reset the
  stick), so the addon paces the frames and fills gaps with silence.
- The gate always wins the line: an allowed caller (also as a waiting call, `+CCWA`) or a queued
  `/call` hangs up a voice call first. A stranger waiting behind a voice call is dropped (`AT+CHLD=0`).
- New options: `control_port` (second AT port, read for `^CONN`/`^CEND`), `audio_port`,
  `voice_token` (empty disables voice), `voice_max_minutes`. New binary sensor "Voice Call".
- "Gate Calling" now turns on while the gate number is rung (2.x never set it ON).
- Architectures: amd64 and aarch64 (Bun has no 32-bit build).

## 2.2.3

- Add: serial-lock watchdog. If a modem operation silently blocks *inside* the
  serial lock (hangs without raising — the one case the exception handling in
  2.2.2 can't catch), a background watchdog detects the lock being held longer
  than `GATE_RING_DURATION + 60s` and forces a restart (`os._exit`), so the
  Supervisor Watchdog / `boot: auto` respawns a healthy addon instead of it
  staying wedged. Requires the addon "Watchdog" toggle enabled to auto-restart.
- `_serial_lock` is now a `TrackedLock` that records how long it has been held
  (drop-in for the previous `threading.Lock`).

## 2.2.2

- Fix: the `_call_worker` thread died on the first modem error (e.g.
  `SerialException: device reports readiness to read but returned no data —
  multiple access on port`), silently stalling the call queue. HTTP `POST /call`
  requests from Home Assistant automations were queued forever and the gate
  stopped opening until a manual addon restart. The worker now survives call
  failures and keeps draining the queue.
- Fix: `main_loop` read the serial port without holding `_serial_lock`, racing
  with `_call_worker` — the direct cause of the "multiple access on port" error.
  Port reads are now serialized under the lock.
- `send_at` no longer crashes the calling thread on a transient read glitch; the
  error propagates to a handler that reconnects the modem instead.
- `main_loop` now also recovers from a bare `OSError` (USB modem I/O errors),
  not just `SerialException`.

## 2.2.0

- Fix: `gate_opened` event was never emitted — `Gate Opens Today` counter stayed at 0.
  It is now fired after a successful call to `GATE_NUMBER`.
- New MQTT sensors:
  - `Gate Last Opener` — state = name, attributes = caller number + time.
  - `Gate Opens Today` now exposes `json_attributes_topic` with
    `last_caller`, `last_name`, `last_time`, and `today` (list of today's opens,
    each with `{time, caller, name}`) — ready for a "Today's activity" card.
- Incoming CLIP flow passes the caller's name through to the gate open event.
- HTTP `POST /call` accepts an optional `caller_name` field; when the target
  matches `GATE_NUMBER` the open is attributed to that name (e.g. "Въезд button").

## 1.0.0

- Initial release
- Incoming call detection with CLIP (caller ID)
- Allowed numbers whitelist (configured via UI)
- DTMF "1" verification before opening
- Outgoing call to gate number
- HA events: gate_caller (call_received, gate_opened, gate_denied, call_rejected)
- Huawei E169/E173/E220 support
