import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { TARGET_COLOR, threadColor, type ThreadSpec } from '../lib/loom.ts';
import { tagText } from '../lib/format.ts';
import { hasLanded, runProgress, type RingState } from '../lib/progress.ts';
import { chord, snapSound } from '../lib/sound.ts';
import type { MergeRun, RunKind } from '../lib/types.ts';
import { Loom, PullHandle } from './Loom.tsx';

interface MergeStageProps {
  kind: RunKind;
  /** What is queued, before the run starts. */
  sources: string[];
  target: string;
  run: MergeRun | null;
  /** Known before the run only; afterwards the log says whether tests ran. */
  hasTests?: boolean;
}

const RING_TOP = [52, 62, 72];
const RING_LABEL = ['No conflict left', 'Syntax', 'Your tests'];
const STATE_TEXT: Record<RingState, string> = { ok: 'passed', bad: 'failed', busy: 'checking', idle: 'waiting', off: 'not set' };

/**
 * The run as a rope. Each source is a thread: it waits at the top, moves down as its merge advances,
 * tangles with the target while the AI resolves a conflict, frays at the ring it failed, and ends in the handle.
 */
export function MergeStage({ kind, sources, target, run, hasTests }: MergeStageProps) {
  const progress = run ? runProgress(run) : null;
  const names = run ? run.sources : sources;
  const landed = run ? hasLanded(run) : false;
  const [opened, setOpened] = useState<string[]>([]);

  const knotted = progress?.sources.findIndex((s) => s.knot) ?? -1;
  const knot = progress?.sources[knotted]?.knot ?? undefined;
  const merge = kind === 'merge';

  const threads: ThreadSpec[] = names.map((name, i) => {
    const s = progress?.sources[i];
    const base = { id: `s${i}`, group: 'run', color: threadColor(i), tag: tagText(name) };
    if (!s || s.state === 'waiting' || s.state === 'skipped') return { ...base, stop: 'start', frayed: s?.state === 'skipped' };
    if (s.state === 'done') return { ...base, stop: 'end' };
    const at = !merge ? 1 : Math.min(2, s.stage);
    if (s.state === 'failed') return { ...base, stop: at < 0 ? 'gate' : `after${at}`, frayed: true };
    return { ...base, stop: at < 0 ? 'gate' : `ring${at}`, ...(s.knot ? { knot: s.knot } : {}) };
  });
  // The target runs all the way: it is what everything is merged into.
  threads.push({ id: 'target', group: 'run', color: TARGET_COLOR, tag: tagText(target), stop: run ? 'end' : 'start', ...(knot ? { knot } : {}) });

  const status = run?.status;
  const before = useRef(status);
  useEffect(() => {
    if (before.current === 'running' && status === 'succeeded') chord();
    if (before.current === 'running' && status === 'failed') snapSound();
    before.current = status;
  }, [status]);

  // The pull requests waiting for a person, in order.
  const waiting = (run?.results ?? []).flatMap((r) => {
    if (r.status === 'awaiting_review') return r.resolutionPrUrl ? [{ url: r.resolutionPrUrl, n: r.resolutionPrNumber }] : r.prUrl ? [{ url: r.prUrl, n: r.prNumber }] : [];
    return r.status === 'pr_opened' && r.prUrl ? [{ url: r.prUrl, n: r.prNumber }] : [];
  });
  const next = waiting.find((w) => !opened.includes(w.url)) ?? waiting[0];
  const left = waiting.filter((w) => !opened.includes(w.url)).length;
  const pullable = Boolean(next) && status !== 'running';

  const [word, caption] = !run
    ? [names.length ? 'Ready' : 'Empty', names.length ? `Into ${target}` : 'Add a pull request and its thread drops in.']
    : status === 'running'
      ? ['…', kind === 'review' ? 'Reading the changes' : `Into ${target}`]
      : landed
        ? ['Merged', `${target} has it.`]
        : pullable
          ? ['Pull', `${left > 0 ? `Opens #${next!.n} on GitHub.${left > 1 ? ` ${left} to go.` : ''}` : 'All opened.'} Nothing lands until you merge there.`]
          : status === 'failed'
            ? ['Stopped', `${target} was not changed by what failed.`]
            : ['Done', kind === 'review' ? 'Nothing was merged or pushed.' : `${target} is up to date.`];

  const rings: { k: number; label: string; state: RingState }[] = merge
    ? RING_LABEL.map((label, k) => {
        const known = progress && !(k === 2 && hasTests && status === 'running' && progress.rings[2] === 'off');
        return { k, label, state: known ? progress.rings[k] : k === 2 && !hasTests ? 'off' : 'idle' };
      })
    : [{ k: 1, label: kind === 'review' ? 'AI review' : 'Opens on GitHub', state: progress ? progress.rings[1] : 'idle' }];

  return (
    <Loom threads={threads} tagY={42} className="h-full overflow-hidden">
      <div className="absolute inset-x-[7%] top-0 h-[22%]" data-rope="" data-flat="group" data-w="8" aria-hidden="true" />
      <span className="absolute top-[24%]" data-stop="start" aria-hidden="true" />
      <span className="absolute top-[36%]" data-stop="gate" aria-hidden="true" />
      <div className="absolute left-[48%] right-[9%] top-[24%] h-[17%]" data-knot aria-hidden="true" />
      <div className="absolute left-[24%] w-11 -ml-[22px] top-[38%] h-[44%]" data-rope="" data-w="7" aria-hidden="true" />
      <ul aria-label="Checks">
        {rings.map((r) => (
          <li key={r.k} className="absolute left-[calc(24%+56px)] right-4 -translate-y-1/2" style={{ top: `${RING_TOP[r.k]}%` }} data-ring={r.state}>
            <span className={`font-display font-[750] text-[clamp(1rem,1.7vw,1.5rem)] leading-tight ${r.state === 'bad' ? 'text-bad' : r.state === 'off' ? 'text-soft' : ''}`}>{r.label}</span>{' '}
            <span className="text-sm text-soft">{!merge && r.state === 'ok' ? 'done' : STATE_TEXT[r.state]}</span>
          </li>
        ))}
      </ul>
      {RING_TOP.map((top, k) => (
        <span key={k} aria-hidden="true">
          <span className="absolute" style={{ top: `calc(${top}% - 26px)` }} data-stop={`ring${k}`} />
          <span className="absolute" style={{ top: `calc(${top}% + 26px)` }} data-stop={`after${k}`} />
        </span>
      ))}
      <div className="absolute left-[24%] top-[81%] lg:top-[82%] flex items-center gap-5 w-[74%]">
        <PullHandle
          name="end"
          disabled={!pullable}
          onPull={() => {
            if (!next) return;
            window.open(next.url, '_blank', 'noopener');
            setOpened((o) => (o.includes(next.url) ? o : [...o, next.url]));
          }}
          aria-label={pullable ? `Open pull request #${next!.n} on GitHub` : word}
          className="shrink-0 -ml-[39px] lg:-ml-[52px] !w-[78px] !h-[78px] lg:!w-[104px] lg:!h-[104px] !text-sm lg:!text-base !border-[7px]"
        >
          {word}
        </PullHandle>
        <p className="text-sm lg:text-base max-w-[24ch]" aria-live="polite">{caption}</p>
      </div>
    </Loom>
  );
}

/** Whether the lights are on. When a run lands while you watch, they spread out from the handle. */
export function useLit(run: MergeRun | null): boolean {
  const landed = run ? hasLanded(run) : false;
  const [lit, setLit] = useState(landed);
  const watched = useRef(false);
  if (run?.status === 'running') watched.current = true;
  useEffect(() => {
    if (landed === lit) return;
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!landed || !watched.current || reduced || !document.startViewTransition) {
      setLit(landed);
      return;
    }
    const handle = document.querySelector('[role="dialog"] .handle')?.getBoundingClientRect();
    const x = handle ? handle.left + handle.width / 2 : innerWidth / 2;
    const y = handle ? handle.top + handle.height / 2 : innerHeight / 2;
    document
      .startViewTransition(() => flushSync(() => setLit(true)))
      .ready.then(() =>
        document.documentElement.animate(
          { clipPath: [`circle(0 at ${x}px ${y}px)`, `circle(${Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y))}px at ${x}px ${y}px)`] },
          { duration: 620, easing: 'cubic-bezier(.2,.7,.2,1)', pseudoElement: '::view-transition-new(root)' }
        )
      )
      .catch(() => undefined);
  }, [landed, lit]);
  return lit;
}
