import { canonicalizeScheme } from '@tomic/lib';

export function sameDrive(subject: string, other: string | undefined) {
  return !!other && canonicalizeScheme(subject) === canonicalizeScheme(other);
}

/** Keep the first spelling and position of each drive across both address schemes. */
export function distinctDrives(subjects: string[], exclude: string[] = []) {
  const seen = new Set(exclude.map(canonicalizeScheme));

  return subjects.filter(subject => {
    const key = canonicalizeScheme(subject);

    if (seen.has(key)) return false;
    seen.add(key);

    return true;
  });
}
