/**
 * Draws threads on a canvas behind (and partly in front of) ordinary HTML.
 *
 * The DOM steers the rope, in the host's own coordinates:
 *   data-rope="g"     a peg: the threads of group g run through this box (empty = every group)
 *     data-flat         side by side instead of twisted: "all" spreads all threads, "group" the group's
 *     data-w            thread thickness in px
 *   data-stop="name"  where a thread with stop: name ends
 *   data-ring="state" a ring around the rope at this element's height: ok | bad | busy | idle | off
 *   data-knot         the box where knotted threads tangle
 *   data-weave        a line of big type the threads weave through
 */
import { pluckSound } from './sound.ts';

export const COLORS = ['#FF6B4A', '#F7A8C4', '#8FD0FF', '#C9B6FF', '#F04E6E', '#7BE0B5', '#FF9440', '#5AA9E6', '#D4F06A', '#D65DB1', '#2EC4B6', '#FFE08A'];
export const TARGET_COLOR = '#FFF6E0';
export const threadColor = (i: number) => COLORS[i % COLORS.length];

export interface ThreadSpec {
  id: string;
  group: string;
  color: string;
  /** Paper tag near the top. */
  tag?: string;
  /** Name of the data-stop this thread has reached; without it the thread runs to the end. */
  stop?: string;
  frayed?: boolean;
  /** Runs through the knot box, tangled or already loose. */
  knot?: 'tight' | 'loose';
}

interface Thread {
  spec: ThreadSpec;
  order: number;
  alive: boolean;
  uAll: number;
  uGroup: number;
  disp: Float32Array;
  vel: Float32Array;
  cut: number;
  via: number;
  tight: number;
  fray: number;
  side: number;
}

interface Group {
  cx: Float32Array;
  /** Spread by position among the group's threads, and among all threads. */
  sp: Float32Array;
  spAll: Float32Array;
  tw: Float32Array;
  wt: Float32Array;
  end: number;
  members: number;
}

interface Run {
  p: number[];
  w: number;
  c: string;
  z: number;
  front: boolean;
}

const STEP = 10;
const MARGIN = 200;
const IDLE_MS = 7000;
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const smooth = (t: number) => {
  const c = clamp(t, 0, 1);
  return c * c * (3 - 2 * c);
};
const calm = matchMedia('(prefers-reduced-motion: reduce)');

export class LoomEngine {
  private threads: Thread[] = [];
  private groups = new Map<string, Group>();
  private stops = new Map<string, number>();
  private pulls = new Map<string, number>();
  private rings: { y: number; state: string; group: string }[] = [];
  private weave: { top: number; bottom: number }[] = [];
  private knot: { cx: number; y: number; w: number; h: number } | null = null;
  private w = 0;
  private h = 0;
  private dpr = 1;
  private nodes = 2;
  private tagY = 86;
  private colors = { ground: '', soft: '', act: '', ok: '', bad: '' };
  private raf = 0;
  private last = 0;
  private awakeUntil = 0;
  private sway = 0;
  private px: number | null = null;
  private pos = { x: 0, y: 0, z: 0, w: 0 };
  private observer: ResizeObserver;
  private back: CanvasRenderingContext2D;
  private front: CanvasRenderingContext2D;

  constructor(private host: HTMLElement, backCanvas: HTMLCanvasElement, frontCanvas: HTMLCanvasElement) {
    this.back = backCanvas.getContext('2d')!;
    this.front = frontCanvas.getContext('2d')!;
    this.observer = new ResizeObserver(() => this.measure());
    this.observer.observe(host);
    addEventListener('pointermove', this.onPointer, { passive: true });
    addEventListener('scroll', this.wake, { passive: true, capture: true });
    addEventListener('resize', this.measure);
    host.addEventListener('loom-pull', this.onPull);
    void document.fonts?.ready.then(this.measure);
  }

