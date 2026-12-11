import {
  core,
  isAtomicIdentifier,
  SearchOpts,
  useServerSearch,
} from '@tomic/react';
import { useCallback, useMemo } from 'react';
import { useSettings } from '@tomic/resource-ui/ResourceUIHost';
import {
  useAgentOptions,
  useDriveMembers,
} from '@tomic/resource-ui/hooks/useAgentOptions';
import { useSelectedIndex } from '@tomic/resource-ui/hooks/useSelectedIndex';

/** A pasted subject the user means literally, so it needs no search hit. */
export function pastedSubject(searchValue: string): string | undefined {
  const value = searchValue.trim();

  if (/\s/.test(value)) return undefined;

  return isAtomicIdentifier(value) || /^https?:\/\/\S+$/.test(value)
    ? value
    : undefined;
}

const stableEmpty: string[] = [];

export function useResourceSearch(
  searchValue: string,
  classType: string | undefined,
  onResultPick: (result: string, source: 'keyboard' | 'mouse') => void,
  valuesWhenEmpty: string[] = stableEmpty,
) {
  const { drive } = useSettings();

  const searchOpts = useMemo(
    (): SearchOpts => ({
      parents: drive,
      filters: classType ? { [core.properties.isA]: classType } : undefined,
      include: false,
    }),
    [drive, classType],
  );
  const { results } = useServerSearch(searchValue, searchOpts);

  const pasted = pastedSubject(searchValue);
  const base =
    !searchValue && valuesWhenEmpty !== undefined ? valuesWhenEmpty : results;
  // An Agent column offers the drive's people first and app identities last,
  // the same list the property table's picker shows.
  const agentOptions = useAgentOptions(drive, classType, searchValue, base);
  // An untyped column may hold anyone, so it offers the people too.
  const untypedMembers = useDriveMembers(
    drive,
    classType ?? core.classes.agent,
    searchValue,
  );

  const list = useMemo(() => {
    const options = classType ? agentOptions : [...untypedMembers, ...base];

    return [...new Set([...(pasted ? [pasted] : []), ...options])];
  }, [classType, agentOptions, untypedMembers, base, pasted]);
  const { selectedIndex, onKeyDown, onMouseOver, onClick, usingKeyboard } =
    useSelectedIndex(
      list,
      (i, source) => {
        if (i === undefined) return;

        onResultPick(list[i], source);
      },
      { initialIndex: 0, key: searchValue },
    );
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Tab') {
        return;
      }

      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
      }

      onKeyDown(e);
    },
    [onKeyDown],
  );

  return {
    results: list,
    selectedIndex,
    handleKeyDown,
    onMouseOver,
    onClick,
    usingKeyboard,
  };
}
