import {
  core,
  useCurrentAgent,
  useResources,
  useStore,
  type Resource,
} from '@tomic/react';
import { useDriveMembers } from '@tomic/table-page/TablePage/EditorCells/useResourceSearch';
import { useEffect, useImperativeHandle, useRef, useState } from 'react';
import { FaUser } from 'react-icons/fa6';
import { styled } from 'styled-components';
import {
  CommandList,
  type CommandListRefType,
} from '@tomic/resource-ui/chunks/RTE/SlashMenu/CommandList';
import type { SuggestionItem } from '../../chunks/RTE/types';
import type { MentionTrigger } from '../../helpers/chatMention';
import { getIconForClass } from '../../helpers/iconMap';
import { findMentionSubjects, rankMentions } from '../../helpers/mentionSearch';
import { useSettings } from '../../helpers/AppSettings';

export interface ChatMentionPickerHandle {
  /** Returns true when the key was used by the list. */
  onKeyDown: (key: string) => boolean;
}

interface ChatMentionPickerProps {
  trigger: MentionTrigger;
  onSelect: (subject: string, label: string) => void;
  handleRef: React.Ref<ChatMentionPickerHandle>;
}

const noop = () => undefined;

interface Found {
  query: string;
  resources: Resource[];
}

/**
 * The `@` suggestion list of the chat composer. Same search and list UI as the
 * `@` menu in documents, anchored above the composer. People come first.
 */
export const ChatMentionPicker = ({
  trigger,
  onSelect,
  handleRef,
}: ChatMentionPickerProps) => {
  const store = useStore();
  const { drive } = useSettings();
  const listRef = useRef<CommandListRefType>(null);
  const { query } = trigger;
  // People are the drive's members, read from the store as they load (a
  // member who just joined appears once their name is in), so they show at
  // once. The full-text search can take a while; its hits are added below.
  const [agent] = useCurrentAgent();
  const memberSubjects = useDriveMembers(
    drive,
    core.classes.agent,
    query,
  ).filter(subject => query.trim() && subject !== agent?.subject);
  const memberResources = useResources(memberSubjects);
  const [found, setFound] = useState<Found>();

  useEffect(() => {
    let cancelled = false;

    findMentionSubjects(store, drive, query)
      .then(subjects => Promise.all(subjects.map(s => store.getResource(s))))
      .catch(e => {
        console.error('Mention search failed', e);

        return [];
      })
      .then(resources => {
        if (!cancelled) setFound({ query, resources });
      });

    return () => {
      cancelled = true;
    };
  }, [store, drive, query]);

  // Search results for an earlier query are not shown for this one.
  const loading = found?.query !== query;
  const members = memberSubjects
    .map(subject => memberResources.get(subject))
    .filter((r): r is Resource => !!r);
  const items: SuggestionItem[] = rankMentions(
    members,
    loading ? [] : (found?.resources ?? []),
  ).map(({ resource: r, isPerson }) => ({
    id: r.subject,
    title: r.title,
    icon: isPerson ? FaUser : getIconForClass(r.getClasses()[0]),
    command: noop,
  }));

  useImperativeHandle(handleRef, () => ({
    onKeyDown: key => {
      if (items.length === 0) return false;

      return (
        listRef.current?.onKeyDown(new KeyboardEvent('keydown', { key })) ??
        false
      );
    },
  }));

  return (
    <Anchor data-testid='chat-mention-picker'>
      <CommandList
        ref={listRef}
        items={items}
        loading={loading}
        command={item => onSelect(item.id, item.title)}
      />
    </Anchor>
  );
};

const Anchor = styled.div`
  position: absolute;
  bottom: 100%;
  left: 0;
  margin-bottom: 0.25rem;
  z-index: 10;
  max-width: 100%;
`;