  destroy() {
    cancelAnimationFrame(this.raf);
    this.raf = -1;
    this.observer.disconnect();
    removeEventListener('pointermove', this.onPointer);
    removeEventListener('scroll', this.wake, { capture: true });
    removeEventListener('resize', this.measure);
    this.host.removeEventListener('loom-pull', this.onPull);
  }

  /** The threads that should exist now. New ones drop in, missing ones are pulled up. */
  set(specs: ThreadSpec[]) {
    const byId = new Map(this.threads.map((t) => [t.spec.id, t]));
    const seen = new Set(specs.map((s) => s.id));
    const size = new Map<string, number>();
    for (const s of specs) size.set(s.group, (size.get(s.group) ?? 0) + 1);
    const at = new Map<string, number>();
    let knots = 0;
    const next = specs.map((spec, order): Thread => {
      const k = at.get(spec.group) ?? 0;
      at.set(spec.group, k + 1);
      const uAll = (order + 0.5) / specs.length;
      const uGroup = (k + 0.5) / size.get(spec.group)!;
      const old = byId.get(spec.id);
      const t: Thread = old ?? {
        spec, order, alive: true, uAll, uGroup, disp: new Float32Array(this.nodes), vel: new Float32Array(this.nodes),
        cut: 0, via: 0, tight: 1, fray: 0, side: -1,
      };
      if (spec.knot) t.side = knots++ % 2 ? 1 : -1;
      t.spec = spec;
      t.order = order;
      t.alive = true;
      return t;
    });
    for (const t of this.threads) if (!seen.has(t.spec.id) && t.cut > 1) next.push(Object.assign(t, { alive: false }));
    this.threads = next;
    this.measure();
  }

  measure = () => {
    const { host } = this;
    const hr = host.getBoundingClientRect();
    if (!hr.width || !hr.height) return;
    this.w = hr.width;
    this.h = hr.height;
    this.dpr = Math.min(devicePixelRatio || 1, 2);
    const ch = Math.min(this.h, innerHeight + 2 * MARGIN);
    for (const c of [this.back.canvas, this.front.canvas]) {
      const w = Math.round(this.w * this.dpr);
      const h = Math.round(ch * this.dpr);
      if (c.width !== w || c.height !== h) {
        c.width = w;
        c.height = h;
        c.style.width = `${this.w}px`;
        c.style.height = `${ch}px`;
      }
    }
    const box = (el: Element) => {
      const r = el.getBoundingClientRect();
      return { x: r.left - hr.left, y: r.top - hr.top, w: r.width, h: r.height, cx: r.left - hr.left + r.width / 2 };
    };
    const all = (sel: string) => [...host.querySelectorAll<HTMLElement>(sel)].filter((el) => el.getClientRects().length > 0);

    this.nodes = Math.ceil(this.h / STEP) + 2;
    for (const t of this.threads) {
      if (t.disp.length !== this.nodes) {
        t.disp = new Float32Array(this.nodes);
        t.vel = new Float32Array(this.nodes);
      }
    }

    const pegs = all('[data-rope]').map((el) => ({ el, names: el.dataset.rope!.split(' ').filter(Boolean), ...box(el) }));
    const thin = this.w < 560 ? 0.75 : 1;
    this.groups.clear();
    for (const name of new Set(this.threads.map((t) => t.spec.group))) {
      const keys = pegs
        .filter((p) => p.names.length === 0 || p.names.includes(name))
        .flatMap((p) => {
          const everyone = p.el.dataset.flat === 'all';
          const k = { cx: p.cx, sp: everyone ? 0 : p.w, spAll: everyone ? p.w : 0, tw: p.el.dataset.flat ? 0 : 1, w: Number(p.el.dataset.w ?? 7) * thin };
          return [{ y: p.y, ...k }, { y: p.y + p.h, ...k }];
        })
        .sort((a, b) => a.y - b.y);
      if (keys.length === 0) continue;
      const n = this.nodes;
      const g: Group = {
        cx: new Float32Array(n), sp: new Float32Array(n), tw: new Float32Array(n), wt: new Float32Array(n), spAll: new Float32Array(n),
        end: keys[keys.length - 1].y, members: this.threads.filter((t) => t.alive && t.spec.group === name).length,
      };
      let k = 0;
      for (let j = 0; j < n; j++) {
        const y = j * STEP;
        while (k < keys.length - 2 && y > keys[k + 1].y) k++;
        const a = keys[k];
        const b = keys[k + 1];
        const t = smooth((y - a.y) / Math.max(1, b.y - a.y));
        g.cx[j] = lerp(a.cx, b.cx, t);
        g.sp[j] = lerp(a.sp, b.sp, t);
        g.tw[j] = lerp(a.tw, b.tw, t);
        g.wt[j] = lerp(a.w, b.w, t);
        g.spAll[j] = lerp(a.spAll, b.spAll, t);
      }
      this.groups.set(name, g);
    }

    this.stops = new Map(all('[data-stop]').map((el) => [el.dataset.stop!, box(el).y + 6 - (this.pulls.get(el.dataset.stop!) ?? 0)]));
    const firstGroup = this.threads[0]?.spec.group ?? '';
    this.rings = all('[data-ring]').map((el) => {
      const b = box(el);
      return { y: b.y + b.h / 2, state: el.dataset.ring!, group: el.dataset.ringOf ?? firstGroup };
    });
    this.weave = all('[data-weave]').map((el) => {
      const b = box(el);
      return { top: b.y - 6, bottom: b.y + b.h + 6 };
    });
    const knot = all('[data-knot]')[0];
    this.knot = knot ? box(knot) : null;
    this.tagY = Number(host.dataset.tagY ?? 86);
    const css = getComputedStyle(host);
    for (const k of Object.keys(this.colors) as (keyof typeof this.colors)[]) this.colors[k] = css.getPropertyValue(`--color-${k}`).trim();
    this.wake();
  };

