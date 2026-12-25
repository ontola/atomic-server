import {
  APPEND_RIGHT,
  type Resource,
  useArray,
  core,
  urls,
} from '@tomic/react';
import { useMemo } from 'react';

export interface MergedRight {
  read: boolean;
  /** Can create children. Only set where that is looked up. */
  append?: boolean;
  write: boolean;
  agentSubject: string;
  setIn: string;
}

export type UpdateRights = (
  agent: string,
  write: boolean,
  state: boolean,
) => void;

export function useRights(
  resource: Resource,
  onError: (e: Error | undefined) => void,
): [rights: MergedRight[], updateRights: UpdateRights] {
  const valueOpts = {
    commit: false,
    handleValidationError: onError,
  };

  const [writers, setWriters] = useArray(
    resource,
    core.properties.write,
    valueOpts,
  );
  const [readers, setReaders] = useArray(
    resource,
    core.properties.read,
    valueOpts,
  );

  // Not shown as a column, but kept in step: it must not outlive the others.
  const [appenders, setAppenders] = useArray(resource, APPEND_RIGHT, valueOpts);

  const rights: MergedRight[] = useMemo(() => {
    const read = new Set(readers);
    const write = new Set(writers);
    // Always include the public row first, even when both boxes are clear.
    const agents = new Set([urls.instances.publicAgent, ...read, ...write]);

    return Array.from(agents, agentSubject => ({
      agentSubject,
      setIn: resource.subject,
      read: read.has(agentSubject),
      write: write.has(agentSubject),
    }));
  }, [readers, writers, resource.subject]);

  function updateRights(agent: string, write: boolean, state: boolean) {
    let agents = write ? writers : readers;

    if (state) {
      agents = Array.from(new Set([...agents, agent]));
    } else {
      agents = agents.filter(s => s !== agent);

      if (appenders.includes(agent)) {
        setAppenders(appenders.filter(s => s !== agent));
      }
    }

    if (write) {
      setWriters(agents);
    } else {
      setReaders(agents);
    }
  }

  return [rights, updateRights];
}
