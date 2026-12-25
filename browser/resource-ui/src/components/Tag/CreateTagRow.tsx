import { Resource, useStore } from '@tomic/react';
import { useState, useCallback } from 'react';
import { FaPlus } from 'react-icons/fa6';
import { Button } from '@tomic/ui/components/Button';
import { Row } from '@tomic/ui/components/Row';
import {
  InputWrapper,
  InputStyled,
} from '@tomic/ui/components/forms/InputStyles';
import { createTag } from './createTag.js';
import { EmojiInput } from '../forms/EmojiInput.js';

interface CreateTagRowProps {
  parent: string;
  onNewTag: (tag: Resource) => void;
}

export function CreateTagRow({ parent, onNewTag }: CreateTagRowProps) {
  const store = useStore();
  const [tagName, setTagName] = useState<string>('');
  const [emoji, setEmoji] = useState<string | undefined>();
  const [resetKey, setResetKey] = useState<number>(0);

  const createNewTag = useCallback(async () => {
    const tag = await createTag(store, parent, tagName, emoji);

    onNewTag(tag);
    setTagName('');
    setEmoji(undefined);
    setResetKey(prev => prev + 1);
  }, [parent, store, tagName, emoji, onNewTag]);

  const handleChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    setTagName(e.target.value);
  }, []);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        createNewTag();
      }
    },
    [createNewTag],
  );

  return (
    <Row gap='0.5rem'>
      <InputWrapper>
        <EmojiInput onChange={setEmoji} key={resetKey} />
        <InputStyled
          placeholder='New tag'
          value={tagName}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
        />
      </InputWrapper>
      <Button title='Add tag' onClick={createNewTag} disabled={!tagName}>
        <FaPlus />
      </Button>
    </Row>
  );
}
