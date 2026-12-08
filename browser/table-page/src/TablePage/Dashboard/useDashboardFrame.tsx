import {
  core,
  dataBrowser,
  unknownSubject,
  useArray,
  useCanWrite,
  useResource,
  useResources,
  useStore,
  useString,
  useValue,
  type JSONValue,
  type Resource,
  type Store,
} from '@tomic/react';
import { lazy, Suspense, useMemo, useState, type ReactNode } from 'react';
import { styled } from 'styled-components';
import { useResourceUIHost } from '@tomic/resource-ui/ResourceUIHost';
import {
  BLOCK_KIND_LABELS,
  GRID_COLUMNS,
  defaultSizeFor,
  isBlockKind,
  parseLayout,
} from '../../DashboardPage/dashboardBlocks.js';

const BlockConfigDialog = lazy(() =>
  import('../../DashboardPage/BlockConfigDialog.js').then(module => ({
    default: module.BlockConfigDialog,
  })),
);
const BlockRenderer = lazy(() =>
  import('../../DashboardPage/BlockRenderer.js').then(module => ({
    default: module.BlockRenderer,
  })),
);

interface DashboardFrameSnapshot {
  subject: string;
  title: string;
  canWrite: boolean;
  blocks: {
    subject: string;
    kind: string;
    title: string;
    w: number;
    h: number;
  }[];
}

interface DashboardFrameResult {
  capability?: {
    snapshot: DashboardFrameSnapshot;
    request(
      action: string,
      args: Record<string, unknown>,
      active: () => boolean,
    ): Promise<unknown>;
  };
  overlay: ReactNode;
}

interface Slot {
  subject: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

const MAX_SLOTS = 100;
const MAX_COORDINATE = 16_384;

function isDashboard(dashboard: Resource): boolean {
  return (
    !dashboard.error && dashboard.hasClasses(dataBrowser.classes.dashboard)
  );
}

function isDashboardBlock(dashboard: Resource, block: Resource): boolean {
  return (
    !block.error &&
    block.hasClasses(dataBrowser.classes.block) &&
    block.get(core.properties.parent) === dashboard.subject
  );
}

function blockSubjects(dashboard: Resource): string[] {
  const subjects = dashboard.get(dataBrowser.properties.dashboardBlocks);

  return Array.isArray(subjects)
    ? subjects.filter(
        (subject): subject is string => typeof subject === 'string',
      )
    : [];
}

function overlaps(a: Slot, b: Slot): boolean {
  return (
    a.x < b.x + b.width &&
    b.x < a.x + a.width &&
    a.y < b.y + b.height &&
    b.y < a.y + a.height
  );
}

function coordinates(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    Math.abs(value) <= MAX_COORDINATE
  );
}

function readSlots(value: unknown, subjects: ReadonlySet<string>): Slot[] {
  if (!Array.isArray(value) || value.length > MAX_SLOTS) {
    throw new Error('Invalid dashboard slot list.');
  }

  const slots: Slot[] = [];

  for (const raw of value) {
    if (!raw || typeof raw !== 'object')
      throw new Error('Invalid dashboard slot.');
    const { subject, x, y, width, height } = raw as Record<string, unknown>;

    if (
      typeof subject !== 'string' ||
      !subjects.has(subject) ||
      !coordinates(x) ||
      !coordinates(y) ||
      !coordinates(width) ||
      !coordinates(height) ||
      width <= 0 ||
      height <= 0
    ) {
      throw new Error('Invalid dashboard slot.');
    }

    const slot = { subject, x, y, width, height };

    if (
      slots.some(other => other.subject === subject || overlaps(other, slot))
    ) {
      throw new Error('Dashboard slots cannot overlap.');
    }

    slots.push(slot);
  }

  return slots;
}

