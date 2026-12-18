import { useEffect, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  ai,
  core,
  dataBrowser,
  isResourceDone,
  taskSchema,
  useChildren,
  useResources,
  useStore,
  type DataBrowser,
  type Resource,
} from '@tomic/react';
import {
  dueDateKey,
  formatDueDate,
  textSnippet,
} from '../helpers/tasks/myTasks';
import { textFilter } from '../helpers/textFilter';
import { getSearchResultHint } from '../helpers/searchResultHint';
import { useDocumentText } from '../hooks/useDocumentText';
import type { LauncherPreview } from '../launcherProtocol';
import type { ChatMatchKind } from '../routes/Search/chatMatches';
import { loadedMessageTexts } from '../routes/Search/useChatMatches';
import { useClassLabel } from './Share/useClassLabel';

type Props = Pick<LauncherPreview, 'session' | 'revision' | 'selection'> & {
  resource: Resource;
  query: string;
  drive?: string;
  chat?: ChatMatchKind;
};

/** Reuse the card's text and folder readers only for the selected resource.
 * The floating window never needs a store, an editor or an HTML renderer. */
export function LauncherResourcePreview({
  resource,
  query,
  session,
  revision,
  selection,
  drive,
  chat,
}: Props) {
  const store = useStore();
  const type = useClassLabel(resource);
  const subject = resource.subject;
  const base = { session, revision, selection, preview: subject };
  const description = resource.get(core.properties.description);

  if (chat === 'dm') return <SendPreview {...base} type='Messages' />;

  if (chat === 'ai' || resource.hasClasses(ai.classes.aiChat)) {
    const texts = loadedMessageTexts(store, subject);
    const search = textFilter(query);
    const message =
      (search.term && texts.find(search.matchesText)) ||
      texts.findLast(text => text.trim());

    return (
      <SendPreview {...base} type='AI chat' text={excerpt(message, query)} />
    );
  }

  if (
    resource.hasClasses(dataBrowser.classes.documentV2) ||
    resource.hasClasses(dataBrowser.classes.meeting)
  ) {
    return (
      <DocumentPreview
        {...base}
        type={type}
        resource={resource}
        query={query}
      />
    );
  }

  const { status, body, dueDate, completedAt } = taskSchema.properties;
  const state = resource.get(status);
  const due = dueDateKey(resource.get(dueDate));
  const task =
    state !== undefined ||
    resource.get(completedAt) !== undefined ||
    store.resources
      .get(resource.getClasses()[0])
      ?.get(core.properties.shortname) === 'task';
  const meta = [
    task &&
      (isResourceDone(resource.get(completedAt), state) ? 'Done' : 'Open'),
    due && formatDueDate(due),
  ]
    .filter(Boolean)
    .join(' · ');
  const text = excerpt(resource.get(body) || description, query);

  if (resource.hasClasses(dataBrowser.classes.folder))
    return <FolderPreview {...base} type={type} text={text} drive={drive} />;

  return <SendPreview {...base} type={type} meta={meta} text={text} />;
}

function DocumentPreview({
  resource,
  query,
  ...preview
}: LauncherPreview & Pick<Props, 'resource' | 'query'>) {
  const text = useDocumentText(
    resource as Resource<DataBrowser.DocumentV2 | DataBrowser.Meeting>,
  );

  return (
    <SendPreview
      {...preview}
      text={excerpt(text || resource.get(core.properties.description), query)}
    />
  );
}

function FolderPreview({
  drive,
  ...preview
}: LauncherPreview & { drive?: string }) {
  const { subjects } = useChildren(preview.preview, { drive, limit: 5 });
  const children = useResources(subjects);
  const names = subjects.flatMap(subject => {
    const child = children.get(subject);

    return child && !child.loading && !child.error && child.title !== subject
      ? [child.title.slice(0, 100)]
      : [];
  });

  return <SendPreview {...preview} items={names} />;
}

function excerpt(value: unknown, query: string) {
  if (typeof value !== 'string') return undefined;
  // Keep the passage that matched, even deep in a document or chat.
  const hint =
    query &&
    value.length > 360 &&
    getSearchResultHint(query, { document: value });

  return textSnippet(hint ? hint.before + hint.match + hint.after : value, 360);
}

function SendPreview(preview: LauncherPreview) {
  const last = useRef<string>('');
  useEffect(() => {
    const serialized = JSON.stringify(preview);
    if (serialized === last.current) return;
    last.current = serialized;
    void invoke('launcher_results', { results: preview });
  }, [preview]);

  return null;
}
