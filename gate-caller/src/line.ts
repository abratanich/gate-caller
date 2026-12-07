// Who holds the one voice line of the modem. The gate always wins: a voice call is hung up when the gate needs the line.
export interface Preemptible { end(reason: string): Promise<void> }

export class Line {
  owner: 'idle' | 'gate' | 'voice' = 'idle';
  since = 0;
  private voice: Preemptible | null = null;

  takeForVoice(s: Preemptible): boolean {
    if (this.owner !== 'idle') return false;
    this.owner = 'voice'; this.voice = s; this.since = Date.now();
    return true;
  }

  async takeForGate(): Promise<void> {
    if (this.owner === 'voice' && this.voice) await this.voice.end('preempted_by_gate');
    this.owner = 'gate'; this.voice = null; this.since = Date.now();
  }

  release(who: 'gate' | 'voice') {
    if (this.owner !== who) return;
    this.owner = 'idle'; this.voice = null; this.since = 0;
  }
}
