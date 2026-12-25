import { createContext, useContext, useState } from 'react';
import {
  sameAgent,
  unknownSubject,
  useCurrentAgent,
  useResource,
  useStore,
  useTitle,
} from '@tomic/react';
import { FaBan, FaFlag, FaUser } from 'react-icons/fa6';
import type { DropdownItem } from '../../components/Dropdown';
import { ReportDialog } from '../../components/SideBar/FeedbackButton';
import {
  reportCommentInApp,
  type ReportedComment,
} from '../../embed/hostActions';
import { blockPerson, unblockPerson, useBlocked } from '../../embed/hostPeople';
import { isErrorReportingEnabled } from '../../helpers/sentry';

/** The resource whose comments are shown; undefined in a chat. */
export const CommentsAboutContext = createContext<string | undefined>(
  undefined,
);

/** Whether `author` is blocked, so their comment is hidden until asked for. */
export function useCommentHidden(author: string | undefined): boolean {
  const about = useContext(CommentsAboutContext);
  const { isBlocked } = useBlocked(author);

  return !!about && isBlocked;
}

/** What a report tells the team, in English whatever the app's language. */
function reportText(comment: ReportedComment): string {
  return (
    /* @wc-ignore */
    `What is wrong:\n\n\nWritten by: ${comment.authorName} ${comment.author}\nIn: ${comment.about}\nComment: ${comment.id}\n\n${comment.text}`
  );
}

/**
 * The items a comment by someone else gets in its menu: report it, and block
 * who wrote it. Reporting is the app's own dialog, or the feedback dialog of
 * the web app where that can send. Only an app keeps a block list.
 */
export function useCommentPersonItems(
  id: string,
  text: string,
  author: string | undefined,
): { items: DropdownItem[]; dialog: React.ReactNode } {
  const store = useStore();
  const [agent] = useCurrentAgent();
  const about = useContext(CommentsAboutContext);
  const [name] = useTitle(useResource(author ?? unknownSubject));
  const { canBlock, isBlocked } = useBlocked(author);
  const [report, setReport] = useState<string>();

  const me = agent?.subject;

  if (!about || !author || (me && sameAgent(author, me))) {
    return { items: [], dialog: null };
  }

  const comment = { id, text, author, authorName: name, about };
  const canReportHere = isErrorReportingEnabled();
  const attempt = (action: Promise<void>) =>
    void action.catch((error: Error) => store.notifyError(error));

  const items: DropdownItem[] = [];

  if (canBlock || canReportHere) {
    items.push({
      id: 'report',
      label: 'Report comment',
      icon: <FaFlag />,
      onClick: () =>
        void reportCommentInApp(comment).then(taken => {
          if (!taken) setReport(reportText(comment));
        }),
    });
  }

  if (canBlock) {
    items.push(
      isBlocked
        ? {
            id: 'unblock',
            label: `Unblock ${name}`,
            icon: <FaUser />,
            onClick: () => attempt(unblockPerson(author)),
          }
        : {
            id: 'block',
            label: `Block ${name}`,
            icon: <FaBan />,
            onClick: () => attempt(blockPerson(author, name)),
          },
    );
  }

  return {
    items,
    dialog: report !== undefined && (
      <ReportDialog comment={report} onClosed={() => setReport(undefined)} />
    ),
  };
}
