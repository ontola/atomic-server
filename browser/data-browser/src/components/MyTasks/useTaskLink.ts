import {
  core,
  dataBrowser,
  unknownSubject,
  useArray,
  useResource,
  useString,
  useTitle,
  useValue,
  type Resource,
} from '@tomic/react';
import { textSnippet } from '../../helpers/tasks/myTasks';
import { entryOfTask } from '../../helpers/tasks/commentTask';
import { useChatLogEntry } from '../../hooks/useChatLog';
import { constructURL } from '../../helpers/navigation';
import { paths } from '../../routes/paths';
import { onboardingTaskId } from '../../helpers/tasks/onboardingBoard';
import { taskSchema } from '@tomic/react';
import { useDocItem } from '../../hooks/useDocItem';
import { useResourceUIHost } from '@tomic/resource-ui/ResourceUIHost';
import { useTaskTimer } from './TaskTimerControl';

/** The task of a checklist item or comment (`isItemTask`): what it is called and
 * where it is shown. Undefined for anything that has a title of its own. */
export function useItemTask(resource: Resource) {
  const link = useTaskLink(resource);
  const [assignees] = useValue(resource, taskSchema.properties.assignees);

  return link.standIn && assignees !== undefined ? link : undefined;
}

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
  const [localId] = useString(resource, core.properties.localId);
  const step = onboardingTaskId(localId);
  const practice = !!step;
  const { openTaskGuide } = useResourceUIHost();

  const onGuideClick = (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      event.shiftKey ||
      !openTaskGuide?.(resource)
    )
      return;
    event.preventDefault();
    event.stopPropagation();
  };

  const [status] = useArray(resource, taskSchema.properties.status);
  // A document item's task: the item's text, opened in the document.
  // Classless, like a comment's task (an assigned Message is not an item).
  const aboutResource = useResource(
    !comment && about && isA.length === 0 ? about : unknownSubject,
  );
  const docItem = useDocItem(aboutResource, subject);
  // An item is called what its line says, also when its task has a name.
  const itemText = docItem && textSnippet(docItem.text);
  const snippet =
    itemText ??
    (name !== undefined
      ? undefined
      : comment
        ? (textSnippet(entry?.t) ?? 'Comment')
        : docItem
          ? 'Checklist item'
          : textSnippet(description));
  // A timed task can be in a drive that is not on this device.
  const timer = useTaskTimer();
  const timedName =
    timer?.resource.subject === subject && (resource.error || resource.loading)
      ? timer.name || 'Task'
      : undefined;
  const linkTo = comment
    ? (commentOn ?? commentChat)
    : docItem
      ? about
      : isA.includes(dataBrowser.classes.message)
        ? (about ?? parent)
        : practice
          ? (about ?? parent)
          : status.length
            ? about
            : undefined;

  // Keep the assignment separate from its target. A comment's checkbox
  // belongs to the task, even when the document is itself assigned.
  const path = constructURL(paths.show, {
    subject: linkTo ?? subject,
    task: subject,
  });

  return {
    path,
    practice,
    desktopInstall: step === 'desktop',
    onGuideClick: practice ? onGuideClick : undefined,
    title: timedName ?? snippet ?? ownTitle,
    linkTo,
    parent,
    comment,
    docItem,
    /** Known before the comment or document itself has loaded. */
    standIn: !!about && isA.length === 0,
  };
}
