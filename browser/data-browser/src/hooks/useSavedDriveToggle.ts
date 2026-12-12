import { useCallback } from 'react';
import { sameDrive } from '../helpers/driveSubjects';
import { useDriveHistory } from './useDriveHistory';
import { useSavedDrives } from './useSavedDrives';

/**
 * Whether `subject` is one of My drives, and a toggle for it. A drive leaves
 * Recently visited when it is saved and returns there when it is removed.
 */
export function useSavedDriveToggle(
  subject: string,
): [isSaved: boolean, toggle: () => void] {
  const [savedDrives, saveDrive, unsaveDrive] = useSavedDrives();
  const [, addToHistory, removeFromHistory] = useDriveHistory();
  const savedSubject = savedDrives.find(drive => sameDrive(drive, subject));

  const toggle = useCallback(() => {
    if (savedSubject) {
      unsaveDrive(savedSubject);
      addToHistory(subject);
    } else {
      saveDrive(subject);
      removeFromHistory(subject);
    }
  }, [
    subject,
    savedSubject,
    saveDrive,
    unsaveDrive,
    addToHistory,
    removeFromHistory,
  ]);

  return [!!savedSubject, toggle];
}
