import { expect, it } from 'vitest';
import { InputLevels, speechRms } from './meetingLevels';

it('keeps quiet input distinct from silence and missing frames, and clears the hint on recovery', () => {
  const mic = new InputLevels();
  expect(mic.read(0, 4900).stalled).toBe(false);
  expect(mic.read(0, 5000).stalled).toBe(true);
  mic.push(0, 5100);
  expect(mic.read(0, 5100)).toMatchObject({
    stalled: false,
    silent: true,
    level: 0,
  });
  mic.push(speechRms / 2, 5200);
  expect(mic.read(0, 5200)).toMatchObject({ silent: false, low: true });
  expect(mic.read(0, 5200).level).toBeGreaterThan(0);
  mic.push(0.1, 5300);
  expect(mic.read(0, 5300).low).toBe(false);
  expect(mic.read(0, 10300)).toMatchObject({ stalled: true, level: 0 });
});

it('bounds peaks and scrolls old audio out without replaying it on a later frame', () => {
  const mic = new InputLevels();
  mic.push(2, 5000);
  mic.push(0, 5032);
  mic.push(0.01, 5100);
  const reading = mic.read(5000, 5100);
  expect(reading.history.at(-2)).toBe(100);
  expect(reading.history.at(-1)).toBeGreaterThan(0);
  expect(reading.level).toBe(100);
  expect(mic.read(5000, 5400).level).toBe(0);
  mic.push(0, 9200);
  expect(mic.read(5000, 9200).history.every(v => v === 0)).toBe(true);
});
