// @wc-ignore-file
import { tool } from 'ai';
import { z } from 'zod';
import { expandSubject, shortenSubject, type Store } from '@tomic/react';
import type { ChatWork } from '../AI/chatWork';
import { applySourceEdits, writeOutRefs } from '../AppPage/sourceEdits';
import { buildWebsiteArtifact } from './websiteExport';
import guide from './websiteGuide.md?raw';
import {
  createWebsite,
  readWebsite,
  setWebsiteBuilding,
  updateWebsite,
  WebsiteSavePendingError,
  type WebsiteConfig,
} from './websiteModel';
import type { WebsiteFiles } from './websiteSource';
import { checkWebsiteWidth } from './websiteWidth';

const NOT_ONLINE =
  'Only the person can put it online, with the Publish button on its page.';

const messageOf = (error: unknown): string =>
  error instanceof z.ZodError
    ? error.issues.map(issue => issue.message).join(' ')
    : error instanceof Error
      ? error.message
      : String(error);

/** What is on this device is saved: the server gets it when it is there. */
const orSavedHere =
  <T>(value: (subject: string) => T) =>
  (error: unknown): T => {
    if (error instanceof WebsiteSavePendingError) return value(error.subject);
    throw error;
  };

const writeOutFiles = (files: WebsiteFiles): WebsiteFiles =>
  Object.fromEntries(
    Object.entries(files).map(([path, text]) => [path, writeOutRefs(text)]),
  );

function fileOf(files: WebsiteFiles, path: string): string {
  if (!Object.hasOwn(files, path))
    throw new Error(
      `There is no file "${path}". The files are: ${Object.keys(files).join(', ')}.`,
    );

  return files[path];
}

export interface WebsiteUpdate {
  files?: Record<string, string | null>;
  edits?: { file: string; old: string; new: string }[];
  name?: string;
}

/** The website with an update applied: whole files first, then the edits. */
export function applyWebsiteUpdate(
  config: WebsiteConfig,
  { files = {}, edits = [], name }: WebsiteUpdate,
): WebsiteConfig {
  const next = { ...config.files };

  for (const [path, text] of Object.entries(files)) {
    if (text === null) delete next[path];
    else next[path] = writeOutRefs(text);
  }

  for (const path of new Set(edits.map(edit => edit.file))) {
    const source = fileOf(next, path);

    try {
      next[path] = applySourceEdits(
        source,
        edits.filter(edit => edit.file === path),
      );
    } catch (error) {
      throw new Error(`${path}: ${messageOf(error)}`);
    }
  }

  return {
    ...config,
    title: name ?? config.title,
    files: next,
    ...(config.buildingSince === undefined
      ? {}
      : { buildingSince: Date.now() }),
  };
}

