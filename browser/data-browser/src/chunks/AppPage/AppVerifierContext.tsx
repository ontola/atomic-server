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
import type { AppOutcome } from './AppFrame';
import { CHECK_NO_DATA_MESSAGE } from './checkBridge';

// The sandboxed app host is only needed while a check runs, so it loads then.
const AppFrame = lazy(() =>
  import('./AppFrame').then(m => ({ default: m.AppFrame })),
);

/**
 * How long to wait before calling it inconclusive.
 *
 * An app that has not rendered in this long is not necessarily broken — it may
 * be waiting on a slow query — so the verdict says "could not tell", never
 * "failed". Reporting a slow app as broken would send a model off rewriting
 * code that works.
 */
const VERDICT_TIMEOUT_MS = 8000;

export type AppVerdict =
  | { verdict: 'renders'; children: number }
  | { verdict: 'broken'; message: string; stack?: string }
  | { verdict: 'unknown'; message: string };

interface AppVerifierValue {
  /** Opens an app out of sight and reports how it went. */
  verifyApp: (app: string, drive: string) => Promise<AppVerdict>;
}

const AppVerifierContext = createContext<AppVerifierValue>({
  verifyApp: async () => ({
    verdict: 'unknown',
    message: 'No verifier is mounted.',
  }),
});

export const useAppVerifier = () => useContext(AppVerifierContext);

/**
 * Runs an app once, off-screen, and says whether it worked.
 *
 * This exists because a model that has just written an app has no way to look
 * at it. It can read back what it saved, but not whether the code runs — and
 * the failures that matter most (a typo, a property that does not exist, a
 * view that renders nothing) are all invisible until something executes it.
 *
 * The code is real and so is its sandbox, but it runs without data: nobody has
 * read this code yet, so its requests are answered by `answerWithoutData`
 * rather than the store. Lists come back empty, as for a new app with no rows;
 * reading one resource and every write are refused. An app that stops on such
 * a refusal is reported as "could not tell", not as broken: the check found no
 * fault in it, only that it wants data to open.
 */
export function AppVerifierProvider({
  children,
}: PropsWithChildren): React.JSX.Element {
  const [running, setRunning] = useState<{ app: string; drive: string }>();
  const settle = useRef<(verdict: AppVerdict) => void>(undefined);

  const finish = useCallback((verdict: AppVerdict) => {
    const resolve = settle.current;
    settle.current = undefined;
    setRunning(undefined);
    resolve?.(verdict);
  }, []);

  const verifyApp = useCallback(
    (app: string, drive: string): Promise<AppVerdict> => {
      // One at a time. The alternative is a frame per call, and a model that
      // creates three apps would run three at once for no benefit.
      if (settle.current) {
        return Promise.resolve({
          verdict: 'unknown' as const,
          message: 'Another app is being checked.',
        });
      }

      return new Promise<AppVerdict>(resolve => {
        const timer = setTimeout(() => {
          finish({
            verdict: 'unknown',
            message:
              'The app had not finished rendering after 8 seconds. It may be slow rather than broken.',
          });
        }, VERDICT_TIMEOUT_MS);

        settle.current = verdict => {
          clearTimeout(timer);
          resolve(verdict);
        };

        setRunning({ app, drive });
      });
    },
    [finish],
  );

  const onOutcome = useCallback(
    (outcome: AppOutcome) => {
      if (outcome.ok) {
        finish({ verdict: 'renders', children: outcome.children });

        return;
      }

      finish(verdictOfFailure(outcome.message, outcome.stack));
    },
    [finish],
  );

  return (
    <AppVerifierContext.Provider value={{ verifyApp }}>
      {children}
      {running && (
        // Off-screen rather than `display: none`: a hidden frame is allowed to
        // skip layout entirely, and an app that measures anything would see
        // zeroes and take a path nobody will ever take in real use.
        <OffScreen aria-hidden>
          <Suspense fallback={null}>
            <AppFrame
              key={`${running.app}-${running.drive}`}
              app={running.app}
              drive={running.drive}
              onOutcome={onOutcome}
              silent
              withoutData
            />
          </Suspense>
        </OffScreen>
      )}
    </AppVerifierContext.Provider>
  );
}

/** What a failed run means: broken, unless it only failed for lack of data. */
export function verdictOfFailure(message: string, stack?: string): AppVerdict {
  if (message.includes(CHECK_NO_DATA_MESSAGE)) {
    return {
      verdict: 'unknown',
      message:
        'The app loaded, then asked for data or tried to write while opening. The check runs without data, so it could not tell whether the app works beyond that point. No error was found in the code that ran before it.',
    };
  }

  return { verdict: 'broken', message, stack };
}

const OffScreen = styled.div`
  position: fixed;
  left: -10000px;
  top: 0;
  width: 800px;
  height: 600px;
  pointer-events: none;
`;
