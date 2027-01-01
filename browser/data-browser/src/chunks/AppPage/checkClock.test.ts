// @vitest-environment jsdom
// @wc-ignore-file
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { checkClock } from './checkClock.js';

const REAL = {
  Date,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  requestAnimationFrame,
  cancelAnimationFrame,
};
const real = { random: Math.random, now: performance.now };
const rest = () => new Promise(resolve => REAL.setTimeout(resolve));

const restore = () => {
  Object.assign(window, REAL);
  Math.random = real.random;
  performance.now = real.now;
};

beforeEach(restore);
afterEach(restore);

const five = () => Array.from({ length: 5 }, () => Math.random());

it('gives the same chance in every try, and another after opening again', () => {
  checkClock(1);
  const first = five();
  checkClock(1);
  expect(five()).toEqual(first);
  checkClock(2);
  const second = five();

  expect(new Set([...first, ...second]).size).toBe(10);
  expect([...first, ...second].every(n => n >= 0 && n < 1)).toBe(true);
});

it('runs an interval timer to its end at once, by any clock', async () => {
  const began = REAL.Date.now();
  const clock = checkClock(1);
  const [date, now] = [Date.now(), performance.now()];
  const heard: string[] = [];
  let left = 30;

  const ticking = setInterval(() => {
    if (--left > 0) return;
    clearInterval(ticking);
    heard.push(`rust ${Math.round((Date.now() - date) / 1000)}`);
    // Something the app waits for, before it goes on.
    void rest().then(() =>
      setTimeout(
        () => heard.push(`klaar ${new Date().valueOf() - date}`),
        9000,
      ),
    );
  }, 1000);
  setTimeout(() => heard.push('later'), 60_000);
  let frames = 0;

  const draw = (at: number) => {
    frames++;
    if (at < now + 1000) requestAnimationFrame(draw);
  };

  requestAnimationFrame(draw);

  expect(await clock.skip(45_000, rest)).toBeCloseTo(45_000, -2);
  expect(heard[0]).toBe('rust 30');
  expect(heard[1]).toMatch(/^klaar 390\d\d$/);
  expect(heard).toHaveLength(2);
  expect(frames).toBeGreaterThan(50);
  expect(frames).toBeLessThan(70);
  expect(performance.now() - now).toBeGreaterThanOrEqual(45_000);
  expect(new Date() instanceof Date).toBe(true);
  expect(new Date(5).getTime()).toBe(5);
  expect(REAL.Date.now() - began).toBeLessThan(4000);
});

it('never says that a timer came too early', async () => {
  // `Date` leaves out the part of a millisecond that `performance.now` has.
  let time = 1000;
  performance.now = () => time;
  const realNow = vi
    .spyOn(REAL.Date, 'now')
    .mockImplementation(() => Math.floor(time));
  const clock = checkClock(1);
  const began = Date.now();
  let passed = 0;

  setTimeout(() => (passed = Date.now() - began), 9000);
  time += 0.6;
  await clock.skip(10_000, async () => undefined);
  realNow.mockRestore();

  expect(passed).toBe(9000);
});

it('runs timers in real time as long as nothing is skipped', async () => {
  checkClock(1);
  const heard: number[] = [];
  const cleared = setTimeout(() => heard.push(0), 5);
  setTimeout((n: number) => heard.push(n), 20, 2);
  setTimeout(() => heard.push(1), 10);
  clearTimeout(cleared);
  const ticks = vi.fn();
  const ticking = setInterval(ticks, 10);
  await new Promise(resolve => REAL.setTimeout(resolve, 100));
  clearInterval(ticking);

  expect(heard).toEqual([1, 2]);
  expect(ticks.mock.calls.length).toBeGreaterThan(4);
  expect(ticks.mock.calls.length).toBeLessThan(11);
});

it('sends what a timer throws to the window, and goes on', async () => {
  const clock = checkClock(1);
  // jsdom has none.
  const reported = vi.fn();
  vi.stubGlobal('reportError', reported);
  const after = vi.fn();

  setTimeout(() => {
    throw new Error('rij is null');
  }, 1000);
  setTimeout(after, 2000);
  await clock.skip(3000, rest);
  vi.unstubAllGlobals();

  expect(reported).toHaveBeenCalledWith(new Error('rij is null'));
  expect(after).toHaveBeenCalledOnce();
});

it('gives up on an app with too much to do', async () => {
  const clock = checkClock(1);
  const busy = setInterval(() => undefined, 1);
  const passed = await clock.skip(3_600_000, async () => undefined);
  clearInterval(busy);

  expect(passed).toBeLessThan(100_000);
  expect(passed).toBeGreaterThan(1000);
});