export function websiteTools(store: Store, drive: string, work?: ChatWork) {
  /** Builds the website as it is now, and says what is wrong with it. */
  const check = async (website: string, config: WebsiteConfig) => {
    const build = await buildWebsiteArtifact(store, website, config);
    // The rest of the check counts without a screen to try it on.
    const wide = await checkWebsiteWidth(store, build).catch(() => []);
    const all = [...build.problems, ...wide];
    const list = (level: string) =>
      all
        .filter(problem => problem.level === level)
        .map(({ file, message }) => (file ? `${file}: ${message}` : message));
    const errors = list('error');
    const warnings = list('warning');

    return {
      status: errors.length ? 'broken' : 'ok',
      ...(errors.length ? { errors } : {}),
      ...(warnings.length ? { warnings } : {}),
    };
  };

  /** Checks what was just written. Without errors the website is finished. */
  const finish = async (website: string, config: WebsiteConfig) => {
    const result = await check(website, config);

    if (result.status === 'ok')
      await setWebsiteBuilding(store, drive, website, undefined).catch(
        orSavedHere(() => undefined),
      );

    return {
      ...result,
      next:
        result.status === 'ok'
          ? `The person sees this version. ${NOT_ONLINE}`
          : 'It is saved, but the website is BROKEN: fix the errors with update_website.',
    };
  };

  return {
    create_website: tool({
      description:
        'Make a website: pages in HTML and CSS that show what the person has in their documents and tables. Use this, not create_app, for a website or anything else to publish.\n\n' +
        'DO IT IN THIS ORDER:\n' +
        '  1. create_website with only a `name`. The person sees at once that it is being made.\n' +
        '  2. Look up the tables, documents and pictures it should show. Make a table first where the guide says so.\n' +
        '  3. update_website with all `files`. The answer says what is wrong. Fix it with `edits` until the status is ok.\n' +
        'Never call create_website a second time for the same website.\n\n' +
        guide.trim(),
      inputSchema: z.object({
        name: z
          .string()
          .describe('The name of the website, as its visitors know it.'),
        files: z
          .record(z.string(), z.string())
          .optional()
          .describe(
            'The complete files by path. Leave it out: write them with update_website.',
          ),
      }),
      execute: async ({ name, files }) => {
        try {
          const unfinished = await work?.unfinished('website');

          // Asked again, a model tends to start over.
          if (
            unfinished &&
            (await store.getResource(unfinished)).title === name.trim()
          )
            throw new Error(
              `You already made this website in this chat (${shortenSubject(unfinished)}) and it is not finished. Nothing was made now. Go on with update_website on that subject.`,
            );

          const config: WebsiteConfig = {
            version: 2,
            title: name,
            // Without a page yet, the person sees that it is being made.
            files: files ? writeOutFiles(files) : {},
            buildingSince: Date.now(),
          };
          const subject = await createWebsite(store, drive, config).then(
            made => made.subject,
            orSavedHere(saved => saved),
          );
          work?.worksOn(subject, drive, 'website');

          return {
            website: shortenSubject(subject),
            ...(files
              ? await finish(subject, config)
              : {
                  next: 'The person sees that the website is being made; it has no pages yet. Write its files with update_website: index.html and style.css, and the other pages.',
                }),
          };
        } catch (error) {
          return { error: messageOf(error) };
        }
      },
    }),
    describe_website: tool({
      description:
        'Read a website before changing it: its files with their sizes in characters and what is wrong with it, or with `file` what is in that file.',
      inputSchema: z.object({
        website: z.string().describe('Subject (or #ref) of the website.'),
        file: z.string().optional().describe('Like "about/index.html".'),
      }),
      execute: async ({ website, file }) => {
        try {
          const resource = await store.getResource(expandSubject(website));
          const { config } = await readWebsite(store, drive, resource);

          return {
            website: shortenSubject(resource.subject),
            name: config.title,
            ...(file
              ? { file, content: fileOf(config.files, file) }
              : {
                  files: Object.fromEntries(
                    Object.entries(config.files).map(([path, text]) => [
                      path,
                      text.length,
                    ]),
                  ),
                }),
            ...(await check(resource.subject, config)),
          };
        } catch (error) {
          return { error: messageOf(error) };
        }
      },
    }),
    update_website: tool({
      description:
        'Write or change the files of a website, or its name. It is saved, then checked: `status` is "ok" or "broken", with the errors. What visitors see does not change until the person publishes again.\n\n' +
        'For a change, pass `edits`: small replacements, much faster than writing a file again. `files` writes whole files. If you do not have the current text in front of you, read it with describe_website first. What is in a table or a document is changed there, not here. How to write the files is in create_website.',
      inputSchema: z.object({
        website: z.string().describe('Subject (or #ref) of the website.'),
        files: z
          .record(z.string(), z.string().nullable())
          .optional()
          .describe(
            'Complete files by path, or null to remove one. Other files stay.',
          ),
        edits: z
          .array(
            z.object({ file: z.string(), old: z.string(), new: z.string() }),
          )
          .optional()
          .describe(
            'Replacements in the current files, all or none. `old` is copied exactly and occurs once in its file.',
          ),
        name: z.string().optional().describe('A new name.'),
      }),
      execute: async ({ website, ...update }) => {
        try {
          const resource = await store.getResource(expandSubject(website));
          work?.worksOn(resource.subject, drive, 'website');
          const config = await updateWebsite(store, drive, resource, current =>
            applyWebsiteUpdate(current, update),
          ).catch(
            orSavedHere(
              async () => (await readWebsite(store, drive, resource)).config,
            ),
          );

          return {
            website: shortenSubject(resource.subject),
            ...(await finish(resource.subject, config)),
          };
        } catch (error) {
          return { error: messageOf(error) };
        }
      },
    }),
  };
}
