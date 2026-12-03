import React, { lazy, Suspense } from 'react';
import { Spinner } from '../components/Spinner';

// The welcome flow (sign-in, device pairing) is only for a first run or a
// signed-out visit, so the embedded renderer and signed-in loads skip it.
const GettingStartedFlow = lazy(() =>
  import('./getting-started/GettingStartedFlow').then(m => ({
    default: m.GettingStartedFlow,
  })),
);

type Props = {
  /** Canonical subject for the server home (used to refetch after sign-in). */
  subject: string;
};

/**
 * Full-screen entry when the server has nothing useful at `/` (no mapped root
 * drive yet, or the user must sign in). Product pitch + sign-in card.
 */
export function RootWelcomeGate({ subject }: Props) {
  return (
    <Suspense fallback={<Spinner centered />}>
      <GettingStartedFlow subject={subject} initialStep='welcome' />
    </Suspense>
  );
}
