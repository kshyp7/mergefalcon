/**
 * MergeFalcon's own dropdowns, so they look and work the same in every browser:
 * Select (one), MultiSelect (several) and Suggest (a text box with suggestions).
 */
import { useEffect, useId, useRef, useState, type InputHTMLAttributes, type ClipboardEvent, type KeyboardEvent, type ReactNode } from 'react';
import { Check, ChevronDown, Loader2 } from 'lucide-react';

export interface Option {
  value: string;
  label?: string;
}

const MAX_SHOWN = 100;
const labelOf = (o: Option) => o.label ?? o.value;
const matching = (options: Option[], text: string) => options.filter((o) => labelOf(o).toLowerCase().includes(text.trim().toLowerCase()));

/** Open or closed, and which side has room. Closes on a click anywhere else. */
function usePopup() {
  const box = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [up, setUp] = useState(false);
  const [active, setActive] = useState(-1);
  const show = (at = -1) => {
    const r = box.current?.getBoundingClientRect();
    if (r) setUp(innerHeight - r.bottom < 340 && r.top > innerHeight - r.bottom);
    setActive(at);
    setOpen(true);
  };
  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
    };
  }, [open]);
  return { box, open, setOpen, up, active, setActive, show };
}

/** Arrow keys, Home and End move the highlighted option. */
function move(key: string, active: number, count: number): number | null {
  if (count === 0) return null;
  if (key === 'ArrowDown') return Math.min(count - 1, active + 1);
  if (key === 'ArrowUp') return Math.max(0, active - 1);
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return null;
}

function Popup({ up, children }: { up: boolean; children: ReactNode }) {
  return <div className={`absolute left-0 right-0 z-30 min-w-[min(15rem,75vw)] overflow-hidden rounded-[14px] border-2 border-act bg-panel text-left font-normal shadow-[0_18px_40px_#0416158c] ${up ? 'bottom-full mb-2' : 'top-full mt-2'}`}>{children}</div>;
}

function List({ id, label, options, selected, multiple = false, active, onActive, onPick, mono, empty }: {
  id: string;
  label: string;
  options: Option[];
  selected: string[];
  multiple?: boolean;
  active: number;
  onActive: (i: number) => void;
  onPick: (o: Option) => void;
  mono?: boolean;
  empty?: ReactNode;
}) {
  const ref = useRef<HTMLUListElement>(null);
  useEffect(() => {
    ref.current?.querySelector('[data-active]')?.scrollIntoView({ block: 'nearest' });
  }, [active]);
  return (
    <>
      <ul ref={ref} id={id} role="listbox" aria-label={label} aria-multiselectable={multiple || undefined} className="code-scroll max-h-64 overflow-y-auto p-1.5">
        {options.map((o, i) => {
          const on = selected.includes(o.value);
          return (
            <li
              key={o.value}
              id={`${id}-${i}`}
              role="option"
              aria-selected={on}
              data-active={i === active || undefined}
              onPointerMove={() => i !== active && onActive(i)}
              onMouseDown={(e) => e.preventDefault()} // the focus stays where it is
              onClick={() => onPick(o)}
              className={`flex min-h-11 cursor-pointer items-center gap-3 rounded-lg px-3 py-2 text-base ${mono ? 'font-mono' : ''} ${i === active ? 'bg-raise' : ''}`}
            >
              {multiple && (
                <span aria-hidden="true" className={`grid h-5 w-5 shrink-0 place-items-center rounded-md border-2 ${on ? 'border-act bg-act text-on-act' : 'border-edge'}`}>
                  {on && <Check className="h-3.5 w-3.5" strokeWidth={4} />}
                </span>
              )}
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{labelOf(o)}</span>
              {!multiple && on && <Check className="h-4 w-4 shrink-0 text-act" strokeWidth={3} aria-hidden="true" />}
            </li>
          );
        })}
      </ul>
      {options.length === 0 && empty && <p className="px-4 pb-3.5 text-sm text-soft">{empty}</p>}
    </>
  );
}

