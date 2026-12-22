import { useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

interface ModalProps {
  title: string;
  onClose: () => void;
  children: ReactNode;
  /** Blocks closing (e.g. while a request is in flight). */
  locked?: boolean;
  /** Fills the window, with this beside the content (the merge rope). */
  stage?: ReactNode;
  /** The lights are on: everything here has been merged. */
  lit?: boolean;
}

// Where a full-window dialog opens from.
if (typeof window !== 'undefined') {
  window.addEventListener(
    'pointerdown',
    (e) => {
      document.documentElement.style.setProperty('--ox', `${e.clientX}px`);
      document.documentElement.style.setProperty('--oy', `${e.clientY}px`);
    },
    true
  );
}

const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary';

export function Modal({ title, onClose, children, locked = false, stage, lit = false }: ModalProps) {
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const previouslyFocused = document.activeElement as HTMLElement | null;
    panelRef.current?.querySelector<HTMLElement>('[data-content] :is(input, select, textarea, button):not(:disabled)')?.focus({ preventScroll: true });
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = '';
      previouslyFocused?.focus?.();
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !locked) onClose();
      if (e.key !== 'Tab' || !panelRef.current) return;
      const items = [...panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.getClientRects().length > 0);
      const [first, last] = [items[0], items[items.length - 1]];
      const inside = panelRef.current.contains(document.activeElement);
      if (e.shiftKey && (document.activeElement === first || !inside)) {
        e.preventDefault();
        last?.focus();
      } else if (!e.shiftKey && (document.activeElement === last || !inside)) {
        e.preventDefault();
        first?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, locked]);

  const head = (
    <div className="flex items-start justify-between gap-4">
      <h2 id="modal-title" className={`min-w-0 [overflow-wrap:anywhere] ${stage ? 'text-[clamp(1.9rem,3.6vw,3.4rem)]' : 'text-3xl'}`}>
        {title}
      </h2>
      <button type="button" onClick={onClose} disabled={locked} aria-label="Close" className="shrink-0 grid place-items-center w-11 h-11 -mt-1 rounded-full bg-raise text-ink hover:bg-act hover:text-on-act disabled:opacity-40 transition-colors">
        <X className="w-5 h-5" aria-hidden="true" />
      </button>
    </div>
  );

  if (stage) {
    return createPortal(
      <div ref={panelRef} role="dialog" aria-modal="true" aria-labelledby="modal-title" className={`fixed inset-0 z-50 overflow-y-auto code-scroll bg-ground text-ink motion-safe:animate-flood ${lit ? 'lit' : ''}`}>
        <div className="grid lg:grid-cols-[minmax(380px,42%)_minmax(0,1fr)]">
          <div className="h-[470px] lg:h-dvh lg:sticky lg:top-0 bg-ground">{stage}</div>
          <div data-content className="min-w-0 px-5 sm:px-10 lg:pl-8 lg:pr-[max(2.5rem,5vw)] py-8 lg:py-12 max-w-4xl w-full space-y-9">
            {head}
            {children}
          </div>
        </div>
      </div>,
      document.body
    );
  }

  return createPortal(
    <div
      className="fixed inset-0 z-50 grid place-items-center overflow-y-auto bg-[#041615]/85 p-4 animate-fade"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !locked) onClose();
      }}
    >
      <div ref={panelRef} role="dialog" aria-modal="true" aria-labelledby="modal-title" className="w-full max-w-lg my-8 rounded-[22px] bg-ground text-ink p-7 sm:p-9 space-y-7 animate-pop">
        {head}
        <div data-content>{children}</div>
      </div>
    </div>,
    document.body
  );
}

export const inputClass = 'field text-base';
export const labelClass = 'block text-sm font-bold text-ink mb-2';
export const primaryButtonClass = 'btn text-sm';
export const secondaryButtonClass = 'btn btn-quiet text-sm';
