# Gate Caller — Home Assistant Add-on Repository

GSM modem gate opener for Home Assistant.

## Installation

1. In Home Assistant go to **Settings → Add-ons → Add-on Store**
2. Click **⋮** (top right) → **Repositories**
3. Add: `https://github.com/abratanich/gate-caller`
4. Find **Gate Caller** in the store and install
5. Configure allowed numbers and gate number in addon settings
6. Start the addon

## How it works

1. Someone calls your modem number from an allowed phone number
2. Addon answers, waits for DTMF "1" (press 1 to confirm)
3. Hangs up the incoming call
4. Dials the gate number (gate opens when it receives a call)
5. Hangs up after configured duration

## Requirements

- GSM modem (Huawei E169/E173/E220 or compatible) connected via USB
- SIM card with voice calls enabled

## Voice line (3.0+)

A trusted client (a house robot, a voice assistant) can place calls through the same modem. It opens
`ws://<ha-host>:<api_port>/voice` with a Home Assistant access token (or `voice_token`, when set) in the
`x-voice-token` header, sends
`{"dial":"<number>"}` and, after the `answered` event, exchanges the call audio as binary
PCM 8 kHz s16le mono. The gate always wins: a gate request hangs up a voice call first.

Needs a modem with voice enabled (`AT^CVOICE?` answers `^CVOICE:0,...`), e.g. Huawei E1750/E173,
whose voice port is `/dev/ttyUSB1` and second AT port `/dev/ttyUSB2`.