  wake = () => {
    this.awakeUntil = performance.now() + IDLE_MS;
    if (!this.raf) {
      this.last = performance.now();
      this.raf = requestAnimationFrame(this.frame);
    }
  };

  private onPull = (e: Event) => {
    const { name, px } = (e as CustomEvent<{ name: string; px: number }>).detail;
    this.pulls.set(name, px);
    this.wake();
  };

  private onPointer = (e: PointerEvent) => {
    if (calm.matches || !this.host.contains(e.target as Node)) {
      this.px = null;
      return;
    }
    const r = this.host.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    this.wake();
    if (this.px !== null && Math.abs(x - this.px) > 0.5) {
      const now = performance.now();
      for (const t of this.threads) {
        if (y > t.cut || !this.at(t, y, now)) continue;
        if ((this.px - this.pos.x) * (x - this.pos.x) < 0) this.pluck(t, y, clamp((x - this.px) * 1.1, -46, 46));
      }
    }
    this.px = x;
  };

  private pluck(t: Thread, y: number, amount: number) {
    const c = Math.round(y / STEP);
    for (let k = -9; k <= 9; k++) if (t.vel[c + k] !== undefined) t.vel[c + k] = clamp(t.vel[c + k] + amount * Math.exp(-(k * k) / 14), -70, 70);
    pluckSound(t.order, Math.abs(amount));
  }

