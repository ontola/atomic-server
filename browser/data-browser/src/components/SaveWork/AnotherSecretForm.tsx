import { useState, type FormEvent, type JSX } from 'react';
import { styled } from 'styled-components';
import { FaKey } from 'react-icons/fa6';
import { useStore } from '@tomic/react';
import {
  InputStyled,
  InputWrapper,
} from '@tomic/ui/components/forms/InputStyles';
import { Button } from '../Button';
import { Column, Row } from '../Row';
import { ErrorText } from '../../views/getting-started/chrome';
import { signInAccountWithSecret } from '../../views/getting-started/AccountSignInPanel';

/**
 * Sign in to an account with another secret than the one this app is open
 * with. That one was already tried, so it is not asked for.
 */
export function AnotherSecretForm({
  onSignedIn,
}: {
  onSignedIn: () => void;
}): JSX.Element {
  const store = useStore();
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    const why = await signInAccountWithSecret(
      secret,
      store.getAgent()?.subject,
    );
    setBusy(false);
    setRefused(why);
    if (!why) onSignedIn();
  }

  return (
    <form onSubmit={event => void submit(event)} data-testid='another-secret'>
      <Column gap='0.6rem'>
        <Label htmlFor='another-secret'>Sign in with another secret</Label>
        <Row>
          <InputWrapper hasPrefix>
            <FaKey aria-hidden />
            <InputStyled
              id='another-secret'
              type='password'
              autoComplete='current-password'
              value={secret}
              onChange={e => setSecret(e.target.value)}
            />
          </InputWrapper>
          <Button type='submit' disabled={busy || !secret.trim()}>
            Sign in
          </Button>
        </Row>
        {refused && <ErrorText role='alert'>{refused}</ErrorText>}
      </Column>
    </form>
  );
}

const Label = styled.label`
  font-size: 0.95rem;
  font-weight: 600;
`;
