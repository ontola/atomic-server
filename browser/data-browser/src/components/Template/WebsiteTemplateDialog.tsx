import { useStore } from '@tomic/react';
import { useEffect, useState, type JSX } from 'react';
import { useSettings } from '../../helpers/AppSettings';
import { ApplyTemplateDialog } from './ApplyTemplateDialog';
import type { Template } from './template';

/**
 * Offers the content the `@tomic/template` starters read. For developers, who
 * get here by `/app/new?template=website` from the docs; everybody else makes a
 * website with the website builder.
 */
export function WebsiteTemplateDialog({
  parent,
}: {
  parent: string;
}): JSX.Element {
  const store = useStore();
  const { drive } = useSettings();
  const [template, setTemplate] = useState<Template>();
  const [open, setOpen] = useState(false);

  useEffect(() => {
    import('./templates/website')
      .then(({ website }) => {
        setTemplate(
          website({ driveURL: drive, serverURL: store.getServerUrl() }),
        );
        setOpen(true);
      })
      .catch(e => store.notifyError(e));
  }, [drive, store]);

  return (
    <ApplyTemplateDialog
      template={template}
      parent={parent}
      open={open}
      bindOpen={setOpen}
    />
  );
}
