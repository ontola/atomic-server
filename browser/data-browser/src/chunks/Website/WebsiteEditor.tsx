import {
  lazy,
  Suspense,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent,
} from 'react';
import { flushSync } from 'react-dom';
import toast from 'react-hot-toast';
import { styled } from 'styled-components';
import {
  dataBrowser,
  useResource,
  useStore,
  type JSONValue,
  type Resource,
  type Store,
} from '@tomic/react';
import { constructOpenURL } from '@helpers/navigation';
import { useNavigateWithTransition } from '../../hooks/useNavigateWithTransition';
import {
  editTargets,
  fitSheet,
  sameTarget,
  scrollPage,
  scrollWithin,
  targetAt,
  targetRect,
  type EditTarget,
} from './editTargets';
import { documentStyles } from './documentStyles';
import { COVERED } from './previewHtml';
import { textTwin, typedText, type TextTwin } from './textTwin';
import type { WebsiteView } from './WebsiteFrame';
import type { WebsiteDraft } from './websiteExport';
import {
  commitWebsiteField,
  websiteFieldText,
  WebsiteNumberError,
} from './websiteInlineEditing';
import { updateWebsite, WebsiteSavePendingError } from './websiteModel';
import { replaceSourceText, WebsiteChangedError } from './websiteSource';

const CollaborativeEditor = lazy(() => import('../RTE/CollaborativeEditor'));

interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

type TextTarget = Extract<EditTarget, { kind: 'text' | 'field' }>;
type DocumentTarget = Extract<EditTarget, { kind: 'document' }>;
type At = { x: number; y: number } | undefined;

interface TextEditing {
  target: TextTarget;
  at: At;
  /** The value of a field, as it is stored. */
  value?: string | number;
}

type Editing = TextEditing | { target: DocumentTarget; at: At };

const isText = (editing: Editing): editing is TextEditing =>
  editing.target.kind !== 'document';

interface WebsiteEditorProps {
  view: WebsiteView<WebsiteDraft>;
  website: Resource;
  /** Off while the page without editing is on its way. */
  active: boolean;
  /** Something is typed in now. */
  onEditing(editing: boolean): void;
  /** Something is being saved now. */
  onSaving(saving: boolean): void;
}

const EDGE = 4;

const boxOf = (target: EditTarget, top: number): Box => {
  const rect = targetRect(target);

  return {
    left: rect.left - EDGE,
    top: rect.top + top - EDGE,
    width: rect.width + 2 * EDGE,
    height: rect.height + 2 * EDGE,
  };
};

const sameBox = (a: Box | undefined, b: Box | undefined) =>
  a === b ||
  (!!a &&
    !!b &&
    (['left', 'top', 'width', 'height'] as const).every(
      side => Math.abs(a[side] - b[side]) < 0.5,
    ));

/**
 * Changes a page in place. It lies over the frame with the page, takes every
 * click and key itself and reads from the frame what is under them: WebKit
 * gives no events of a frame without scripts to anyone.
 */