interface TriggerProps {
  id: string;
  /** What is chosen, for screen readers and the list. */
  label: string;
  options: Option[];
  placeholder?: string;
  mono?: boolean;
  describedBy?: string;
}

const triggerClass = 'field flex items-center justify-between gap-3 text-left text-base font-normal';

export function Select({ id, label, options, value, onChange, placeholder = 'Select…', mono, describedBy }: TriggerProps & { value: string; onChange: (value: string) => void }) {
  const p = usePopup();
  const listId = `${id}-list`;
  const typed = useRef({ text: '', at: 0 });
  const current = options.find((o) => o.value === value);
  const open = () => p.show(Math.max(0, options.findIndex((o) => o.value === value)));
  const pick = (o: Option) => {
    onChange(o.value);
    p.setOpen(false);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Tab') return p.setOpen(false);
    if (e.key === 'Escape') {
      if (!p.open) return;
      e.stopPropagation(); // closes the list, not the dialog around it
      return p.setOpen(false);
    }
    const letter = e.key.length === 1 && e.key !== ' ' && !e.metaKey && !e.ctrlKey && !e.altKey;
    if (letter) {
      // Typing jumps to the option that starts with it.
      typed.current = { text: (e.timeStamp - typed.current.at < 700 ? typed.current.text : '') + e.key.toLowerCase(), at: e.timeStamp };
      const at = options.findIndex((o) => labelOf(o).toLowerCase().startsWith(typed.current.text));
      if (at >= 0) p.show(at);
      return;
    }
    if (!p.open) {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return; // Enter and Space click the button
      e.preventDefault();
      return open();
    }
    const next = move(e.key, p.active, options.length);
    if (next !== null) {
      e.preventDefault();
      p.setActive(next);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (options[p.active]) pick(options[p.active]);
    }
  };
  return (
    <div ref={p.box} className="relative">
      <button
        type="button"
        id={id}
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={p.open}
        aria-controls={p.open ? listId : undefined}
        aria-activedescendant={p.open && p.active >= 0 ? `${listId}-${p.active}` : undefined}
        aria-label={label}
        aria-describedby={describedBy}
        onClick={() => (p.open ? p.setOpen(false) : open())}
        onKeyDown={onKey}
        className={`${triggerClass} ${mono ? 'font-mono' : ''}`}
      >
        <span className={`min-w-0 [overflow-wrap:anywhere] ${current ? '' : 'text-soft'}`}>{current ? labelOf(current) : placeholder}</span>
        <ChevronDown className={`h-5 w-5 shrink-0 text-soft transition-transform ${p.open ? 'rotate-180' : ''}`} strokeWidth={2.5} aria-hidden="true" />
      </button>
      {p.open && (
        <Popup up={p.up}>
          <List id={listId} label={label} options={options} selected={[value]} active={p.active} onActive={p.setActive} onPick={pick} mono={mono} />
        </Popup>
      )}
    </div>
  );
}