  /** Where a thread is at height y; writes to pos. False when its group has no pegs. */
  private at(t: Thread, y: number, time: number): boolean {
    const g = this.groups.get(t.spec.group);
    if (!g) return false;
    const f = clamp(y / STEP, 0, this.nodes - 1.001);
    const j = f | 0;
    const q = f - j;
    const val = (a: Float32Array) => lerp(a[j], a[j + 1], q);
    const c = val(g.cx);
    const sp = val(g.sp);
    const m = val(g.tw);
    // Few threads make a thinner rope of thicker yarn.
    const w = val(g.wt) * lerp(1, clamp(11 / Math.max(1, g.members), 1, 1.75), m);
    const d = val(t.disp);
    let x = c + (t.uGroup - 0.5) * sp + (t.uAll - 0.5) * val(g.spAll);
    let z = t.order * 0.001;
    if (m > 0.001) {
      const r = ropeRadius(g, sp);
      const a = t.uGroup * Math.PI * 2 + y * 0.017;
      x = lerp(x, c + Math.sin(a) * r, m);
      z += Math.cos(a) * m;
    }
    if (m < 1) x += Math.sin(time * 0.0009 + t.order * 1.7 + y * 0.0035) * 5 * (1 - m) * this.sway;
    if (t.fray > 0.01) {
      const e = 1 - (t.cut - y) / 90;
      if (e > 0) x += (t.uGroup - 0.5 + (g.members < 2 ? 0.12 : 0)) * Math.min(130, 40 + sp * 2) * e * e * t.fray * (1 - m * 0.2);
    }
    let yy = y;
    let ww = w;
    if (t.via > 0.01 && this.knot) {
      const k = this.knot;
      const R = Math.min(70, k.h * 0.4);
      if (y > k.y - R && y < k.y + k.h + R) {
        const e = smooth((y - k.y + R) / R) * smooth((k.y + k.h + R - y) / R) * smooth(t.via);
        const p = clamp((y - k.y) / k.h, 0, 1);
        const th = p * Math.PI * 2;
        const win = Math.sin(Math.PI * p) ** 1.6 * t.tight;
        const A = k.w * 0.4;
        const loop = t.side > 0 ? Math.sin(th * 2.5 + 0.6) * 0.8 + Math.sin(th * 4) * 0.3 : Math.cos(th * 3) * 0.75 - Math.sin(th * 1.5) * 0.4;
        x = lerp(x, k.cx + t.side * 12 + win * A * loop, e);
        yy += win * e * (t.side > 0 ? Math.sin(th * 3.5) : Math.cos(th * 3 + 1)) * k.h * 0.19;
        ww = lerp(w, val(g.wt) * 1.35, e);
        if (e > 0.5) z = 3 + t.side * Math.sin(th * 7 + 1) * win;
      }
    }
    this.pos.x = x + d;
    this.pos.y = yy;
    this.pos.z = z;
    this.pos.w = ww;
    return true;
  }

  private frame = (now: number) => {
    const dt = clamp((now - this.last) / 16.7, 0.3, 2.2);
    this.last = now;
    const moving = this.step(dt, now);
    this.draw(now);
    this.raf = this.raf === -1 ? -1 : moving || now < this.awakeUntil ? requestAnimationFrame(this.frame) : 0;
  };

  private step(dt: number, now: number): boolean {
    const still = calm.matches;
    const [top, bottom] = this.window();
    const a = Math.max(1, Math.floor(top / STEP));
    const b = Math.min(this.nodes - 2, Math.ceil(bottom / STEP));
    const swayGoal = still || now > this.awakeUntil - 1500 ? 0 : 1;
    this.sway += (swayGoal - this.sway) * 0.03 * dt;
    let moving = this.sway > 0.01 && !still;
    const ease = (from: number, to: number, k: number) => (still ? to : from + (to - from) * Math.min(1, k * dt));
    const live = this.threads.filter((t) => t.alive).length;
    const perGroup = new Map<string, number>();
    for (const t of this.threads) {
      const g = this.groups.get(t.spec.group);
      if (t.alive) {
        const k = perGroup.get(t.spec.group) ?? 0;
        perGroup.set(t.spec.group, k + 1);
        t.uAll = ease(t.uAll, (t.order + 0.5) / live, 0.1);
        t.uGroup = ease(t.uGroup, (k + 0.5) / Math.max(1, g?.members ?? 1), 0.1);
      }
      const stop = t.spec.stop ? this.stops.get(t.spec.stop) : undefined;
      const goal = !t.alive ? 0 : stop !== undefined ? stop + (this.pulls.get(t.spec.stop!) ?? 0) : (g?.end ?? 0);
      const gap = goal - t.cut;
      // Follow a hand exactly; travel longer distances at a pace the eye can follow.
      t.cut = still || (this.pulls.get(t.spec.stop ?? '') && Math.abs(gap) < 60) ? goal : t.cut + clamp(gap * 0.09, -70, 70) * dt;
      t.via = ease(t.via, t.alive && t.spec.knot ? 1 : 0, 0.07);
      if (t.via < 0.02) t.tight = 1;
      else if (t.spec.knot) t.tight = ease(t.tight, t.spec.knot === 'tight' ? 1 : 0, 0.055);
      t.fray = ease(t.fray, t.spec.frayed ? 1 : 0, 0.12);
      if (Math.abs(gap) > 1 || Math.abs(t.via - (t.spec.knot ? 1 : 0)) > 0.02) moving = true;
      if (still) continue;
      let energy = 0;
      for (let s = 0; s < 3; s++) {
        for (let j = a; j <= b; j++) t.vel[j] = (t.vel[j] + (t.disp[j - 1] + t.disp[j + 1] - 2 * t.disp[j]) * 0.32 - t.disp[j] * 0.006) * 0.988;
        for (let j = a; j <= b; j++) {
          t.disp[j] += t.vel[j];
          energy = Math.max(energy, Math.abs(t.vel[j]));
        }
      }
      if (energy > 0.05) moving = true;
    }
    this.threads = this.threads.filter((t) => t.alive || t.cut > 1);
    return moving;
  }

