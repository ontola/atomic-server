import {
  canonicalizeScheme,
  dataBrowser,
  useValue,
  type Resource,
} from '@tomic/react';
import { createContext, useContext, useMemo } from 'react';
import { serially } from '../../helpers/serially.js';

/**
 * How one table shows an option (a Tag) that it cannot edit itself, such as
 * the shared Todo, Doing and Done of `task/v1`. Rows keep pointing at the same
 * Tag, so only what people see changes.
 */
export interface OptionOverride {
  name?: string;
  color?: string;
  emoji?: string;
}

export type OptionOverrides = Record<string, OptionOverride>;

interface OptionOverridesContextValue {
  overrides: OptionOverrides;
  /** Absent outside a table: there is nowhere to keep an override. */
  update?: (subject: string, patch: OptionOverride) => Promise<void>;
}

const NO_OVERRIDES: OptionOverrides = {};

export const OptionOverridesContext =
  createContext<OptionOverridesContextValue>({ overrides: NO_OVERRIDES });

// The styles compute shades from the colour and throw on anything else.
const HEX_COLOR = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

function parseOverride(value: unknown): OptionOverride | undefined {
  if (!value || typeof value !== 'object') return undefined;

  const { name, color, emoji } = value as Record<string, unknown>;
  const override: OptionOverride = {};

  if (typeof name === 'string' && name.trim()) override.name = name;

  if (typeof color === 'string' && HEX_COLOR.test(color))
    override.color = color;

  if (typeof emoji === 'string' && emoji.trim()) override.emoji = emoji;

  return Object.keys(override).length > 0 ? override : undefined;
}

/** Reads a class's `option-overrides`. Skips whatever it does not understand. */
export function parseOptionOverrides(value: unknown): OptionOverrides {
  let raw = value;

  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return NO_OVERRIDES;
    }
  }

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return NO_OVERRIDES;
  }

  const overrides: OptionOverrides = {};

  for (const [subject, entry] of Object.entries(raw)) {
    const override = parseOverride(entry);

    if (override) overrides[canonicalizeScheme(subject)] = override;
  }

  return overrides;
}

export function readOptionOverrides(tableClass: Resource): OptionOverrides {
  return parseOptionOverrides(
    tableClass.get(dataBrowser.properties.optionOverrides),
  );
}

export const optionOverrideOf = (
  overrides: OptionOverrides,
  subject: string,
): OptionOverride | undefined => overrides[canonicalizeScheme(subject)];

/**
 * Changes how `tableClass` shows one option, and saves. An empty value drops
 * that part, an entry without parts goes too, and `undefined` drops the entry.
 */
export async function updateOptionOverride(
  tableClass: Resource,
  subject: string,
  patch: OptionOverride | undefined,
): Promise<void> {
  await serially(tableClass.stable, async () => {
    const { [canonicalizeScheme(subject)]: current, ...others } =
      readOptionOverrides(tableClass);
    const next = patch && parseOverride({ ...current, ...patch });

    if (!current && !next) return;

    const overrides = next
      ? { ...others, [canonicalizeScheme(subject)]: next }
      : others;

    if (Object.keys(overrides).length > 0) {
      await tableClass.set(
        dataBrowser.properties.optionOverrides,
        overrides as Record<string, Record<string, string>>,
      );
    } else {
      tableClass.remove(dataBrowser.properties.optionOverrides);
    }

    await tableClass.save();
  });
}

/** The context value for a table of rows of `tableClass`. */
export function useOptionOverrides(
  tableClass: Resource,
): OptionOverridesContextValue {
  const [value] = useValue(tableClass, dataBrowser.properties.optionOverrides);
  // Not the parsed object: `get` may build a new one on every read.
  const key = value === undefined ? '' : JSON.stringify(value);
  const stable = tableClass.stable;

  return useMemo(
    () => ({
      overrides: key ? parseOptionOverrides(JSON.parse(key)) : NO_OVERRIDES,
      update: (subject: string, patch: OptionOverride) =>
        updateOptionOverride(stable, subject, patch),
    }),
    [key, stable],
  );
}

/** How the surrounding table shows this option, if it changed that. */
export function useOptionOverride(subject: string): OptionOverride | undefined {
  return optionOverrideOf(
    useContext(OptionOverridesContext).overrides,
    subject,
  );
}
