import { useEffect, useState } from 'react';
import { LuWatch, LuX } from 'react-icons/lu';
import { styled } from 'styled-components';
import { ButtonClean } from '@tomic/ui/components/Button';
import {
  hideWatchOffer,
  openStoreOnWatch,
  watchNeedsApp,
} from '../../embed/hostActions';

type Offer = 'none' | 'open' | 'busy' | 'opened' | 'failed';

/**
 * One line that offers the watch app, in the Android app only and while a
 * connected watch lacks it. The app finds the watch and opens the Play Store
 * there, as the watch app is hard to find by hand.
 */
export function WatchOffer({ hidden }: { hidden: boolean }) {
  const [offer, setOffer] = useState<Offer>('none');

  useEffect(() => {
    const look = async () => {
      if (document.visibilityState === 'hidden') return;
      const needed = await watchNeedsApp();
      setOffer(now => (!needed ? 'none' : now === 'none' ? 'open' : now));
    };

    void look();
    // Back from the watch, it may be installed.
    document.addEventListener('visibilitychange', look);

    return () => document.removeEventListener('visibilitychange', look);
  }, []);

  if (hidden || offer === 'none') return null;

  const install = async () => {
    setOffer('busy');
    setOffer((await openStoreOnWatch()) ? 'opened' : 'failed');
  };

  return (
    <Line data-testid='watch-offer'>
      <LuWatch aria-hidden />
      <span role='status'>
        {offer === 'opened'
          ? 'Look at your watch to finish installing.'
          : offer === 'failed'
            ? 'That did not work: is your watch on?'
            : 'Tick off tasks on your watch'}
      </span>
      {offer !== 'opened' && (
        <Install
          type='button'
          disabled={offer === 'busy'}
          onClick={() => void install()}
        >
          Install
        </Install>
      )}
      <Hide
        type='button'
        title='Hide'
        aria-label='Hide'
        onClick={() => {
          hideWatchOffer();
          setOffer('none');
        }}
      >
        <LuX aria-hidden />
      </Hide>
    </Line>
  );
}

const Line = styled.div`
  display: flex;
  align-items: center;
  gap: 0.5rem;
  min-height: 2rem;
  font-size: 0.875rem;
  line-height: 1.4;
  color: ${p => p.theme.colors.textLight};

  > svg {
    flex-shrink: 0;
    margin-inline-end: 0.25rem;
    font-size: 1.1rem;
  }
  > span {
    flex: 1;
    min-width: 0;
    text-wrap: pretty;
  }
`;

const Action = styled(ButtonClean)`
  position: relative;
  flex-shrink: 0;

  /* As tall as a finger, in a line that is not. */
  &::after {
    content: '';
    position: absolute;
    inset: 50% 0 auto;
    height: 2.75rem;
    transform: translateY(-50%);
  }
`;

const Install = styled(Action)`
  padding: 0.25rem 0.5rem;
  font-weight: 600;
  color: ${p => p.theme.colors.main};

  &:disabled {
    opacity: 0.5;
  }
`;

const Hide = styled(Action)`
  display: grid;
  place-items: center;
  width: 2.75rem;
  height: 2rem;
  /* The cross under the menu buttons of the tasks. */
  margin-inline-end: -0.85rem;
  font-size: 1rem;

  &:hover,
  &:focus-visible {
    color: ${p => p.theme.colors.text};
  }
`;
