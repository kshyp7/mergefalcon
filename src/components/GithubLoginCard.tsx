import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { CheckCircle2, Github, KeyRound, Loader2, LogOut, ShieldCheck, Trash2 } from 'lucide-react';
import { api } from '../lib/api.ts';
import { primaryButtonClass, secondaryButtonClass } from './Modal.tsx';

export interface GithubLoginStatus {
  state: 'signed_out' | 'waiting_for_login' | 'signed_in';
  username: string | null;
  error: string | null;
}

/** Settings > GitHub login: sign in once in the MergeFalcon GitHub window, sign out any time. */
export function GithubLoginCard() {
  const [status, setStatus] = useState<GithubLoginStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<number | null>(null);

  const load = useCallback(async () => {
    try {
      const s = await api<GithubLoginStatus>('/api/github-login');
      setStatus(s);
      return s;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not read the GitHub login status.');
      return null;
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // While the GitHub window is open, check every 1.5 s whether sign-in finished.
  useEffect(() => {
    if (status?.state !== 'waiting_for_login') return;
    timer.current = window.setInterval(() => void load(), 1500);
    return () => {
      if (timer.current) window.clearInterval(timer.current);
    };
  }, [status?.state, load]);

  const act = async (url: string) => {
    setBusy(true);
    setError(null);
    try {
      setStatus(await api<GithubLoginStatus>(url, { method: 'POST' }));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  };

  const signOut = () => {
    if (!window.confirm('Sign out of GitHub in MergeFalcon? The saved GitHub session is deleted. Merges stay disabled until you sign in again.')) return;
    void act('/api/github-logout');
  };

  const shownError = error ?? status?.error ?? null;

  return (
    <section aria-labelledby="github-login-title" className="max-w-3xl">
      <div>
        <div>
          <h2 id="github-login-title" className="text-[clamp(2rem,4.4vw,3.6rem)]">
            GitHub login
          </h2>
          <p className="mt-1 text-sm text-soft">
            MergeFalcon opens pull requests in its own GitHub browser window. Sign in there once and it remembers you; every Complete Git Merge needs this.
          </p>

          <div className="mt-5">
            {status === null ? (
              <p className="flex items-center gap-2 text-sm text-soft">
                <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> Checking…
              </p>
            ) : status.state === 'signed_in' ? (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border-2 border-ok bg-panel px-4 py-3">
                <p className="flex items-center gap-2 text-sm text-ok">
                  <CheckCircle2 className="w-4 h-4" aria-hidden="true" />
                  Signed in as <strong className="font-bold">{status.username}</strong>
                </p>
                <button type="button" onClick={signOut} disabled={busy} className={secondaryButtonClass}>
                  {busy ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : <LogOut className="w-4 h-4" aria-hidden="true" />}
                  Sign out
                </button>
              </div>
            ) : status.state === 'waiting_for_login' ? (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border-2 border-edge bg-raise px-4 py-3">
                <p className="flex items-center gap-2 text-sm">
                  <Loader2 className="w-4 h-4 animate-spin text-act" aria-hidden="true" />
                  A GitHub window is open. Sign in there (including 2FA); this updates by itself.
                </p>
                <button type="button" onClick={() => void act('/api/github-login/cancel')} disabled={busy} className={secondaryButtonClass}>
                  Cancel
                </button>
              </div>
            ) : (
              <button type="button" onClick={() => void act('/api/github-login')} disabled={busy} className={primaryButtonClass}>
                {busy ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : <Github className="w-4 h-4" aria-hidden="true" />}
                Sign in to GitHub
              </button>
            )}
          </div>

          {shownError && (
            <p role="alert" className="mt-3 text-sm text-bad">
              {shownError}
            </p>
          )}

          <p className="mt-5 flex items-start gap-1.5 text-xs text-soft">
            <ShieldCheck className="w-3.5 h-3.5 mt-px shrink-0" aria-hidden="true" />
            You type your password on github.com itself; MergeFalcon never sees it. The session is saved only on this machine (data/github-browser) and is deleted when you sign out.
          </p>

          <GithubTokenSection />
        </div>
      </div>
    </section>
  );
}

interface TokenStatus {
  saved: boolean;
  mask: string | null;
  username: string | null;
}

/** Alternative to the browser login: a fine-grained token limited to the project repositories. */
function GithubTokenSection() {
  const [status, setStatus] = useState<TokenStatus | null>(null);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<TokenStatus>('/api/github-token')
      .then(setStatus)
      .catch(() => setStatus({ saved: false, mask: null, username: null }));
  }, []);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      setStatus(await api<TokenStatus>('/api/github-token', { method: 'PUT', body: { token } }));
      setToken('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the token.');
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!window.confirm('Remove the saved GitHub token from MergeFalcon? Revoke it on GitHub too if you no longer need it.')) return;
    setBusy(true);
    setError(null);
    try {
      setStatus(await api<TokenStatus>('/api/github-token', { method: 'DELETE' }));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove the token.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-6 border-t border-line pt-5">
      <h3 className="flex items-center gap-2 text-xl">
        <KeyRound className="w-4 h-4 text-act" aria-hidden="true" /> Or use a GitHub token <span className="font-sans tracking-normal text-sm font-normal text-ok">(least privilege)</span>
      </h3>
      <p className="mt-1 text-xs text-soft">
        Create a <strong>fine-grained personal access token</strong> on GitHub (Settings → Developer settings) with access to only your project repositories and{' '}
        <strong>Pull requests: Read and write</strong> plus <strong>Contents: Read</strong>. When a token is saved, MergeFalcon uses it instead of the browser window. Pushing still
        uses your own git credentials.
      </p>
      {status?.saved ? (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-2xl border-2 border-ok bg-panel px-4 py-3">
          <p className="flex items-center gap-2 text-sm text-ok">
            <CheckCircle2 className="w-4 h-4" aria-hidden="true" />
            Token saved <span className="font-mono">{status.mask}</span>
            {status.username && (
              <>
                {' '}
                for <strong className="font-bold">{status.username}</strong>
              </>
            )}
          </p>
          <button type="button" onClick={() => void remove()} disabled={busy} className={secondaryButtonClass}>
            <Trash2 className="w-4 h-4" aria-hidden="true" /> Remove
          </button>
        </div>
      ) : (
        <form onSubmit={save} className="mt-3 flex flex-wrap items-end gap-2">
          <div className="flex-[1_1_14rem] min-w-0">
            <label htmlFor="github-token" className="sr-only">
              GitHub token
            </label>
            <input
              id="github-token"
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder="github_pat_…"
              className="field font-mono text-base"
            />
          </div>
          <button type="submit" disabled={busy || !token.trim()} className={primaryButtonClass}>
            {busy && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />} Check and save
          </button>
        </form>
      )}
      {error && (
        <p role="alert" className="mt-2 text-sm text-bad">
          {error}
        </p>
      )}
      <p className="mt-2 text-xs text-soft">Encrypted on this machine like your AI keys, and never shown again.</p>
    </div>
  );
}