export function WebsiteEditor({
  view,
  website,
  active,
  onEditing,
  onSaving,
}: WebsiteEditorProps) {
  const { page, frame, scroller, sheet } = view;
  const store = useStore();
  const navigate = useNavigateWithTransition();
  const layer = useRef<HTMLDivElement>(null);
  const [targets, setTargets] = useState<{ target: EditTarget; box: Box }[]>(
    [],
  );
  const [hovered, setHovered] = useState<EditTarget>();
  const [focused, setFocused] = useState<EditTarget>();
  const [outline, setOutline] = useState<Box>();
  const [editing, setEditing] = useState<Editing>();
  const saves = useRef(0);
  const doc = frame.contentDocument;
  const pointed = editing?.target ?? hovered ?? focused;

  useEffect(() => {
    onEditing(!!editing);

    return () => onEditing(false);
  }, [editing, onEditing]);

  /** Follows the page: its height, where it is scrolled to, what moved. */
  const follow = useEffectEvent((known: { size: string }) => {
    const root = doc?.documentElement;
    if (!doc || !root) return;
    const height = Math.max(root.scrollHeight, frame.clientHeight);
    const size = `${root.clientWidth}:${height}`;

    if (known.size !== size) {
      known.size = size;
      fitSheet(sheet, height);
      scrollPage(frame, scroller);
      setTargets(
        editTargets(doc)
          .filter(target => canEdit(store, target))
          .map(target => ({ target, box: boxOf(target, scroller.scrollTop) })),
      );
    }

    const next = pointed && boxOf(pointed, scroller.scrollTop);
    setOutline(current => (sameBox(current, next) ? current : next));
  });

  useLayoutEffect(() => {
    const top = frame.contentWindow!.scrollY;
    fitSheet(sheet, frame.contentDocument!.documentElement.scrollHeight);
    scroller.scrollTo({ top, behavior: 'instant' });
    const known = { size: '' };
    let request = 0;

    const scroll = () => {
      scrollPage(frame, scroller);
      follow(known);
    };

    const loop = () => {
      follow(known);
      request = requestAnimationFrame(loop);
    };

    // The page it was on is gone, and what was on it as well.
    setHovered(undefined);
    setFocused(undefined);
    loop();
    scroller.addEventListener('scroll', scroll, { passive: true });

    return () => {
      cancelAnimationFrame(request);
      scroller.removeEventListener('scroll', scroll);
      fitSheet(sheet, undefined);
    };
  }, [frame, scroller, sheet]);

  // React listens to the wheel without being able to stop it.
  useEffect(() => {
    const element = layer.current;

    const wheel = (event: WheelEvent) => {
      const box = frame.getBoundingClientRect();
      if (
        !event.ctrlKey &&
        frame.contentDocument &&
        scrollWithin(
          frame.contentDocument,
          event.clientX - box.left,
          event.clientY - box.top,
          event.deltaX,
          event.deltaY,
        )
      )
        event.preventDefault();
    };

    element?.addEventListener('wheel', wheel, { passive: false });

    return () => element?.removeEventListener('wheel', wheel);
  }, [frame]);

  const at = ({ clientX, clientY }: { clientX: number; clientY: number }) => {
    if (!doc) return;
    const box = frame.getBoundingClientRect();
    const found = targetAt(doc, clientX - box.left, clientY - box.top);

    return found && canEdit(store, found) ? found : undefined;
  };

  const start = (target: EditTarget, from?: At) => {
    if (target.kind === 'open') {
      navigate(constructOpenURL(target.subject));

      return;
    }

    const next: Editing =
      target.kind === 'document'
        ? { target, at: from }
        : {
            target,
            at: from,
            value:
              target.kind === 'field'
                ? ((store
                    .getResourceLoading(target.subject)
                    .get(target.property) ?? '') as string | number)
                : undefined,
          };
    // At once: a phone opens its keyboard only within the tap itself.
    flushSync(() => setEditing(next));
  };

  const save = async ({ target, value }: TextEditing, text: string) => {
    if (target.kind === 'field')
      return commitWebsiteField(
        store,
        {
          subject: target.subject,
          property: target.property,
          original: value ?? '',
        },
        text,
        doc?.documentElement.lang || undefined,
      );

    await updateWebsite(store, store.getDrive()!, website, config => ({
      ...config,
      files: replaceSourceText(
        config.files,
        {
          file: page.file,
          number: target.number,
          source: page.artifact.source[page.file],
        },
        text,
      ),
    }));
  };

  /** Ends the typing; without a text, nothing changed. */
  const finish = (twin: TextTwin, text: string | undefined, next = false) => {
    if (!editing || !isText(editing)) return;
    const { target } = editing;
    setEditing(undefined);
    if (next)
      layer.current
        ?.querySelectorAll('button')
        [targets.findIndex(item => sameTarget(item.target, target))]?.focus();

    if (text === undefined) return twin.restore();

    saves.current += 1;
    onSaving(true);
    save(editing, text)
      .catch((error: unknown) => {
        // It is on this device, and goes to the server once that is there.
        if (error instanceof WebsiteSavePendingError) return;
        twin.restore();
        if (error instanceof WebsiteChangedError)
          toast.error(
            <span>
              “{text}” is not saved: someone else changed this in the meantime.
              Look at what it says now and try again.
            </span>,
          );
        else if (error instanceof WebsiteNumberError)
          toast.error(<span>“{text}” is not saved: a number goes here.</span>);
        else store.notifyError(error as Error);
      })
      .finally(() => {
        saves.current -= 1;
        if (!saves.current) onSaving(false);
      });
  };

  if (!active || !doc) return null;

  return (
    <Layer
      ref={layer}
      $on={hovered && !editing ? hovered.kind : undefined}
      onPointerDown={event => {
        if (event.target !== event.currentTarget) return;
        if (editing?.target.kind === 'document') setEditing(undefined);
        else if (editing)
          (document.activeElement as HTMLElement | null)?.blur();
      }}
      onPointerMove={(event: PointerEvent) => {
        if (event.pointerType === 'touch') return;
        const next = event.target === layer.current ? at(event) : undefined;
        if (!sameTarget(next, hovered)) setHovered(next);
      }}
      onPointerLeave={() => setHovered(undefined)}
      onClick={event => {
        if (event.target !== event.currentTarget) return;
        const box = frame.getBoundingClientRect();
        const x = event.clientX - box.left;
        const y = event.clientY - box.top;
        const target = at(event);
        // The tabs and menus of a page without scripts.
        doc.elementFromPoint(x, y)?.closest<HTMLElement>('label')?.click();
        if (target) start(target, { x: event.clientX, y: event.clientY });
      }}
    >
      {targets.map(({ target, box }, index) => (
        <Stop
          key={index}
          type='button'
          style={box}
          aria-label={labelOf(target)}
          onFocus={event => {
            if (event.currentTarget.matches(':focus-visible'))
              setFocused(target);
          }}
          onBlur={() => setFocused(undefined)}
          onClick={() => start(target)}
        />
      ))}
      {outline && pointed && (
        <Outline style={outline} $editing={!!editing} aria-hidden />
      )}
      {editing &&
        (isText(editing) ? (
          <TextEditor {...editing} onClose={finish} />
        ) : (
          <DocumentEditor
            {...editing}
            scroller={scroller}
            onClose={() => setEditing(undefined)}
          />
        ))}
    </Layer>
  );
}

