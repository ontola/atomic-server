import { useCallback, useEffect, useRef, useState } from 'react';
import { useStore, type Resource } from '@tomic/react';
import { retryDelayMs } from '@helpers/retryBackoff';
import {
  readWebsite,
  websiteTermValue,
  type WebsiteConfig,
} from './websiteModel';
import { buildWebsiteArtifact, type WebsiteDraft } from './websiteExport';
import { watchSources } from './websiteContent';

interface Options {
  /** Someone is typing in the page: what changes now is built afterwards. */
  paused: boolean;
  /** Also build the page as it is edited in place. */
  edit: boolean;
}

/** Builds a website, and builds it again when it or something it shows changes. */
export function useWebsiteDraft(resource: Resource, { paused, edit }: Options) {
  const store = useStore();
  const drive = store.getDrive()!;
  const [config, setConfig] = useState<WebsiteConfig>();
  const [draft, setDraft] = useState<WebsiteDraft>();
  const [sources, setSources] = useState<WebsiteDraft['sources']>();
  const [failure, setFailure] = useState('');
  const reported = useRef('');
  const [refresh, setRefresh] = useState(0);
  /**
   * What is built may be a version behind. It keeps the draft from being
   * published, and nothing else: a button that goes off and on again under the
   * pointer loses the click that was on its way.
   */
  const [stale, setStale] = useState(true);
  const [editable, setEditable] = useState<{
    of: WebsiteDraft;
    draft: WebsiteDraft;
  }>();

  const isPaused = useRef(paused);
  const waiting = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  /** Something changed. */
  const rebuild = useCallback(() => {
    setStale(true);
    waiting.current = isPaused.current;
    clearTimeout(timer.current);
    if (!isPaused.current)
      timer.current = setTimeout(() => setRefresh(n => n + 1), 150);
  }, []);

  useEffect(() => {
    isPaused.current = paused;
    if (!paused && waiting.current) rebuild();
  }, [paused, rebuild]);
  useEffect(() => () => clearTimeout(timer.current), []);

  useEffect(() => {
    let previous: string | undefined;
    let active = true;
    let attempts = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe = () => {};

    const watch = async () => {
      try {
        const { terms } = await readWebsite(store, drive, resource);

        if (!active) return;

        attempts = 0;
        // Through the term helper, so a legacy website that migrates on its
        // next save keeps being watched under its new property.
        previous = String(websiteTermValue(resource, terms, 'design'));
        unsubscribe = store.subscribe(resource.subject, () => {
          const next = String(websiteTermValue(resource, terms, 'design'));

          if (next !== previous) {
            previous = next;
            rebuild();
          }
        });
      } catch {
        if (!active) return;

        // The build reports what is wrong, so this one stays quiet. It does
        // have to ask again: without this subscription an edit to the website
        // never shows.
        attempts += 1;
        retry = setTimeout(() => void watch(), retryDelayMs(attempts));
      }
    };

    void watch();

    return () => {
      active = false;
      clearTimeout(retry);
      unsubscribe();
    };
  }, [store, drive, resource, rebuild]);

  useEffect(() => {
    let active = true;
    let attempts = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;

    // Something that could not be read may be there a moment later: a read
    // gives up after 10 s, which a loaded machine reaches.
    const again = () => {
      attempts += 1;
      retry = setTimeout(() => void build(), retryDelayMs(attempts));
    };

    const build = async () => {
      try {
        const result = await readWebsite(store, drive, resource);

        if (!active) return;

        setConfig(result.config);
        const next = await buildWebsiteArtifact(
          store,
          resource.subject,
          result.config,
        );

        if (!active) return;

        setDraft(previous =>
          previous?.digest === next.digest &&
          JSON.stringify([
            previous.config,
            previous.problems,
            previous.shown,
          ]) === JSON.stringify([next.config, next.problems, next.shown])
            ? previous
            : next,
        );
        setSources(next.sources);
        reported.current = '';
        setFailure('');
        setStale(false);

        if (next.problems.some(({ level }) => level === 'error')) again();
      } catch (error) {
        if (!active) return;

        const problem = new Error(
          `Website preview failed: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
        setFailure(problem.message);
        setStale(false);

        if (reported.current !== problem.message) {
          reported.current = problem.message;
          store.notifyError(problem);
        }

        again();
      }
    };

    setStale(true);
    void build();

    return () => {
      active = false;
      clearTimeout(retry);
    };
  }, [store, drive, resource, refresh]);

  useEffect(() => {
    if (sources) return watchSources(store, sources, rebuild);
  }, [store, sources, rebuild]);

  useEffect(() => {
    if (!edit || !draft) return setEditable(undefined);
    let active = true;
    buildWebsiteArtifact(
      store,
      resource.subject,
      { version: 2, title: draft.title, files: draft.source },
      { edit: true },
    ).then(
      built => active && setEditable({ of: draft, draft: built }),
      error => active && store.notifyError(error),
    );

    return () => {
      active = false;
    };
  }, [store, resource.subject, draft, edit]);

  return {
    config,
    draft,
    /** The same website, with what `EDIT` names on its elements. */
    editable: editable?.draft,
    /** It could not be built at all. */
    failure,
    stale: stale || (edit && editable?.of !== draft),
    retry: () => {
      reported.current = '';
      setRefresh(n => n + 1);
    },
  };
}
