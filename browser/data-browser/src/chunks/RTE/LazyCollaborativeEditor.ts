import { lazyRouteComponent } from '@tanstack/react-router';

// The Get started action knows its landing document before it has written it.
// Both paths use this instance so a completed preload renders immediately.
export const LazyCollaborativeEditor = lazyRouteComponent(
  () => import('./CollaborativeEditor'),
);
