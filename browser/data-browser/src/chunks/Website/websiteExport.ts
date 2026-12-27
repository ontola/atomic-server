// @wc-ignore-file
import { core, type Resource, type Store } from '@tomic/lib';
import {
  artifactDigest,
  buildWebsite,
  type WebsiteBuild,
} from './buildWebsite';
import { websiteConfigV1Schema } from './convertWebsite';
import {
  hostingRequest,
  type HostingStatus,
  type WebsitePackage,
} from './hostingClient';
import {
  uploadWebsiteAssets,
  readWebsiteAsset,
  type WebsiteAsset,
} from './websiteAssets';
import {
  assertPrivateWebsiteParent,
  readWebsite,
  websiteConfigSchema,
  websiteTerms,
  websiteTermValue,
  type WebsiteConfig,
} from './websiteModel';
import {
  pageFile,
  websitePages,
  type WebsiteFiles,
  type WebsitePageInfo,
} from './websiteSource';

/** `static` is what websites were made with before they were files. */
export const RENDERERS = {
  static: 'atomic-static-v1',
  pages: 'atomic-pages-v1',
} as const;

/** The files of a website as they are, or once were, published. */
export interface WebsiteArtifact {
  renderer: (typeof RENDERERS)[keyof typeof RENDERERS];
  /** The subject of the website. */
  project: string;
  title: string;
  pages: WebsitePageInfo[];
  /** The design it was made from, in the form of its renderer. */
  config: unknown;
  files: WebsiteFiles;
  assets: Record<string, WebsiteAsset>;
  digest: string;
  createdAt: string;
}

/** A website that was just built: what the page shows and publishes. */
export type WebsiteDraft = WebsiteArtifact &
  Pick<WebsiteBuild, 'problems' | 'sources' | 'shown'> & {
    /** The files it was built from. */
    source: WebsiteFiles;
  };

/** Builds the draft. With `edit`, for editing in place and not to publish. */
export async function buildWebsiteArtifact(
  store: Store,
  project: string,
  { version, title, files }: WebsiteConfig,
  options?: { edit?: boolean },
): Promise<WebsiteDraft> {
  return {
    ...(await buildWebsite(store, files, options)),
    renderer: RENDERERS.pages,
    project,
    title,
    source: files,
    pages: websitePages(files),
    config: { version, title, files },
    createdAt: new Date().toISOString(),
  };
}

/** The title and pages of a published design, whichever renderer it is of. */
function describeConfig(
  renderer: string,
  config: unknown,
): Pick<WebsiteArtifact, 'renderer' | 'title' | 'pages'> {
  if (renderer === RENDERERS.pages) {
    const { title, files } = websiteConfigSchema.parse(config);

    return { renderer, title, pages: websitePages(files) };
  }

  if (renderer === RENDERERS.static) {
    const { title, pages } = websiteConfigV1Schema.parse(config);

    return {
      renderer,
      title,
      pages: pages.map(page => ({
        path: page.path,
        title: page.title,
        file: pageFile(page.path),
      })),
    };
  }

  throw new Error('This version has no compatible preview metadata.');
}

