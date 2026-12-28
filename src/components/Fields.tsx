/** Form pieces shared by the project tabs: the save bar, saving, and the environment branches. */
import { useState, type CSSProperties, type KeyboardEvent } from 'react';
import { Loader2, Plus, X } from 'lucide-react';
import { threadColor } from '../lib/loom.ts';
import type { Project } from '../lib/types.ts';
import { Suggest } from './Dropdown.tsx';
import { labelClass, primaryButtonClass } from './Modal.tsx';

export function SaveBar({ dirty, saving, error, savedAt, onSave }: { dirty: boolean; saving: boolean; error: string | null; savedAt: number | null; onSave: () => void }) {
  return (
    <div className="flex flex-row-reverse items-center justify-end gap-4 pt-2">
      {error && (
        <span role="alert" className="text-sm text-bad">
          {error}
        </span>
      )}
      {!error && !dirty && savedAt && <span className="text-sm text-ok">Saved</span>}
      <button type="button" onClick={onSave} disabled={!dirty || saving} className={primaryButtonClass}>
        {saving && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
        Save
      </button>
    </div>
  );
}

export function useSaver(onSave: (patch: Partial<Project>) => Promise<Project>) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const run = async (patch: Partial<Project>) => {
    setSaving(true);
    setError(null);
    try {
      await onSave(patch);
      setSavedAt(Date.now());
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save.');
      return false;
    } finally {
      setSaving(false);
    }
  };
  return { saving, error, savedAt, run, setError };
}

/** The branches plus what is still typed in the box, so Save works without pressing Enter first. */
export function withTyped(branches: string[], typed: string): string[] {
  return [...new Set([...branches, ...typed.split(/[,\s]+/).filter(Boolean)])];
}

export function BranchesField({ branches, onChange, pending, onPendingChange, options = [] }: {
  branches: string[];
  onChange: (next: string[]) => void;
  pending: string;
  onPendingChange: (text: string) => void;
  /** Suggested while typing. */
  options?: string[];
}) {
  const [editing, setEditing] = useState<{ index: number; value: string } | null>(null);

  const commitEdit = () => {
    if (!editing) return;
    const value = editing.value.trim();
    const taken = branches.some((b, i) => b === value && i !== editing.index);
    onChange(!value || taken ? branches.filter((_, i) => i !== editing.index) : branches.map((b, i) => (i === editing.index ? value : b)));
    setEditing(null);
  };

  const addBranch = () => {
    if (!pending.trim()) return;
    onChange(withTyped(branches, pending));
    onPendingChange('');
  };

  const onBranchKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      addBranch();
    }
  };

  return (
    <div>
      <label htmlFor="branch-input" className={labelClass}>
        Environment Branches
      </label>
      <div className="field !flex flex-wrap items-center gap-2 !p-2 focus-within:border-act">
        {branches.map((b, index) =>
          editing?.index === index ? (
            <input
              key={`edit-${index}`}
              autoFocus
              onFocus={(e) => e.currentTarget.select()}
              aria-label={`Rename branch ${b}`}
              className="w-44 rounded-lg border-2 border-act bg-ground px-3 py-1 font-mono text-sm focus:outline-none"
              value={editing.value}
              onChange={(e) => setEditing({ index, value: e.target.value.replace(/[,\s]/g, '') })}
              onBlur={commitEdit}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitEdit();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  setEditing(null);
                }
              }}
            />
          ) : (
          <span key={b} className="strand inline-flex items-center gap-2 rounded-lg bg-raise pl-4 pr-2.5 py-1.5 font-mono text-sm" style={{ '--strand': threadColor(index) } as CSSProperties}>
            <button type="button" onClick={() => setEditing({ index, value: b })} title="Click to rename" aria-label={`Rename branch ${b}`} className="hover:underline">
              {b}
            </button>
            <button type="button" onClick={() => onChange(branches.filter((x) => x !== b))} aria-label={`Remove branch ${b}`} className="text-soft hover:text-bad">
              <X className="w-3 h-3" aria-hidden="true" />
            </button>
          </span>
          )
        )}
        <Suggest
          id="branch-input"
          wrapperClass="flex-1 min-w-[10rem]"
          options={options.filter((o) => !branches.includes(o))}
          onPick={(b) => {
            onChange(withTyped(branches, b));
            onPendingChange('');
          }}
          className="w-full border-0 bg-transparent px-1 py-0.5 text-sm font-mono focus:outline-none"
          value={pending}
          onChange={onPendingChange}
          onKeyDown={onBranchKey}
          onBlur={addBranch}
          placeholder={branches.length ? 'Add another…' : 'development, staging, main'}
        />
        <button type="button" onClick={addBranch} className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-sm font-bold text-act hover:bg-raise">
          <Plus className="w-3.5 h-3.5" aria-hidden="true" /> Add
        </button>
      </div>
      <p className="mt-2 text-sm text-soft">Press Enter after each branch, e.g. development, staging, main. Click a branch to rename it.</p>
    </div>
  );
}
