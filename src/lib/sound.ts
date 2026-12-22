/** Plucked-string sounds. Off until the user turns them on. */
const KEY = 'mergefalcon-sound';
const SCALE = [0, 2, 4, 7, 9];

let on = false;
try {
  on = localStorage.getItem(KEY) === 'on';
} catch {
  // storage blocked: sound stays off
}
let ctx: AudioContext | null = null;
let last = 0;

export const soundOn = () => on;

export function setSound(next: boolean) {
  on = next;
  try {
    localStorage.setItem(KEY, next ? 'on' : 'off');
  } catch {
    // not remembered
  }
  if (next) chord();
}

function audio(): AudioContext | null {
  if (!on) return null;
  // Browsers only allow sound after a click or key press.
  if (!ctx) {
    if (navigator.userActivation && !navigator.userActivation.hasBeenActive) return null;
    ctx = new AudioContext();
  }
  if (ctx.state === 'suspended') void ctx.resume();
  return ctx;
}

function tone(freq: number, gain: number, delay = 0) {
  const a = audio();
  if (!a) return;
  const t = a.currentTime + delay;
  const osc = a.createOscillator();
  const g = a.createGain();
  const lp = a.createBiquadFilter();
  osc.type = 'triangle';
  osc.frequency.value = Math.min(freq, 2200);
  lp.type = 'lowpass';
  lp.frequency.setValueAtTime(freq * 6, t);
  lp.frequency.exponentialRampToValueAtTime(freq * 1.2, t + 0.5);
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(gain, t + 0.006);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 1.3);
  osc.connect(lp).connect(g).connect(a.destination);
  osc.start(t);
  osc.stop(t + 1.4);
}

const pitch = (k: number) => 130.8 * 2 ** ((SCALE[k % 5] + 12 * Math.floor(k / 5)) / 12);

/** One thread, plucked. */
export function pluckSound(thread: number, force: number) {
  const now = performance.now();
  if (now - last < 28) return;
  last = now;
  tone(pitch(thread), Math.min(0.16, Math.max(0.03, force / 160)));
}

/** A run went well. */
export function chord() {
  [2, 4, 6, 9].forEach((k, i) => tone(pitch(k), 0.1, i * 0.07));
}

/** A rope snapped. */
export function snapSound() {
  tone(82, 0.16);
  tone(87, 0.12, 0.05);
}