/** Uploads a PRIVATE version. Public activation belongs to the hosting API. */
export async function saveWebsiteRelease(
  store: Store,
  drive: string,
  resource: Resource,
  artifact: WebsiteArtifact & Pick<WebsiteDraft, 'shown'>,
) {
  await assertPrivateWebsiteParent(store, resource.subject);
  const agent = store.getAgent();
  if (!agent || !(await resource.canWrite(agent.subject)))
    throw new Error('You do not have the rights to publish this website.');
  if (
    artifact.project !== resource.subject ||
    (await artifactDigest(artifact.files, artifact.assets)) !== artifact.digest
  )
    throw new Error('The website to publish does not match its draft.');
  await readWebsite(store, drive, resource);
  await uploadWebsiteAssets(store, resource.subject, artifact.assets);

  return hostingRequest<HostingStatus>(
    store,
    resource.subject,
    '/deployments',
    {
      version: 1,
      files: artifact.files,
      assets: Object.fromEntries(
        Object.entries(artifact.assets).map(([path, asset]) => [
          path,
          asset.hash,
        ]),
      ),
      metadata: {
        renderer: artifact.renderer,
        project: artifact.project,
        config: artifact.config,
        // To ask only about what is new, the next time.
        shown: artifact.shown.map(({ title: _, ...item }) => item),
      },
    },
  );
}
export async function readWebsiteVersion(
  store: Store,
  project: string,
  deployment: string,
): Promise<WebsiteArtifact> {
  const [pkg, status] = await Promise.all([
    hostingRequest<WebsitePackage>(store, project, `/preview/${deployment}`),
    hostingRequest<HostingStatus>(store, project),
  ]);
  if (pkg.metadata?.project !== project)
    throw new Error('This version has no compatible preview metadata.');
  const { renderer, config } = pkg.metadata;
  const assets = Object.fromEntries(
    Object.entries(pkg.assets ?? {}).map(([path, hash]) => [
      path,
      { hash, mimeType: `image/${path.split('.').at(-1)}` },
    ]),
  );

  return {
    ...describeConfig(renderer, config),
    project,
    config,
    files: pkg.files,
    assets,
    digest: await artifactDigest(pkg.files, assets),
    createdAt: new Date(
      status.state?.versions?.[deployment] ??
        status.state?.history.find(h => h.deployment === deployment)?.at ??
        0,
    ).toISOString(),
  };
}

/** An export kept as a resource, from before versions were on the server. */
export async function readWebsiteExport(
  store: Store,
  drive: string,
  release: Resource,
  project = String(release.get(core.properties.parent)),
): Promise<WebsiteArtifact> {
  const terms = await websiteTerms(store, drive, release, 'export');
  if (!terms) throw new Error('This resource is not a website export.');
  const artifact = JSON.parse(
    String(websiteTermValue(release, terms, 'artifact')),
  ) as Omit<WebsiteArtifact, 'title' | 'pages'> & { version: unknown };
  if (
    artifact.version !== 1 ||
    artifact.renderer !== RENDERERS.static ||
    artifact.project !== project ||
    !artifact.files ||
    (await artifactDigest(artifact.files, artifact.assets)) !== artifact.digest
  )
    throw new Error('Stored website release failed integrity validation.');
  if (
    Object.keys(artifact.files).some(
      name =>
        !['search-view.html', 'website-runtime.js'].includes(name) &&
        !/^(?:[a-z0-9]+(?:-[a-z0-9]+)*\/)*index\.html$/.test(name),
    )
  )
    throw new Error('Stored website release has an invalid file path.');

  return {
    ...artifact,
    ...describeConfig(artifact.renderer, artifact.config),
    assets: artifact.assets ?? {},
  };
}
export async function downloadWebsite(artifact: WebsiteArtifact, store: Store) {
  const { ZipWriter, BlobWriter, TextReader, BlobReader } =
    await import('@zip.js/zip.js');
  const zip = new ZipWriter(new BlobWriter('application/zip'), {
    useWebWorkers: false,
  });
  for (const [path, html] of Object.entries(artifact.files))
    await zip.add(path, new TextReader(html));
  for (const [path, asset] of Object.entries(artifact.assets))
    await zip.add(
      path,
      new BlobReader(await readWebsiteAsset(store, artifact.project, asset)),
    );
  // Only public files and content hashes go into the archive; no private resource IDs/config.
  await zip.add(
    'atomic-hosting.json',
    new TextReader(
      JSON.stringify(
        {
          version: 1,
          renderer: artifact.renderer,
          digest: artifact.digest,
          files: Object.keys(artifact.files),
        },
        null,
        2,
      ),
    ),
  );
  const blob = await zip.close();
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'website.zip';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