/** Someone may read a row that they cannot change. */
function canEdit(store: Store, target: EditTarget): boolean {
  if (target.kind === 'text' || target.kind === 'open') return true;
  const resource = store.getResourceLoading(target.subject);
  if (target.kind === 'document') return !!resource.getLoroDoc();
  const value = resource.get(target.property) as JSONValue;

  return value === undefined || ['string', 'number'].includes(typeof value);
}

function labelOf(target: EditTarget): string {
  const text = target.kind === 'text' ? target.node.data : '';
  const shown = (text || target.element.textContent || '')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 60);
  if (target.kind === 'document') return 'Change this document';
  if (target.kind === 'open') return 'Open this in Atomic to change it';

  return `Change “${shown}”`;
}

/** Places the cursor where the click was, or selects all of the text. */
function placeCursor(input: HTMLElement, at: At) {
  const selection = window.getSelection();
  const range = at && rangeAt(at);

  if (range && input.contains(range.startContainer)) {
    selection?.removeAllRanges();
    selection?.addRange(range);
  } else selection?.selectAllChildren(input);
}

function rangeAt({ x, y }: { x: number; y: number }): Range | undefined {
  const position = document.caretPositionFromPoint?.(x, y);
  if (!position) return document.caretRangeFromPoint?.(x, y) ?? undefined;
  const range = document.createRange();
  range.setStart(position.offsetNode, position.offset);

  return range;
}

