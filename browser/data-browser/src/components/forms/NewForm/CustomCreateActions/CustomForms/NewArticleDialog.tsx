import {
  core,
  dataBrowser,
  isHttpSubject,
  extractDidSubject,
  useStore,
  type Resource,
} from '@tomic/react';
import {
  useState,
  useId,
  useRef,
  type FormEvent,
  type FC,
  useEffect,
} from 'react';
import { styled } from 'styled-components';
import { stringToSlug } from '@tomic/resource-ui/helpers/stringToSlug';
import { Button } from '@tomic/ui/components/Button';
import {
  useDialog,
  Dialog,
  DialogContent,
  DialogActions,
} from '../../../../Dialog';
import Field from '../../../Field';
import {
  InputWrapper,
  InputStyled,
  InlineErrMessage,
} from '@tomic/ui/components/forms/InputStyles';
import { CustomResourceDialogProps } from '../../useNewResourceUI';
import { useSaveAndNavigate } from '../../../../../hooks/useCreateAndNavigate';

/** Append a slug to the resource path, independently of URL query/fragment. */
function httpArticleSubject(parent: string, shortName: string): string {
  const url = new URL(parent);
  url.pathname = `${url.pathname.replace(/\/$/, '')}/${shortName}`;
  url.search = '';
  url.hash = '';

  return url.href;
}

export const NewArticleDialog: FC<CustomResourceDialogProps> = ({
  parent,
  onClose,
  skipNavigation,
  onCreated,
}) => {
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string>();
  const pending = useRef(false);
  const formId = useId();
  const titleId = useId();
  const store = useStore();
  const draft = useRef<Resource | undefined>(undefined);
  const usesSlug = isHttpSubject(parent) && !extractDidSubject(parent);
  const shortName = usesSlug ? stringToSlug(name) : undefined;
  const validTitle = usesSlug ? Boolean(shortName) : Boolean(name.trim());
  const saveAndNavigate = useSaveAndNavigate();
  const [dialogProps, show, hide] = useDialog({
    onSuccess: onClose,
    onCancel: onClose,
  });

  const saveArticle = async () => {
    const subject = shortName
      ? store.normalizeSubject(httpArticleSubject(parent, shortName))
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

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!validTitle || pending.current) return;

    pending.current = true;
    setCreating(true);
    setError(undefined);
    void saveArticle().then(
      () => hide(true),
      reason => {
        pending.current = false;
        setCreating(false);
        setError(reason instanceof Error ? reason.message : String(reason));
      },
    );
  };

  useEffect(() => {
    show();
  }, [show]);

  return (
    <Dialog {...dialogProps} disableLightDismiss={creating}>
      <H1>New Article</H1>
      <DialogContent>
        <form id={formId} onSubmit={submit}>
          <Field required label='Title' fieldId={titleId}>
            <InputWrapper>
              <InputStyled
                id={titleId}
                placeholder='New Article'
                disabled={creating}
                value={name}
                autoFocus={true}
                onChange={event => setName(event.target.value)}
              />
            </InputWrapper>
          </Field>
          {usesSlug && (
            <Explanation>
              Title is used to construct the subject, keep in mind that the
              subject cannot be changed later.
            </Explanation>
          )}
          {error && <InlineErrMessage role='alert'>{error}</InlineErrMessage>}
        </form>
      </DialogContent>
      <DialogActions>
        <Button onClick={() => hide(false)} disabled={creating} subtle>
          Cancel
        </Button>
        <Button
          type='submit'
          form={formId}
          disabled={!validTitle || creating}
          loading={creating ? 'Creating' : undefined}
        >
          Create
        </Button>
      </DialogActions>
    </Dialog>
  );
};

const H1 = styled.h1`
  margin: 0;
`;

const Explanation = styled.p`
  color: ${p => p.theme.colors.textLight};
  max-width: 60ch;
`;
