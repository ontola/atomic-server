import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useStore } from '@tomic/react';
import { useRequestPermissionDialog } from '@views/PluginView/useRequestPermissionDialog';
import { readConsent, type AppPlace, type ReadConsent } from './appReads';
import { appReads } from './hostStore';
import { TableAccessDialog } from './TableAccessDialog';
import { TableQuestions, type TableQuestion } from './tableQuestions';

/**
 * What the person lets this open app read and change outside its own data.
 *
 * Reading is asked in the dialog that packaged views use, and kept on this
 * device where theirs is. Changing a table is a right on that table, which
 * includes reading it. Both questions stand in one line, and an app that is
 * known to do both with a table asks once (`TableQuestions.read`).
 */
export function useAppAccess(
  place: AppPlace,
  appTitle: string,
): {
  /** Stable for as long as the app is open, as are the `questions`. */
  consent: ReadConsent;
  questions: TableQuestions;
  /** For what the person picked for the app. */
  allow: (subject: string) => void;
  dialog: ReactNode;
} {
  const { app, drive } = place;
  const store = useStore();
  const permission = useRequestPermissionDialog(appTitle, 'read', app, drive);
  const latest = useRef(permission);
  useEffect(() => {
    latest.current = permission;
  });
  const [question, setQuestion] = useState<TableQuestion>();

  const [{ consent, questions }] = useState(() => {
    const asked = readConsent(
      () => latest.current.granted(),
      root => tables.read(root, () => latest.current.request(root)),
    );

    const tables: TableQuestions = new TableQuestions(
      store,
      { drive, app },
      setQuestion,
      subject => appReads(store, place, asked).allows(subject),
    );

    return { consent: asked, questions: tables };
  });

  return {
    consent,
    questions,
    allow: permission.grant,
    dialog: (
      <>
        {permission.dialog}
        {question && (
          <TableAccessDialog
            key={question.table}
            app={appTitle}
            question={question}
          />
        )}
      </>
    ),
  };
}