function TextEditor({
  target,
  at,
  value,
  onClose,
}: {
  target: TextTarget;
  at: At;
  value?: string | number;
  onClose(twin: TextTwin, text: string | undefined, next?: boolean): void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const twin = useRef<TextTwin>(undefined);
  const mounted = useRef(false);
  const isMultiline = target.kind === 'field' && typeof value === 'string';

  const close = (changed: boolean, next = false) => {
    const current = twin.current;
    if (!current) return;
    twin.current = undefined;
    const text = read(current);
    onClose(
      current,
      changed && text !== current.original ? text : undefined,
      next,
    );
  };

  const read = ({ input }: TextTwin) => {
    const text = typedText(input);

    return (isMultiline ? text : text.replace(/\s*\n\s*/g, ' ')).trim();
  };

  const start = useEffectEvent(() => {
    const made = textTwin(
      host.current!,
      target,
      value === undefined
        ? undefined
        : websiteFieldText(
            value,
            target.element.ownerDocument.documentElement.lang || undefined,
          ),
    );
    made.input.setAttribute('role', 'textbox');
    made.input.setAttribute('aria-label', labelOf(target));
    made.input.focus({ preventScroll: true });
    placeCursor(made.input, at);

    return made;
  });
  const leave = useEffectEvent(() => close(true));

  useLayoutEffect(() => {
    mounted.current = true;
    twin.current ??= start();
    const observer = new ResizeObserver(() => twin.current?.place());
    observer.observe(host.current!.offsetParent!);
    let request = 0;

    // A text in a bar that stays in view; the page itself scrolls first.
    const scrolled = () => {
      cancelAnimationFrame(request);
      request = requestAnimationFrame(() => twin.current?.place());
    };

    document.addEventListener('scroll', scrolled, true);

    return () => {
      mounted.current = false;
      observer.disconnect();
      cancelAnimationFrame(request);
      document.removeEventListener('scroll', scrolled, true);
      // Also when the page itself goes, by a key or a link. React's extra run
      // of every effect in development mounts it again at once.
      queueMicrotask(() => {
        if (!mounted.current) leave();
      });
    };
  }, []);

  return (
    <TextHost
      ref={host}
      onInput={() => {
        const current = twin.current;
        if (!current) return;
        const text = typedText(current.input);
        current.show(isMultiline ? text : text.replace(/\n/g, ' '));
        current.place();
      }}
      onBlur={() => close(true)}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) return;

        if (event.key === 'Enter' && !(isMultiline && event.shiftKey)) {
          event.preventDefault();
          close(true, true);
        } else if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          close(false, true);
        }
      }}
    />
  );
}