  private window(): [number, number] {
    const top = this.host.getBoundingClientRect().top;
    const ch = Math.min(this.h, innerHeight + 2 * MARGIN);
    const from = clamp(-top - MARGIN, 0, Math.max(0, this.h - ch));
    return [from, from + ch];
  }

  private draw(time: number) {
    const [top, bottom] = this.window();
    const { back: B, front: F, colors } = this;
    for (const ctx of [B, F]) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, -top * this.dpr);
      ctx.canvas.style.transform = `translate3d(0,${top}px,0)`;
    }

    // The way ahead, for ropes that have not got there yet.
    for (const [name, g] of this.groups) {
      const reach = Math.max(0, ...this.threads.filter((t) => t.spec.group === name).map((t) => t.cut));
      if (reach > g.end - 24) continue;
      B.beginPath();
      B.setLineDash([2, 13]);
      B.lineCap = 'round';
      B.lineWidth = 4;
      B.strokeStyle = colors.soft;
      let on = false;
      for (let y = Math.max(top, reach + 26); y < Math.min(bottom, g.end); y += STEP) {
        const j = Math.min(this.nodes - 1, (y / STEP) | 0);
        if (on) B.lineTo(g.cx[j], y);
        else B.moveTo(g.cx[j], y);
        on = true;
      }
      B.stroke();
      B.setLineDash([]);
    }

    const shapes: { z: number; draw: () => void }[] = [];
    const from = Math.max(0, Math.floor(top / STEP) * STEP);
    const k = this.knot;
    for (const t of this.threads) {
      const end = Math.min(bottom, t.cut);
      if (end <= from) continue;
      let cur: Run | null = null;
      let layer = NaN;
      for (let y = from; ; ) {
        const yy = Math.min(y, end);
        if (!this.at(t, yy, time)) break;
        const row = this.weave.findIndex((l) => yy > l.top && yy < l.bottom);
        const front = row >= 0 && (t.order * 2 + row + (t.order >> 1)) % (this.w < 560 ? 5 : 3) === 0;
        const key = (front ? 100 : 0) + Math.round(this.pos.z * 5);
        if (key !== layer) {
          cur?.p.push(this.pos.x, this.pos.y);
          const lead: number[] = cur ? cur.p.slice(-4, -2) : [];
          const run: Run = { p: lead, w: this.pos.w, c: t.spec.color, z: this.pos.z, front };
          cur = run;
          layer = key;
          shapes.push({ z: run.z, draw: () => drawRun(run.front ? F : B, run) });
        }
        cur!.p.push(this.pos.x, this.pos.y);
        if (yy === end) break;
        y += t.via > 0.02 && k && y > k.y - 20 && y < k.y + k.h + 20 ? 3 : STEP;
      }
    }

    for (const r of this.rings) {
      const g = this.groups.get(r.group);
      if (!g || r.y < top - 40 || r.y > bottom + 40) continue;
      const j = clamp(Math.round(r.y / STEP), 0, this.nodes - 1);
      const x = g.cx[j];
      const radius = Math.max(16, ropeRadius(g, g.sp[j]) + 15);
      const c = r.state === 'ok' ? colors.ok : r.state === 'bad' ? colors.bad : r.state === 'busy' ? colors.act : colors.soft;
      const quiet = r.state === 'idle' || r.state === 'off';
      const squeeze = r.state === 'bad' ? 0.72 : r.state === 'busy' && !calm.matches ? 1 + Math.sin(time * 0.006) * 0.06 : 1;
      for (const near of [false, true]) {
        shapes.push({
          z: near ? 9 : -9,
          draw: () => {
            B.beginPath();
            B.ellipse(x, r.y, radius * squeeze, Math.max(6, radius * 0.32), 0, near ? 0 : Math.PI, near ? Math.PI : Math.PI * 2);
            B.lineWidth = quiet ? 3 : Math.min(8, radius * 0.24);
            B.lineCap = 'butt';
            B.setLineDash(r.state === 'off' ? [3, 5] : []);
            B.strokeStyle = c;
            B.stroke();
            B.setLineDash([]);
          },
        });
      }
    }
    shapes.sort((a, b) => a.z - b.z);
    for (const s of shapes) s.draw();
    if (top < this.tagY + 100) this.drawTags(time);
  }

  private drawTags(time: number) {
    const B = this.back;
    const small = this.w < 560;
    const h = small ? 19 : 23;
    B.font = `600 ${small ? 10.5 : 13}px "JetBrains Mono Variable", monospace`;
    B.textAlign = 'center';
    B.textBaseline = 'middle';
    const tagged = this.threads.filter((t) => t.spec.tag);
    const rows = Math.min(3, tagged.length);
    for (const [i, t] of tagged.entries()) {
      const y = this.tagY + (i % rows) * (h + 4);
      if (t.cut < y + h || !this.at(t, y, time)) continue;
      const w = B.measureText(t.spec.tag!).width + (small ? 10 : 16);
      const x = clamp(this.pos.x, w / 2 + 4, this.w - w / 2 - 4);
      B.fillStyle = t.spec.color;
      B.beginPath();
      B.roundRect(x - w / 2, y - h / 2, w, h, 5);
      B.fill();
      B.fillStyle = '#0B2E2C';
      B.fillText(t.spec.tag!, x, y + 1);
    }
  }
}

