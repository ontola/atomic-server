import {
  Datatype,
  Resource,
  useStore,
  validateDatatype,
  type Core,
} from '@tomic/react';
import { useRef, useState, type JSX } from 'react';
import { FaPlus } from 'react-icons/fa6';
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
import { newProperty } from './ontologyUtils';
import { toAnchorId } from '../../helpers/toAnchorId';
import { BasicSelect } from '@tomic/ui/components/forms/BasicSelect';
import { datatypeOptions } from './PropertyDatatypePicker';
import { DashedButton } from './DashedButton';
import { useOntologyContext } from './OntologyContext';

interface NewPropertyButtonProps {
  parent: Resource<Core.Ontology>;
}

export function NewPropertyButton({
  parent,
}: NewPropertyButtonProps): JSX.Element {
  const store = useStore();
  const [inputValue, setInputValue] = useState('');
  const [isValid, setIsValid] = useState(false);
  const shortname = stringToSlug(inputValue);
  // Shortname and datatype are the property's identity: both are chosen
  // here, before it is created.
  const [datatype, setDatatype] = useState<string>(Datatype.STRING);
  const inputRef = useRef<HTMLInputElement>(null);
  const { addProperty } = useOntologyContext();

  const [dialogProps, show, hide, isOpen] = useDialog({
    onSuccess: async () => {
      const createdProperty = await newProperty(
        shortname,
        parent,
        store,
        datatype as Datatype,
      );
      await addProperty(createdProperty);
      requestAnimationFrame(() => {
        const id = toAnchorId(createdProperty);
        document.getElementById(id)?.scrollIntoView({ behavior: 'smooth' });
      });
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
    setDatatype(Datatype.STRING);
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
        <FaPlus /> <span>Add property</span>
      </DashedButton>
      <Dialog {...dialogProps}>
        {isOpen && (
          <>
            <DialogTitle>
              <h1>New Property</h1>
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
                <BasicSelect
                  aria-label='Property datatype'
                  value={datatype}
                  onChange={e => setDatatype(e.target.value)}
                >
                  {datatypeOptions.map(option => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </BasicSelect>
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
