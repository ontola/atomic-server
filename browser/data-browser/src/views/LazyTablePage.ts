import { lazyRouteComponent } from '@tanstack/react-router';

// The New Table dialog warms the same component that ResourcePage will render.
export const LazyTablePage = lazyRouteComponent(
  () => import('@tomic/table-page/TablePage/index'),
  'TablePage',
);