const ropeRadius = (g: Group, spread: number) => (g.members < 2 ? 0 : spread * 0.5 * Math.min(1, 0.24 + g.members * 0.05));

function drawRun(ctx: CanvasRenderingContext2D, r: Run) {
  const { p } = r;
  if (p.length < 4) return;
  ctx.beginPath();
  ctx.moveTo(p[0], p[1]);
  for (let k = 2; k < p.length - 2; k += 2) ctx.quadraticCurveTo(p[k], p[k + 1], (p[k] + p[k + 2]) / 2, (p[k + 1] + p[k + 3]) / 2);
  ctx.lineTo(p[p.length - 2], p[p.length - 1]);
  ctx.lineCap = 'butt';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = 'rgba(3,26,25,.55)';
  ctx.lineWidth = r.w + 2.5;
  ctx.stroke();
  ctx.lineCap = 'round';
  ctx.strokeStyle = r.c;
  ctx.lineWidth = r.w;
  ctx.stroke();
  // the ply of the yarn
  ctx.lineCap = 'butt';
  ctx.setLineDash([r.w * 0.28, r.w * 0.5]);
  ctx.strokeStyle = 'rgba(3,26,25,.2)';
  ctx.lineWidth = r.w * 0.92;
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.strokeStyle = 'rgba(255,255,255,.3)';
  ctx.lineWidth = r.w * 0.18;
  ctx.stroke();
}
