import { useEffect, useLayoutEffect, useRef, type CSSProperties, type ReactNode } from 'react';
import { LoomEngine, threadColor, type ThreadSpec } from '../lib/loom.ts';
import { tagText } from '../lib/format.ts';
import type { Project } from '../lib/types.ts';

/** Threads drawn behind and through its children. See lib/loom.ts for the data-* attributes that steer them. */
export function Loom({ threads, tagY, className = '', children }: { threads: ThreadSpec[]; tagY?: number; className?: string; children: ReactNode }) {
  const host = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLCanvasElement>(null);
  const front = useRef<HTMLCanvasElement>(null);
  const engine = useRef<LoomEngine | null>(null);

  useLayoutEffect(() => {
    engine.current = new LoomEngine(host.current!, back.current!, front.current!);
    return () => engine.current?.destroy();
  }, []);
  // Every render may move a peg or change a ring, so the engine re-reads the DOM each time.
  useLayoutEffect(() => engine.current?.set(threads));

  return (
    <div ref={host} data-tag-y={tagY} className={`loom ${className}`}>
      <canvas ref={back} data-layer="back" aria-hidden="true" />
      <div className="loom-words h-full">{children}</div>
      <canvas ref={front} data-layer="front" aria-hidden="true" />
    </div>
  );
}

/** A project's threads: one per environment branch of each repository, at most `max`. */
export function projectThreads(p: Project, max: number, firstColor = 0, extra: Partial<ThreadSpec> = {}): ThreadSpec[] {
  const names = p.repositories.flatMap((r) => p.branches.map((b) => ({ r, b })));
  const list = names.length ? names : (p.branches.length ? p.branches : [p.name]).map((b) => ({ r: '', b }));
  return list.slice(0, Math.max(1, max)).map(({ r, b }, i) => ({ id: `${p.id}/${r}/${b}`, group: p.id, color: threadColor(firstColor + i), tag: tagText(b), ...extra }));
}

const FAR = 60;

/** The ring at the end of a rope. Pull it down, click it, or press Enter. */
export function PullHandle({ name, onPull, disabled, children, className = '', style, ...rest }: {
  name: string;
  onPull: () => void;
  disabled?: boolean;
  children: ReactNode;
  className?: string;
  style?: CSSProperties;
  'aria-label'?: string;
  'aria-describedby'?: string;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const s = useRef({ held: false, moved: false, start: 0, pull: 0, v: 0, raf: 0 }).current;

  const show = () => {
    const el = ref.current;
    if (!el) return;
    el.style.setProperty('--pull', `${s.pull.toFixed(1)}px`);
    el.dispatchEvent(new CustomEvent('loom-pull', { bubbles: true, detail: { name, px: s.pull } }));
  };
  const spring = () => {
    cancelAnimationFrame(s.raf);
    const tick = () => {
      if (s.held) return;
      s.v = (s.v - s.pull * 0.09) * 0.82;
      s.pull += s.v;
      const rest = Math.abs(s.pull) < 0.1 && Math.abs(s.v) < 0.1;
      if (rest) s.pull = s.v = 0;
      show();
      if (!rest) s.raf = requestAnimationFrame(tick);
    };
    tick();
  };
  useEffect(() => () => cancelAnimationFrame(s.raf), [s]);

  const release = (fire: boolean) => {
    if (!s.held) return;
    s.held = false;
    const far = s.pull > FAR;
    spring();
    if (fire && s.moved && far) onPull();
  };

  return (
    <button
      {...rest}
      ref={ref}
      type="button"
      data-stop={name}
      disabled={disabled}
      className={`handle ${className}`}
      style={style}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        s.held = true;
        s.moved = false;
        s.start = e.clientY;
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        if (!s.held) return;
        const d = e.clientY - s.start;
        if (Math.abs(d) > 4) s.moved = true;
        s.pull = d > 0 ? 170 * (1 - Math.exp(-d / 170)) : d * 0.15;
        show();
      }}
      onPointerUp={() => release(true)}
      onPointerCancel={() => release(false)}
      onClick={() => {
        if (s.moved) {
          s.moved = false;
          return;
        }
        s.v = 26;
        spring();
        onPull();
      }}
    >
      {children}
    </button>
  );
}