/** Several options, kept in the order they were ticked. With `search`, a name that is not in the list can be typed too, and with `readList` several can be pasted at once. */
export function MultiSelect({ id, label, options, value, onChange, placeholder = 'Select one or more…', mono, describedBy, search, readList, loading = false }: TriggerProps & {
  value: string[];
  onChange: (value: string[]) => void;
  /** Placeholder of the search box; no search box without it. */
  search?: string;
  /** Reads a pasted list. Text that holds no list is pasted into the search box as usual. */
  readList?: (text: string) => { names: string[]; skipped: string[] };
  loading?: boolean;
}) {
  const p = usePopup();
  const listId = `${id}-list`;
  const [text, setText] = useState('');
  const [pasted, setPasted] = useState('');
  const button = useRef<HTMLButtonElement>(null);
  const wanted = text.trim();
  // Ticked names that were typed by hand stay in the list, so they can be unticked.
  const all = [...value.filter((v) => !options.some((o) => o.value === v)).map((v) => ({ value: v })), ...options] as Option[];
  const found = matching(all, text);
  const shown = found.slice(0, MAX_SHOWN);
  if (search && !loading && wanted && !/\s/.test(wanted) && !all.some((o) => o.value === wanted)) shown.push({ value: wanted, label: `Use "${wanted}"` });

  const toggle = (o: Option) => {
    setPasted('');
    onChange(value.includes(o.value) ? value.filter((v) => v !== o.value) : [...value, o.value]);
    if (text) {
      setText(''); // ready to look for the next one
      p.setActive(-1);
    }
  };
  const open = () => {
    setText('');
    setPasted('');
    p.show(search ? -1 : 0);
  };
  const onPaste = (e: ClipboardEvent) => {
    const list = readList?.(e.clipboardData.getData('text'));
    if (!list?.names.length || list.names.length + list.skipped.length < 2) return;
    e.preventDefault();
    const fresh = list.names.filter((n) => !value.includes(n));
    const had = list.names.length - fresh.length;
    if (fresh.length) onChange([...value, ...fresh]);
    open();
    setPasted([
      `${fresh.length} added.`,
      had > 0 && `${had} already ticked.`,
      list.skipped.length > 0 && `Not a branch name: ${list.skipped.slice(0, 3).map((s) => `"${s.length > 40 ? `${s.slice(0, 40)}…` : s}"`).join(', ')}${list.skipped.length > 3 ? ` and ${list.skipped.length - 3} more` : ''}.`,
    ].filter(Boolean).join(' '));
  };
  const close = () => {
    p.setOpen(false);
    button.current?.focus({ preventScroll: true });
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Tab') {
      // From the search box, Tab goes to Select all, Clear and Done.
      return;
    }
    if (e.key === 'Escape') {
      if (!p.open) return;
      e.stopPropagation();
      return close();
    }
    if ((e.target as HTMLElement).closest('[data-foot]')) return;
    if (!p.open) {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      e.preventDefault();
      return open();
    }
    const inText = (e.target as HTMLElement).tagName === 'INPUT';
    const next = inText && (e.key === 'Home' || e.key === 'End') ? null : move(e.key, p.active, shown.length);
    if (next !== null) {
      e.preventDefault();
      p.setActive(next);
    } else if (e.key === 'Enter' || (e.key === ' ' && !inText)) {
      e.preventDefault(); // never sends the form
      const o = shown[p.active] ?? (wanted && shown.length === 1 ? shown[0] : undefined);
      if (o) toggle(o);
    }
  };
  const activeId = p.open && p.active >= 0 && shown[p.active] ? `${listId}-${p.active}` : undefined;
  const names = value.map((v) => labelOf(options.find((o) => o.value === v) ?? { value: v }));
  return (
    <div ref={p.box} className="relative" onKeyDown={onKey} onPaste={onPaste}>
      <button
        ref={button}
        type="button"
        id={id}
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={p.open}
        aria-controls={p.open ? listId : undefined}
        aria-activedescendant={search ? undefined : activeId}
        aria-label={`${label}: ${names.length ? names.join(', ') : 'none chosen'}`}
        aria-describedby={describedBy}
        onClick={() => (p.open ? p.setOpen(false) : open())}
        className={`${triggerClass} ${mono ? 'font-mono' : ''}`}
      >
        <span className={`min-w-0 [overflow-wrap:anywhere] ${names.length ? '' : 'text-soft'}`}>{names.length ? names.map((n, i) => <span key={n} className="inline-block max-w-full">{n}{i < names.length - 1 && <>,&nbsp;</>}</span>) : placeholder}</span>
        <span className="flex shrink-0 items-center gap-2">
          {names.length > 1 && <span className="rounded-full bg-act px-2 font-sans text-sm font-bold text-on-act" aria-hidden="true">{names.length}</span>}
          <ChevronDown className={`h-5 w-5 text-soft transition-transform ${p.open ? 'rotate-180' : ''}`} strokeWidth={2.5} aria-hidden="true" />
        </span>
      </button>
      {p.open && (
        <Popup up={p.up}>
          {search && (
            <div className="border-b-2 border-line p-2.5">
              <input
                autoFocus
                role="combobox"
                aria-expanded="true"
                aria-controls={listId}
                aria-activedescendant={activeId}
                aria-label={search}
                className="field font-mono text-base"
                value={text}
                onChange={(e) => {
                  setText(e.target.value);
                  p.setActive(e.target.value.trim() ? 0 : -1);
                }}
                placeholder={search}
                autoComplete="off"
                spellCheck={false}
              />
              <p role="status" className={pasted ? 'px-1.5 pt-2 font-sans text-sm [overflow-wrap:anywhere]' : 'sr-only'}>
                {pasted}
              </p>
            </div>
          )}
          {loading && (
            <p className="flex items-center gap-2 px-4 pt-3.5 text-sm text-soft">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading…
            </p>
          )}
          <List id={listId} label={label} options={shown} selected={value} multiple active={p.active} onActive={p.setActive} onPick={toggle} mono={mono} empty={loading ? null : 'Nothing to choose from.'} />
          {found.length > MAX_SHOWN && <p className="px-4 pb-3 text-sm text-soft">{found.length - MAX_SHOWN} more. Search to find them.</p>}
          <div data-foot className="flex items-center gap-5 border-t-2 border-line px-4 py-2.5 font-sans text-sm">
            {!search && options.length > 1 && value.length < options.length && (
              <button type="button" className="see" onClick={() => onChange([...value, ...options.map((o) => o.value).filter((v) => !value.includes(v))])}>
                Select all
              </button>
            )}
            {value.length > 0 && (
              <button type="button" className="see" onClick={() => {
                setPasted('');
                onChange([]);
              }}>
                Clear
              </button>
            )}
            <button type="button" className="see ml-auto" onClick={close}>
              Done
            </button>
          </div>
        </Popup>
      )}
    </div>
  );
}