async function requireWrite(
  store: Store,
  resource: Resource,
  active: () => boolean,
): Promise<void> {
  const agent = store.getAgent();
  const [allowed] = await resource.canWrite(agent?.subject);

  if (!allowed || store.getAgent() !== agent || !active()) {
    throw new Error('This dashboard resource is read-only.');
  }
}

/** Adapts the selected Dashboard resource to an untrusted collection view. */
export function useDashboardFrame(
  subject: string | undefined,
): DashboardFrameResult {
  const store = useStore();
  const { links, navigateWithTransition } = useResourceUIHost();
  const dashboard = useResource(subject ?? unknownSubject);
  const writable = useCanWrite(dashboard);
  const [title] = useString(dashboard, core.properties.name);
  const [storedBlocks] = useArray(
    dashboard,
    dataBrowser.properties.dashboardBlocks,
  );
  const [storedLayout] = useValue(
    dashboard,
    dataBrowser.properties.dashboardLayout,
  );
  const layout = useMemo(
    () => parseLayout(storedLayout as JSONValue),
    [storedLayout],
  );
  const propKey = JSON.stringify(storedBlocks ?? []);
  const blockIds = useMemo(() => JSON.parse(propKey) as string[], [propKey]);
  const blocks = useResources(blockIds);
  const [composition, setComposition] = useState<{
    subject: string;
    slots: Slot[];
  }>();
  const [configuring, setConfiguring] = useState<{
    subject: string;
    block: string;
  }>();

  if (!subject || !isDashboard(dashboard)) return { overlay: null };

  const allowed = new Set(
    blockIds.filter(id => {
      const block = blocks.get(id);

      return block && isDashboardBlock(dashboard, block);
    }),
  );
  const placements = new Map(
    layout.map(placement => [placement.subject, placement]),
  );
  const snapshot: DashboardFrameSnapshot = {
    subject,
    title: title ?? dashboard.title,
    canWrite: writable,
    blocks: [...allowed].map(id => {
      const block = blocks.get(id)!;
      const kind = block.get(dataBrowser.properties.blockKind);
      const { w, h } =
        placements.get(id) ?? defaultSizeFor(isBlockKind(kind) ? kind : 'text');

      return {
        subject: id,
        title: block.title,
        kind: typeof kind === 'string' ? kind : 'text',
        w,
        h,
      };
    }),
  };

  const request = async (
    action: string,
    args: Record<string, unknown>,
    frameActive: () => boolean,
  ): Promise<unknown> => {
    const agent = store.getAgent();
    const active = () => frameActive() && store.getAgent() === agent;
    const current = await store.getResource(subject);
    if (!isDashboard(current) || !active())
      throw new Error('Dashboard unavailable.');

    const members = blockSubjects(current);

    if (action === 'slots') {
      const slots = readSlots(args.slots, new Set(members));
      const resources = await Promise.all(
        slots.map(slot => store.getResource(slot.subject)),
      );
      if (!active()) return;

      // A reference alone does not grant access to embed a different dashboard's block.
      const currentMembers = new Set(blockSubjects(current));
      const visible = slots.filter(
        (slot, index) =>
          currentMembers.has(slot.subject) &&
          isDashboardBlock(current, resources[index]),
      );
      setComposition(previous =>
        previous?.subject === subject &&
        JSON.stringify(previous.slots) === JSON.stringify(visible)
          ? previous
          : { subject, slots: visible },
      );

      return;
    }

    if (action === 'open') {
      void navigateWithTransition(links.constructOpenURL(subject));

      return;
    }

    await requireWrite(store, current, active);

    if (action === 'rename') {
      const name = typeof args.name === 'string' ? args.name.trim() : '';
      if (!name || name.length > 200)
        throw new Error('Invalid dashboard name.');

      await current.set(core.properties.name, name);
      await current.save();

      return;
    }

    if (action === 'add') {
      if (!isBlockKind(args.kind))
        throw new Error('Unsupported type of dashboard block.');

      const block = await store.newResource({
        parent: subject,
        isA: dataBrowser.classes.block,
        propVals: {
          [core.properties.name]: BLOCK_KIND_LABELS[args.kind],
          [dataBrowser.properties.blockKind]: args.kind,
        },
      });
      await block.save();
      await current.push(
        dataBrowser.properties.dashboardBlocks,
        [block.subject],
        true,
      );
      await current.save();
      if (active()) setConfiguring({ subject, block: block.subject });

      return { subject: block.subject };
    }

    const id = args.subject;

    if (typeof id !== 'string' || !members.includes(id)) {
      throw new Error('This block is outside the active dashboard.');
    }

    const block = await store.getResource(id);
    const latestMembers = blockSubjects(current);

    if (
      !active() ||
      !latestMembers.includes(id) ||
      !isDashboardBlock(current, block)
    ) {
      throw new Error('This block is outside the active dashboard.');
    }

    const currentLayout = parseLayout(
      current.get(dataBrowser.properties.dashboardLayout) as JSONValue,
    );
    const remaining = currentLayout.filter(
      placement => placement.subject !== id,
    );

    switch (action) {
      case 'configure':
        await requireWrite(store, block, active);
        setConfiguring({ subject, block: id });

        return;

      case 'move': {
        const { direction } = args;
        if (direction !== -1 && direction !== 1)
          throw new Error('Invalid block direction.');
        const from = latestMembers.indexOf(id);
        const to = from + direction;
        if (to < 0 || to >= latestMembers.length) return;
        latestMembers.splice(from, 1);
        latestMembers.splice(to, 0, id);
        await current.set(
          dataBrowser.properties.dashboardBlocks,
          latestMembers,
          false,
        );
        break;
      }

      case 'resize': {
        const { w } = args;

        if (
          typeof w !== 'number' ||
          !Number.isInteger(w) ||
          w < 1 ||
          w > GRID_COLUMNS
        ) {
          throw new Error('Invalid block width.');
        }

        const kind = block.get(dataBrowser.properties.blockKind);
        const h =
          currentLayout.find(placement => placement.subject === id)?.h ??
          defaultSizeFor(isBlockKind(kind) ? kind : 'text').h;

        await current.set(dataBrowser.properties.dashboardLayout, [
          ...remaining,
          { subject: id, w, h },
        ]);
        break;
      }

      case 'remove':
        await requireWrite(store, block, active);
        await current.set(
          dataBrowser.properties.dashboardBlocks,
          latestMembers.filter(member => member !== id),
          false,
        );
        await current.set(dataBrowser.properties.dashboardLayout, remaining);
        await current.save();
        await block.destroy();

        return;
      default:
        throw new Error('Unsupported dashboard operation.');
    }

    await current.save();
  };

  const overlay = (
    <>
      <Overlay>
        {composition?.subject === subject &&
          composition.slots
            .filter(slot => allowed.has(slot.subject))
            .map(slot => (
              <Content
                key={slot.subject}
                data-testid='dashboard-block-content'
                style={{
                  left: slot.x,
                  top: slot.y,
                  width: slot.width,
                  height: slot.height,
                }}
              >
                <Suspense fallback={null}>
                  <BlockRenderer subject={slot.subject} />
                </Suspense>
              </Content>
            ))}
      </Overlay>
      {configuring?.subject === subject && allowed.has(configuring.block) && (
        <Suspense fallback={null}>
          <BlockConfigDialog
            blockSubject={configuring.block}
            show
            bindShow={show => {
              if (!show) setConfiguring(undefined);
            }}
          />
        </Suspense>
      )}
    </>
  );

  return { capability: { snapshot, request }, overlay };
}

const Overlay = styled.div`
  isolation: isolate;
  position: absolute;
  inset: 0;
  overflow: clip;
  pointer-events: none;
`;

const Content = styled.div`
  position: absolute;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  pointer-events: auto;

  > * {
    flex: 1;
  }
`;
