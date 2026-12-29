import { useEffect, useState } from 'react';

/** The modal dialog on top, if any. Everything outside it is inert. */
export function useTopModal(): Element | undefined {
  const [modals, setModals] = useState<Element[]>([]);

  useEffect(() => {
    const dialogs = document.getElementsByTagName('dialog');

    const update = () =>
      setModals(before => {
        const open = [...dialogs].filter(d => d.matches(':modal'));
        const kept = before.filter(d => open.includes(d as HTMLDialogElement));
        const added = open.filter(d => !before.includes(d));

        return added.length === 0 && kept.length === before.length
          ? before
          : [...kept, ...added];
      });

    const observer = new MutationObserver(update);
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['open'],
    });
    update();

    return () => observer.disconnect();
  }, []);

  return modals.at(-1);
}
