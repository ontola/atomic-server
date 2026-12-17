import {
  core,
  dataBrowser,
  unknownSubject,
  useArray,
  useResource,
  useString,
  useTitle,
  type Resource,
} from '@tomic/react';
import { textSnippet } from '../../helpers/tasks/myTasks';
import { entryOfTask } from '../../helpers/tasks/commentTask';
import { useChatLogEntry } from '../../hooks/useChatLog';
import { useOpenComment } from '../../hooks/useOpenComment';
import { useOpenDocItem } from '../../hooks/useOpenDocItem';
import { useDocItem } from '../../hooks/useDocItem';

/** Keep assignment titles and their exact navigation targets the same in
 * the compact checklist and the full page. */
export function useTaskLink(resource: Resource) {
  const { subject } = resource;
  const [parent] = useString(resource, core.properties.parent);
  const [ownTitle] = useTitle(resource);
  // Anything can be assigned. A message has no name: show its text, and open
  // the chat or the commented resource it belongs to.
  const [isA] = useArray(resource, core.properties.isA);
  const [name] = useString(resource, core.properties.name);
  const [description] = useString(resource, core.properties.description);
  const [about] = useString(resource, dataBrowser.properties.about);
  // A comment's task stands for a chat log entry: its text, opened in the
  // Comments panel on the item it is on.
  const comment = entryOfTask(about);
  const { entry, page: pageSubject } = useChatLogEntry(comment ?? '');
  const commentPage = useResource(pageSubject ?? unknownSubject);
  // Hooks, so the link follows the page as it loads (see above).
  const [commentOn] = useString(commentPage, dataBrowser.properties.about);
  const [commentChat] = useString(commentPage, core.properties.parent);
  const openComment = useOpenComment();
  // A document item's task: the item's text, opened in the document.
  // Classless, like a comment's task (an assigned Message is not an item).
  const aboutResource = useResource(
    !comment && about && isA.length === 0 ? about : unknownSubject,
  );
  const docItem = useDocItem(aboutResource, subject);
  const openDocItem = useOpenDocItem();
  const snippet =
    name !== undefined
      ? undefined
      : comment
        ? (textSnippet(entry?.t) ?? 'Comment')
        : docItem
          ? (textSnippet(docItem.text) ?? 'Checklist item')
          : textSnippet(description);
  const linkTo = comment
    ? (commentOn ?? commentChat)
    : docItem
      ? about
      : isA.includes(dataBrowser.classes.message)
        ? (about ?? parent)
        : undefined;

  const onOpen = comment
    ? () => void openComment(comment, { navigated: true })
    : docItem && about
      ? () => void openDocItem(about, subject)
      : undefined;

  return {
    title: snippet ?? ownTitle,
    linkTo,
    parent,
    comment,
    docItem,
    onOpen,
  };
}
