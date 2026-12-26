// @wc-ignore-file
import {
  createContext,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useRef,
  useState,
  type PropsWithChildren,
} from 'react';
import { styled } from 'styled-components';
import { useStore, type Store } from '@tomic/react';
import type { AppVerdict, FrameCheck } from './appCheck';
import type { TryReport, TryStep } from './appTry';
import { useLocale } from '@components/LocaleContext';
import type { CheckedApp } from './checkBridge';
import { saveChangesSeen } from './changesSeen';

// The sandboxed app host is only needed while a check runs, so it loads then.
const AppFrame = lazy(() =>
  import('./AppFrame').then(m => ({ default: m.AppFrame })),
);

interface AppVerifierValue {
  /** Opens an app out of sight and reports how it went. */
  verifyApp: (app: string, drive: string) => Promise<AppVerdict>;
  /** Takes steps in an app, the same way, and reports what came of them. */
  tryApp: (
    app: string,
    drive: string,
    steps: TryStep[],
    signal?: AbortSignal,
  ) => Promise<TryReport>;
}

const AppVerifierContext = createContext<AppVerifierValue>({
  verifyApp: async () => ({
    verdict: 'unknown',
    message: 'No verifier is mounted.',
  }),
  tryApp: async () => ({
    tried: 'unknown',
    steps: [],
    error: 'No verifier is mounted.',
  }),
});

export const useAppVerifier = () => useContext(AppVerifierContext);

/**
 * Runs an app once, off-screen, uses it, and says whether it worked.
 *
 * This exists because a model that has just written an app has no way to look
 * at it. It can read back what it saved, but not whether the code runs — and
 * the failures that matter most (a typo, a property that does not exist, a
 * view that renders nothing, a button that throws) are all invisible until
 * something executes it.
 *
 * The code is real and so is its sandbox, but it runs without data: nobody has
 * read this code yet. It gets definitions (`readCheckedApp`) and a store that
 * is gone when the check is (`checkBridge.ts`). What it cannot do for that
 * reason is reported as "could not tell", not as broken.
 */
export function AppVerifierProvider({
  children,
}: PropsWithChildren): React.JSX.Element {
  const store = useStore();
  const { locale } = useLocale();
  const [running, setRunning] = useState<{
    app: string;
    drive: string;
    check: FrameCheck;
    /** Another one is another frame, also for the same app. */
    frame: number;
  }>();
  const frames = useRef(0);
  const queue = useRef<Promise<unknown>>(Promise.resolve());

  /** One at a time: a frame per call would run three for a model that makes
   *  three apps at once, for no benefit. */
  const inTurn = useCallback(
    <T,>(
      app: string,
      drive: string,
      use: (known: CheckedApp, show: (check: FrameCheck) => void) => Promise<T>,
    ): Promise<T> => {
      const turn = queue.current.then(async () => {
        try {
          const known = await readKnown(store, app, drive);

          return await use({ ...known, locale }, check =>
            setRunning({ app, drive, check, frame: ++frames.current }),
          );
        } finally {
          setRunning(undefined);
        }
      });
      queue.current = turn.catch(() => undefined);

      return turn;
    },
    [store, locale],
  );

  const verifyApp = useCallback(
    async (app: string, drive: string) => {
      const { checkEmptyAndFilled } = await import('./appCheck');

      return inTurn(app, drive, async (known, show) => {
        const { verdict, changes } = await checkEmptyAndFilled(known, show);
        saveChangesSeen(app, changes, { fresh: true });

        return verdict;
      });
    },
    [inTurn],
  );

  const tryApp = useCallback(
    async (
      app: string,
      drive: string,
      steps: TryStep[],
      signal?: AbortSignal,
    ) => {
      const { AppTry } = await import('./appTry');

      return inTurn(app, drive, async (known, show) => {
        const taker = new AppTry(known, steps, show);
        const report = await taker.run(signal);
        saveChangesSeen(app, taker.changes(), { fresh: false });

        return report;
      });
    },
    [inTurn],
  );

  return (
    <AppVerifierContext.Provider value={{ verifyApp, tryApp }}>
      {children}
      {running && (
        // Off-screen rather than `display: none`: a hidden frame is allowed to
        // skip layout entirely, and an app that measures anything would see
        // zeroes and take a path nobody will ever take in real use.
        // Inert, so that it does not take the focus from who is typing.
        <OffScreen aria-hidden inert>
          <Suspense fallback={null}>
            <AppFrame
              key={running.frame}
              app={running.app}
              drive={running.drive}
              check={running.check}
            />
          </Suspense>
        </OffScreen>
      )}
    </AppVerifierContext.Provider>
  );
}

/** Reads what a check may know before there is a frame to know it. */
async function readKnown(store: Store, app: string, drive: string) {
  const { readCheckedApp } = await import('./readCheckedApp');

  return readCheckedApp(store, app, drive).catch(() => ({
    app,
    resources: {},
  }));
}

const OffScreen = styled.div`
  position: fixed;
  left: -10000px;
  top: 0;
  width: 800px;
  height: 600px;
  pointer-events: none;
`;
