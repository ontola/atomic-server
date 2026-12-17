import { Datatype, Resource, useStore, validateDatatype } from '@tomic/react';
import { useRef, useState, type JSX } from 'react';
import { FaPlus } from 'react-icons/fa6';
import { styled } from 'styled-components';
import {
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  useDialog,
} from '../../components/Dialog';
import { Button } from '@tomic/ui/components/Button';
import {
  InputStyled,
  InputWrapper,
} from '@tomic/ui/components/forms/InputStyles';
import {
  slugWhileTyping,
  stringToSlug,
} from '@tomic/resource-ui/helpers/stringToSlug';
import { Column } from '@tomic/ui/components/Row';
import { newClass, subjectForClass } from './ontologyUtils';
import { toAnchorId } from '../../helpers/toAnchorId';
import { DashedButton } from './DashedButton';

interface NewClassButtonProps {
  resource: Resource;
}

export function NewClassButton({ resource }: NewClassButtonProps): JSX.Element {
  const store = useStore();
  const [inputValue, setInputValue] = useState('');
  const [isValid, setIsValid] = useState(false);
  const shortname = stringToSlug(inputValue);
  const inputRef = useRef<HTMLInputElement>(null);

  const subject = subjectForClass(resource, shortname);
  const shortSubject = new URL(subject).pathname;

  const [dialogProps, show, hide, isOpen] = useDialog({
    onSuccess: async () => {
      const createdClass = await newClass(shortname, resource, store);
      const id = toAnchorId(createdClass);
      document.getElementById(id)?.scrollIntoView({ behavior: 'smooth' });
    },
  });

  const handleShortNameChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    // Keep the dash being typed; validate and save the settled form (#2993).
    setInputValue(slugWhileTyping(e.target.value));
    validate(stringToSlug(e.target.value));
  };

  const validate = (value: string) => {
    if (!value) {
      setIsValid(false);

      return;
    }

    try {
      validateDatatype(value, Datatype.SLUG);
      setIsValid(true);
    } catch (e) {
      setIsValid(false);
    }
  };

  const openAndReset = () => {
    setInputValue('');
    setIsValid(false);
    show();

    requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      hide(false);
    }

    if (e.key === 'Enter' && isValid) {
      hide(true);
    }
  };

  return (
    <>
      <DashedButton onClick={openAndReset}>
        <FaPlus /> <span>Add class</span>
      </DashedButton>
      <Dialog {...dialogProps}>
        {isOpen && (
          <>
            <DialogTitle>
              <h1>New Class</h1>
            </DialogTitle>
            <DialogContent>
              <Column>
                <InputWrapper>
                  <InputStyled
                    ref={inputRef}
                    placeholder='shortname'
                    value={inputValue}
                    onChange={handleShortNameChange}
                    onKeyDown={handleKeyDown}
                  />
                </InputWrapper>

                <SubjectWrapper>{shortSubject}</SubjectWrapper>
              </Column>
            </DialogContent>
            <DialogActions>
              <Button onClick={() => hide(false)} subtle>
                Cancel
              </Button>
              <Button onClick={() => hide(true)} disabled={!isValid}>
                Save
              </Button>
            </DialogActions>
          </>
        )}
      </Dialog>
    </>
  );
}

const SubjectWrapper = styled.div`
  width: 100%;
  max-width: 60ch;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  color: ${p => p.theme.colors.textLight};
  background-color: ${p => p.theme.colors.bg1};
  padding-inline: 0.5rem;
  padding-block: 0.2rem;
  border-radius: ${p => p.theme.radius};
`;