/** A text box that suggests while you type. Anything else can still be typed. */
export function Suggest({ options, value, onChange, onPick, wrapperClass = '', onKeyDown, ...input }: Omit<InputHTMLAttributes<HTMLInputElement>, 'onChange' | 'value' | 'list'> & {
  options: string[];
  value: string;
  onChange: (text: string) => void;
  /** A suggestion was chosen; without it, the suggestion fills the box. */
  onPick?: (value: string) => void;
  wrapperClass?: string;
}) {
  const p = usePopup();
  const listId = useId();
  const shown = matching(options.map((o) => ({ value: o })), value).slice(0, MAX_SHOWN);
  const visible = p.open && shown.length > 0;
  const pick = (o: Option) => {
    (onPick ?? onChange)(o.value);
    p.setOpen(false);
  };
  return (
    <div ref={p.box} className={`relative ${wrapperClass}`}>
      <input
        {...input}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={visible}
        aria-controls={visible ? listId : undefined}
        aria-activedescendant={visible && shown[p.active] ? `${listId}-${p.active}` : undefined}
        autoComplete="off"
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
          p.show();
        }}
        onClick={() => !p.open && p.show()}
        onKeyDown={(e) => {
          if (e.key === 'Tab') p.setOpen(false);
          else if (e.key === 'Escape' && visible) {
            e.stopPropagation();
            return p.setOpen(false);
          } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            if (!p.open) return p.show(0);
            return p.setActive(move(e.key, p.active, shown.length) ?? -1);
          } else if (e.key === 'Enter' && visible && shown[p.active]) {
            e.preventDefault();
            return pick(shown[p.active]);
          }
          onKeyDown?.(e);
        }}
      />
      {visible && (
        <Popup up={p.up}>
          <List id={listId} label="Suggestions" options={shown} selected={[]} active={p.active} onActive={p.setActive} onPick={pick} mono={input.className?.includes('font-mono')} />
        </Popup>
      )}
    </div>
  );
}