/** The document itself, in place of the article that shows it. */
function DocumentEditor({
  target,
  at,
  scroller,
  onClose,
}: {
  target: DocumentTarget;
  at: At;
  scroller: HTMLElement;
  onClose(): void;
}) {
  const resource = useResource(target.subject);
  const host = useRef<HTMLDivElement>(null);
  const id = useId();
  const [box, setBox] = useState<React.CSSProperties>();
  const inMenu = useRef(false);

  useLayoutEffect(() => {
    const { element } = target;
    const editor = host.current!;
    const view = element.ownerDocument.defaultView!;
    const sheet = documentStyles(element, `[data-website-document="${id}"]`);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    const had = element.getAttribute('style');
    const style = view.getComputedStyle(element);

    // The page makes room for what is typed.
    const place = () => {
      element.style.setProperty('box-sizing', 'border-box', 'important');
      element.style.setProperty(
        'height',
        `${editor.offsetHeight}px`,
        'important',
      );
      const rect = element.getBoundingClientRect();
      setBox({
        left: rect.left,
        top: rect.top + scroller.scrollTop,
        width: rect.width,
        padding: style.padding,
        borderWidth: style.borderWidth,
      });
    };

    // Never lower than it was, also while the editor loads: a page that gets
    // shorter for a moment scrolls.
    const { top, height } = element.getBoundingClientRect();
    editor.style.minHeight = `${height}px`;
    element.setAttribute(COVERED, '');
    place();
    // Without the text, its margin does not push the element down.
    const moved = top - element.getBoundingClientRect().top;
    if (moved)
      element.style.setProperty(
        'margin-top',
        `${parseFloat(style.marginTop) + moved}px`,
        'important',
      );
    place();
    // Not at once: that would resize what is being observed.
    let placing = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(placing);
      placing = requestAnimationFrame(place);
    });
    observer.observe(editor);
    observer.observe(element.ownerDocument.documentElement);

    let request = 0;

    // The editor loads by itself.
    const focus = () => {
      const text = editor.querySelector<HTMLElement>(
        '.tiptap[contenteditable="true"]',
      );

      if (!text) {
        request = requestAnimationFrame(focus);

        return;
      }

      text.focus({ preventScroll: true });
      if (at) placeCursorIn(text, at);
    };

    focus();

    return () => {
      cancelAnimationFrame(request);
      cancelAnimationFrame(placing);
      observer.disconnect();
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter(
        item => item !== sheet,
      );
      // What was typed, until the page is built again.
      const typed = editor.querySelector('.tiptap')?.cloneNode(true);

      if (typed instanceof HTMLElement) {
        typed
          .querySelectorAll('.ProseMirror-widget, button, input')
          .forEach(part => part.remove());
        element.innerHTML = typed.innerHTML;
      }

      element.removeAttribute(COVERED);
      if (had === null) element.removeAttribute('style');
      else element.setAttribute('style', had);
    };
  }, [target, scroller, id, at]);

  return (
    <DocumentHost
      ref={host}
      style={box}
      data-website-document={id}
      onKeyDownCapture={() => {
        // Escape first closes the menu of a `/` or `@`.
        inMenu.current = !!host.current?.querySelector('.suggestion');
      }}
      onKeyDown={event => {
        if (event.key === 'Escape' && !inMenu.current) onClose();
      }}
    >
      <Suspense fallback={null}>
        <CollaborativeEditor
          embedded
          resource={resource}
          doc={resource.getLoroDoc()!}
          property={dataBrowser.properties.documentContent}
        />
      </Suspense>
    </DocumentHost>
  );
}

function placeCursorIn(text: HTMLElement, at: NonNullable<At>) {
  const range = rangeAt(at);
  if (!range || !text.contains(range.startContainer)) return;
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

const Layer = styled.div<{ $on?: EditTarget['kind'] }>`
  position: absolute;
  inset: 0;
  overflow: clip;
  isolation: isolate;
  touch-action: pan-y pinch-zoom;
  cursor: ${p =>
    p.$on === undefined ? 'default' : p.$on === 'open' ? 'pointer' : 'text'};
`;
/** To reach a text with the keyboard; the layer takes the clicks. */
const Stop = styled.button`
  position: absolute;
  padding: 0;
  border: none;
  background: none;
  opacity: 0;
  pointer-events: none;
`;
const Outline = styled.div<{ $editing: boolean }>`
  position: absolute;
  pointer-events: none;
  box-sizing: border-box;
  border: ${p => (p.$editing ? 2 : 1.5)}px solid ${p => p.theme.colors.main};
  border-radius: 4px;
  /* So it can be seen on any colour. */
  box-shadow: 0 0 0 1px rgb(255 255 255 / 0.7);
`;
const TextHost = styled.div`
  position: absolute;
  color: transparent;
  -webkit-text-fill-color: transparent;
  cursor: text;

  ::selection {
    color: transparent;
    background: color-mix(
      in srgb,
      ${p => p.theme.colors.main} 35%,
      transparent
    );
  }
`;
const DocumentHost = styled.div`
  position: absolute;
  box-sizing: border-box;
  border: 0 solid transparent;
`;
