import {
  core,
  dataBrowser,
  extractDidSubject,
  isHttpSubject,
  useStore,
  type Resource,
} from '@tomic/react';
import { useRef, useState } from 'react';
import { stringToSlug } from '@tomic/resource-ui/helpers/stringToSlug';
import type { CustomResourceDialogProps } from '../../useNewResourceUI';
import { useSaveAndNavigate } from '../../../../../hooks/useCreateAndNavigate';
import {
  CreateResourceDialog,
  Explanation,
  NameField,
} from './CreateResourceDialog';

/** Append a slug to the resource path, independently of URL query/fragment. */
function httpArticleSubject(parent: string, shortName: string): string {
  const url = new URL(parent);
  url.pathname = `${url.pathname.replace(/\/$/, '')}/${shortName}`;
  url.search = '';
  url.hash = '';

  return url.href;
}

export function NewArticleDialog({
  parent,
  onClose,
  skipNavigation,
  onCreated,
}: CustomResourceDialogProps) {
  const [name, setName] = useState('');
  const store = useStore();
  const saveAndNavigate = useSaveAndNavigate();
  // A failed save keeps its draft, so a retry saves the same resource.
  const draft = useRef<Resource | undefined>(undefined);
  // Minted identifiers are generated on save and cannot include a URL path.
  const useTitleInUrl = isHttpSubject(parent) && !extractDidSubject(parent);
  const slug = useTitleInUrl ? stringToSlug(name) : undefined;

  const saveArticle = async () => {
    const subject = slug
      ? store.normalizeSubject(httpArticleSubject(parent, slug))
      : undefined;

    // HTTP subjects follow the title's slug; minted identifiers stay stable.
    if (!draft.current || (subject && draft.current.subject !== subject)) {
      draft.current = await store.newResource({
        parent,
        subject,
        isA: dataBrowser.classes.article,
        propVals: {
          [core.properties.name]: name,
          [core.properties.description]: '',
        },
      });
    } else if (draft.current.get(core.properties.name) !== name) {
      await draft.current.set(core.properties.name, name);
    }

    return saveAndNavigate(draft.current, {
      onCreated,
      skipNavigation,
      throwOnSaveError: true,
    });
  };

  return (
    <CreateResourceDialog
      title='New Article'
      onClose={onClose}
      disabled={useTitleInUrl ? !slug : !name.trim()}
      onCreate={saveArticle}
    >
      <NameField
        label='Title'
        placeholder='New Article'
        value={name}
        onChange={setName}
      />
      {useTitleInUrl && (
        <Explanation>
          Title is used to construct the subject, keep in mind that the subject
          cannot be changed later.
        </Explanation>
      )}
    </CreateResourceDialog>
  );
}
