import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  cancelPasskeyPrompt,
  currentPasskeyPrompt,
  subscribePasskeyPrompt,
  type PasskeyPrompt,
} from '../helpers/passkeyPrompt';
import { Subtitle } from '../views/getting-started/chrome';
import { Button } from './Button';

/** Only then is the way out offered: a real prompt can take a while. */
const PASSKEY_SLOW_MS = 5000;

/**
 * A way out of a passkey prompt that never shows. Renders nothing until the
 * browser has kept a prompt waiting for a few seconds. Cancelling makes the
 * waiting unlock fail, so its caller shows the other ways in.
 */
export function PasskeyWaiting() {
  const prompt = useSyncExternalStore(
    subscribePasskeyPrompt,
    currentPasskeyPrompt,
  );
  const [slow, setSlow] = useState<PasskeyPrompt>();

  useEffect(() => {
    if (!prompt) return;

    const timer = setTimeout(() => setSlow(prompt), PASSKEY_SLOW_MS);

    return () => clearTimeout(timer);
  }, [prompt]);

  if (!prompt || slow !== prompt) return null;

  return (
    <Subtitle role='status' data-test='passkey-waiting'>
      No passkey prompt showing?{' '}
      <Button subtle onClick={cancelPasskeyPrompt}>
        Cancel
      </Button>
    </Subtitle>
  );
}
