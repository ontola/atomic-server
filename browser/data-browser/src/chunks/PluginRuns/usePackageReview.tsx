import { useState } from 'react';
import {
  publishCatalogPackage,
  useStore,
  type CatalogPackage,
  type JSONValue,
  type PublishedCatalogPackage,
} from '@tomic/react';
import {
  InstallationReviewDialog,
  UPDATE_VERB,
} from '../Plugins/InstallationReviewDialog';

/** What the person approved in the review. */
export interface ApprovedPackage<T> {
  published: PublishedCatalogPackage;
  /** What the caller passed to `review`, such as the service to connect. */
  context: T;
  config: JSONValue | undefined;
  grants: string[];
}

/**
 * The review a catalog package goes through before it is installed or
 * updated, for every card that offers one (the catalog's, and a service's
 * Connect). `review` downloads and verifies the package, publishes it to the
 * node as a Release and opens the Installation review; nothing is installed
 * until the person confirms there, and then `onApprove` runs.
 */
export function usePackageReview<T>({
  drive,
  onApprove,
  isUpdate,
}: {
  drive: string;
  onApprove: (approved: ApprovedPackage<T>) => Promise<void>;
  /** Words the review as an update for this context. */
  isUpdate?: (context: T) => boolean;
}): {
  review: (pkg: CatalogPackage, context: T) => Promise<void>;
  dialog: React.JSX.Element;
} {
  const store = useStore();
  const [reviewing, setReviewing] = useState<{
    published: PublishedCatalogPackage;
    pkg: CatalogPackage;
    context: T;
  }>();

  const review = async (pkg: CatalogPackage, context: T) => {
    const published = await publishCatalogPackage(store, { drive, pkg });
    setReviewing({ published, pkg, context });
  };

  const dialog = (
    <InstallationReviewDialog
      pending={
        reviewing && {
          review: reviewing.published.review,
          release: reviewing.published.release,
          title: reviewing.pkg.name,
          description: reviewing.pkg.description,
          emoji: reviewing.pkg.emoji,
        }
      }
      onClose={() => setReviewing(undefined)}
      onInstall={async (_pending, config, grants) => {
        if (!reviewing) return;

        await onApprove({
          published: reviewing.published,
          context: reviewing.context,
          config,
          grants,
        });
      }}
      verb={
        reviewing && isUpdate?.(reviewing.context) ? UPDATE_VERB : undefined
      }
    />
  );

  return { review, dialog };
}
