import {
  core,
  dataBrowser,
  useResource,
  useStore,
  useTitle,
} from '@tomic/react';
import { lighten } from 'polished';
import {
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { FaTrash } from 'react-icons/fa6';
import { styled } from 'styled-components';
import { Button } from '@tomic/ui/components/Button';
import { PalettePicker } from '@tomic/ui/components/PalettePicker';
import { Popover, type PopoverProps } from '@tomic/ui/components/Popover';
import { Column, Row } from '@tomic/ui/components/Row';
import {
  InputStyled,
  InputWrapper,
} from '@tomic/ui/components/forms/InputStyles';
import { isOwnTerm } from '../../helpers/isOwnTerm.js';
import { stringToSlug } from '../../helpers/stringToSlug.js';
import { termLabel } from '../../helpers/termLabel.js';
import { useDraftString } from '../../helpers/useDraftString.js';
import { resourceTheme } from '../../theme.js';
import { EmojiInput } from '../forms/EmojiInput.js';
import {
  OptionOverridesContext,
  useOptionOverride,
  type OptionOverride,
} from './optionOverrides.js';
import { tagColourName, tagColours } from './tagColours.js';
import { useTagData } from './useTagData.js';

interface TagEditorPopoverProps {
  subject: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDelete?: (subject: string) => void;
  onCloseAutoFocus?: PopoverProps['onCloseAutoFocus'];
  /** What the popover is attached to: a Radix `Popover.Trigger` or `Anchor`. */
  children: ReactNode;
}

/** The name, colour and emoji of a tag, in a popover. */
export function TagEditorPopover({
  subject,
  open,
  onOpenChange,
  onDelete,
  onCloseAutoFocus,
  children,
}: TagEditorPopoverProps): JSX.Element {
  const nameRef = useRef<HTMLInputElement>(null);

  return (
    <Popover
      modal
      aria-label='Edit label'
      open={open}
      onOpenChange={onOpenChange}
      onOpenAutoFocus={event => {
        event.preventDefault();
        nameRef.current?.focus();
        nameRef.current?.select();
      }}
      onCloseAutoFocus={onCloseAutoFocus}
      Trigger={children}
    >
      <TagEditor
        subject={subject}
        nameRef={nameRef}
        onDone={() => onOpenChange(false)}
        onDelete={onDelete}
      />
    </Popover>
  );
}

interface TagEditorProps {
  subject: string;
  nameRef: React.RefObject<HTMLInputElement | null>;
  onDone: () => void;
  onDelete?: (subject: string) => void;
}

function TagEditor({
  subject,
  nameRef,
  onDone,
  onDelete,
}: TagEditorProps): JSX.Element {
  const { color, emoji, label } = useTagData(subject);
  const { save, own, inTable } = useTagEditor(subject);
  const override = useOptionOverride(subject);
  // Dismissing the popover unmounts this input, so the draft has to survive
  // that. See `useDraftString`.
  const rename = useCallback((name: string) => void save({ name }), [save]);
  const draft = useDraftString(label, rename, subject);

  const pickColor = (picked: string) =>
    // A tag that only gets its colour here can go back to having none.
    void save({ color: override?.color === picked ? undefined : picked });

  return (
    <Content>
      <Column gap='0.8rem'>
        <InputWrapper>
          <EmojiInput
            initialValue={emoji}
            onChange={picked => void save({ emoji: picked })}
          />
          <InputStyled
            ref={nameRef}
            data-testid='tag-name-input'
            aria-label='Tag name'
            value={draft.value}
            onChange={e => draft.onChange(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') {
                e.preventDefault();
                onDone();
              }
            }}
          />
        </InputWrapper>
        <PalettePicker
          palette={tagColours}
          value={color}
          getColorName={tagColourName}
          onChange={pickColor}
        />
        {inTable && own !== undefined && (
          <Reach>
            {own
              ? 'Changes show everywhere this label is used.'
              : 'Changes show in this table only.'}
          </Reach>
        )}
        {onDelete && (
          <DeleteButton onClick={() => onDelete(subject)}>
            <Row gap='0.5rem'>
              <FaTrash />
              Delete
            </Row>
          </DeleteButton>
        )}
      </Column>
    </Content>
  );
}

/**
 * Saves changes to a tag where they belong: on the tag itself when it is the
 * user's own, else as an override of the surrounding table. A tag that already
 * has an override keeps being edited there, or the change would not show.
 *
 * Renaming rather than replacing matters wherever the tag is referenced: every
 * resource pointing at it (a table cell, a submitted form answer) re-reads the
 * new label, instead of being stranded with a copy of the old text.
 */
function useTagEditor(subject: string) {
  const store = useStore();
  const tag = useResource(subject);
  const [title] = useTitle(tag);
  const stable = tag.stable;
  const { update } = useContext(OptionOverridesContext);
  const overridden = !!useOptionOverride(subject);
  const [checked, setChecked] = useState<{ subject: string; own: boolean }>();

  useEffect(() => {
    let active = true;
    void isOwnTerm(store, stable).then(
      own => active && setChecked({ subject, own }),
      () => undefined,
    );

    return () => {
      active = false;
    };
  }, [store, stable, subject]);

  const save = useCallback(
    async (patch: OptionOverride) => {
      try {
        if (update && (overridden || !(await isOwnTerm(store, stable)))) {
          // Typing the shared name again takes the override away.
          const isDefaultName = patch.name === termLabel(subject, title);
          await update(
            subject,
            isDefaultName ? { ...patch, name: undefined } : patch,
          );
        } else {
          await saveTag(stable, patch);
        }
      } catch (error) {
        store.notifyError(error as Error);
      }
    },
    [store, stable, subject, title, update, overridden],
  );

  return {
    save,
    own: checked?.subject === subject ? checked.own && !overridden : undefined,
    inTable: !!update,
  };
}

/** Keeps `shortname`, which the class requires, in step as a slug of `name`. */
async function saveTag(
  tag: ReturnType<typeof useResource>,
  { name, color, emoji }: OptionOverride,
): Promise<void> {
  if (name) {
    await tag.set(core.properties.name, name);
    await tag.set(core.properties.shortname, stringToSlug(name));
  }

  if (color) await tag.set(dataBrowser.properties.color, color);
  if (emoji) await tag.set(dataBrowser.properties.emoji, emoji);

  await tag.save();
}

const Content = styled.div`
  padding: 1rem;
  border-radius: ${p => resourceTheme(p.theme).radius};
  border: 1px solid ${p => resourceTheme(p.theme).colors.bg2};
  max-width: 20rem;
`;

const Reach = styled.p`
  margin: 0;
  font-size: 0.85em;
  color: ${p => resourceTheme(p.theme).colors.textLight};
`;

const DeleteButton = styled(Button)`
  background-color: ${p => resourceTheme(p.theme).colors.alert};
  border: none;

  &:hover,
  &:focus-visible {
    background-color: ${p =>
      lighten(0.1, resourceTheme(p.theme).colors.alert)} !important;
  }
`;
