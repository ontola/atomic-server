import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getTimestampNow,
  isClockRefusal,
  learnServerClock,
  resetServerClock,
} from './commit.js';

/** The server's refusal sentences, shared with `lib/src/utils.rs`. */
const refusals = (
  JSON.parse(
    readFileSync(
      new URL('./clock_refusal_vectors.json', import.meta.url),
      'utf8',
    ),
  ) as { refusals: { name: string; sentence: string }[] }
).refusals;

const refusal = (name: string, values: Record<string, number>) =>
  refusals
    .find(r => r.name === name)!
    .sentence.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key]));

const NODE = 'https://node1.example';

describe('server clock', () => {
  afterEach(() => {
    resetServerClock();
    vi.useRealTimers();
  });

  it('signs in the server time after a future-timestamp refusal', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_790_772_131_511);

    // The refusal Joep's desktop got: its clock was 10.7 s ahead of node1.
    expect(
      learnServerClock(
        'Unauthorized. Authentication timestamp rejected. Commit CreatedAt timestamp must lie in the past. Check your clock. Timestamp now: 1790772120836 CreatedAt is: 1790772131511',
      ),
    ).toBe(true);
    expect(getTimestampNow()).toBe(1_790_772_120_836);

    vi.advanceTimersByTime(5_000);
    expect(getTimestampNow()).toBe(1_790_772_125_836);
  });

  it('ignores other errors and absurd offsets', () => {
    expect(learnServerClock('Parent of x not found')).toBe(false);
    expect(
      learnServerClock(
        'must lie in the past. Timestamp now: 1 CreatedAt is: 2',
      ),
    ).toBe(false);
    expect(Math.abs(getTimestampNow() - Date.now())).toBeLessThan(1_000);
  });

  it('reads every refusal the server writes', () => {
    expect(refusals.map(r => r.name).sort()).toEqual(['future', 'tooOld']);

    for (const r of refusals) {
      const message = refusal(r.name, {
        now: Date.now(),
        timestamp: Date.now(),
        age: 1,
        max: 1,
      });
      expect(isClockRefusal(new Error(message)), r.name).toBe(true);
      expect(learnServerClock(message, NODE), r.name).toBe(true);
    }
  });

  it('signs proofs for a server in its time after a too-old refusal, and nothing else', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_790_772_131_511);
    const serverNow = 1_790_772_131_511 + 10 * 60_000;

    const message = `Unauthorized. ${refusal('tooOld', {
      age: 600_000,
      max: 300_000,
      now: serverNow,
      timestamp: 1_790_772_131_511,
    })}`;

    // Without the server it came from there is nothing to adopt it for.
    expect(learnServerClock(message)).toBe(false);
    expect(learnServerClock(message, `${NODE}/`)).toBe(true);

    expect(getTimestampNow(`${NODE}#nonce`)).toBe(serverNow);
    expect(getTimestampNow(`${NODE}/drive/x`)).toBe(serverNow);
    // Commits and other servers keep the device's own time.
    expect(getTimestampNow()).toBe(1_790_772_131_511);
    expect(getTimestampNow('https://other.example')).toBe(1_790_772_131_511);
    expect(getTimestampNow('did:ad:agent:abc')).toBe(1_790_772_131_511);
  });

  it('is not a clock refusal when the sentence is something else', () => {
    expect(isClockRefusal(new Error('Unauthorized'))).toBe(false);
    expect(isClockRefusal('Timestamp is too old')).toBe(false);
  });
});
