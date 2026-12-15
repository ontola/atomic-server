export const speechRms = 0.003;
export const meterInterval = 100;
const bars = 20;
const quietAfter = 5000;

/** Two seconds of envelope only. No PCM or work on the React tree per frame. */
export class InputLevels {
  private peaks = Array.from({ length: bars }, () => ({ index: -1, level: 0 }));
  private lastFrame?: number;
  private lastSignal?: number;
  private heard = false;

  push(rms: number, at: number) {
    // The Mac delivers batches ~150 ms apart. Place each frame at its
    // sampling time, keeping only the loudest frame per 100 ms.
    const index = Math.floor(at / meterInterval);
    const peak = this.peaks[index % bars];

    if (peak.index !== index) {
      peak.index = index;
      peak.level = 0;
    }

    // Map -70…0 dBFS onto the meter so soft voices are still visible.
    const db = 20 * Math.log10(rms);
    const level = Math.min(100, Math.round(((db + 70) / 70) * 100));
    peak.level = Math.max(peak.level, level);
    this.lastFrame = at;
    if (rms > speechRms) this.heard = true;
    if (rms > 0) this.lastSignal = at;
  }

  read(since: number, now: number) {
    const end = Math.floor(now / meterInterval);
    const history = Array.from({ length: bars }, (_, i) => {
      const index = end - bars + 1 + i;
      const peak = this.peaks[index % bars];

      return peak?.index === index ? peak.level : 0;
    });
    const level = Math.max(...history.slice(-3));
    const stalled = now - (this.lastFrame ?? since) >= quietAfter;
    const silent = now - (this.lastSignal ?? since) >= quietAfter;
    const low = !this.heard && now - since >= quietAfter;

    return { level, history, stalled, silent, low };
  }
}
