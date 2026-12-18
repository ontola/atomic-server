import { useRef, useState } from 'react';
import { core, useResources } from '@tomic/react';
import { useStableSubjects } from '../../hooks/useStableSubjects';
import { textFilter } from '../../helpers/textFilter';

export function usePanelSearch(onStart?: () => void) {
  const [value, setValue] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const filter = textFilter(value);

  function change(next: string) {
    if (!filter.term && next.trim()) onStart?.();
    setValue(next);
  }

  function clear() {
    setValue('');
    input.current?.focus();
  }

  return { ...filter, input, value, change, clear };
}

export type PanelSearch = ReturnType<typeof usePanelSearch>;

/** Index only the fields displayed by ResourceRow, and only while filtering. */
export function useFilteredResources(search: PanelSearch, subjects: string[]) {
  const resources = useResources(
    useStableSubjects(search.term ? subjects : []),
  );

  return search.filter(subjects, subject => {
    const resource = resources.get(subject);

    return [resource?.title, resource?.get(core.properties.description)];
  });
}
