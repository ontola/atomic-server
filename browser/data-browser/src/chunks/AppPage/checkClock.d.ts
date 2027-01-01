export function checkClock(opening: number): {
  skip: (ms: number, rest: () => Promise<unknown>) => Promise<number>;
};
