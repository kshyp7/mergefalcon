import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, Copy, ExternalLink, Github, Loader2, LogOut, ShieldCheck } from 'lucide-react';
import { api } from '../lib/api.ts';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { primaryButtonClass, secondaryButtonClass } from './Modal.tsx';

export interface GithubLoginStatus {
  state: 'signed_out' | 'installing' | 'waiting_for_login' | 'signed_in';
  username: string | null;
  error: string | null;
  /** Whether the GitHub CLI is on this machine; signing in sets it up when it isn't. */
  installed: boolean;
  code: string | null;
  /** What the GitHub CLI printed, when no code was recognised in it. */
  instructions?: string | null;
  verifyUrl: string;
  /** Demo mode: nobody is signed in. */
  demo?: boolean;
}

const waitClass = 'rounded-2xl border-2 border-edge bg-raise px-5 py-4';

/** Settings > GitHub login: sign in once with the GitHub CLI, sign out any time. */
export function GithubLoginCard() {
  const [status, setStatus] = useState<GithubLoginStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setStatus(await api<GithubLoginStatus>('/api/github-login'));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not read the GitHub login status.');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const working = status?.state === 'installing' || status?.state === 'waiting_for_login';
  useEffect(() => {
    if (!working) return;
    const timer = window.setInterval(() => void load(), 1500);
    return () => window.clearInterval(timer);
  }, [working, load]);

  const act = async (url: string) => {
    setBusy(true);
    setCopied(false);
    setError(null);
    try {
      setStatus(await api<GithubLoginStatus>(url, { method: 'POST' }));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  };

  const [confirming, setConfirming] = useState(false);
  const signOut = () => setConfirming(true);

  const copy = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
    } catch {
      // clipboard blocked: the code is on screen
    }
  };

  const shownError = error ?? status?.error ?? null;
  const cancel = (
    <button type="button" onClick={() => void act('/api/github-login/cancel')} disabled={busy} className={secondaryButtonClass}>
      Cancel
    </button>
  );

  return (
    <section aria-labelledby="github-login-title" className="max-w-3xl">
      {confirming && (
        <ConfirmDialog
          title="Sign out of GitHub?"
          confirm="Sign out"
          onClose={() => setConfirming(false)}
          onConfirm={async () => {
            setConfirming(false);
            await act('/api/github-logout');
          }}
        >
          This signs out the GitHub CLI on this machine, so "gh" in your terminal is signed out too. Merges stay disabled until you sign in again.
        </ConfirmDialog>
      )}
      <h2 id="github-login-title" className="text-[clamp(2rem,4.4vw,3.6rem)]">
        GitHub login
      </h2>
      <p className="mt-1 text-sm text-soft">MergeFalcon uses the GitHub CLI to create and merge pull requests as you. Sign in once; everything else needs this.</p>

      <div className="mt-5" aria-live="polite">
        {status === null ? (
          <p className="flex items-center gap-2 text-sm text-soft">
            <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> Checking…
          </p>
        ) : status.demo ? (
          <div className={waitClass}>
            <p className="font-bold">This is the demo. You are not signed in to GitHub.</p>
            <p className="mt-1 text-sm">It uses made-up repositories and never contacts GitHub. To sign in, start the real app with <span className="font-mono">npm run dev</span> and open its Settings.</p>
          </div>
        ) : status.state === 'signed_in' ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border-2 border-ok bg-panel px-4 py-3">
            <p className="flex items-center gap-2 text-sm text-ok">
              <CheckCircle2 className="w-4 h-4" aria-hidden="true" />
              <span>
                Signed in{' '}
                {status.username && (
                  <>
                    as <strong className="font-bold">{status.username}</strong>
                  </>
                )}
              </span>
            </p>
            <button type="button" onClick={signOut} disabled={busy} className={secondaryButtonClass}>
              {busy ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : <LogOut className="w-4 h-4" aria-hidden="true" />}
              Sign out
            </button>
          </div>
        ) : status.state === 'installing' || !status.code && !status.instructions && status.state === 'waiting_for_login' ? (
          <div className={`${waitClass} flex flex-wrap items-center justify-between gap-3`}>
            <p className="flex items-center gap-2 text-sm">
              <Loader2 className="w-4 h-4 shrink-0 animate-spin text-act" aria-hidden="true" />
              {status.state === 'installing' ? 'Setting up the GitHub CLI. This happens once and can take a minute.' : 'Asking GitHub for a code…'}
            </p>
            {cancel}
          </div>
        ) : status.state === 'waiting_for_login' ? (
          <div className={waitClass}>
            <p className="text-sm">{status.code ? 'Enter this code on GitHub and approve the GitHub CLI:' : 'The GitHub CLI printed this. Copy the code from it, enter it on GitHub and approve:'}</p>
            {status.code ? (
              <p className="mt-2 font-mono text-[clamp(1.8rem,7vw,2.8rem)] font-bold tracking-wider select-all">{status.code}</p>
            ) : (
              <pre className="mt-3 whitespace-pre-wrap rounded-xl bg-ground px-4 py-3 font-mono text-sm [overflow-wrap:anywhere]">{status.instructions}</pre>
            )}
            <div className="mt-4 flex flex-wrap items-center gap-3">
              <a href={status.verifyUrl} target="_blank" rel="noreferrer" onClick={() => status.code && void copy(status.code)} className={primaryButtonClass}>
                <ExternalLink className="w-4 h-4" aria-hidden="true" /> {status.code ? 'Copy code and open GitHub' : 'Open GitHub'}
              </a>
              {status.code && (
                <button type="button" onClick={() => void copy(status.code!)} className={secondaryButtonClass}>
                  <Copy className="w-4 h-4" aria-hidden="true" /> {copied ? 'Copied' : 'Copy code'}
                </button>
              )}
              {cancel}
            </div>
            <p className="mt-4 flex items-center gap-2 text-sm text-soft">
              <Loader2 className="w-4 h-4 shrink-0 animate-spin text-act" aria-hidden="true" /> Waiting for GitHub. This updates by itself.
            </p>
          </div>
        ) : (
          <>
            <button type="button" onClick={() => void act('/api/github-login')} disabled={busy} className={primaryButtonClass}>
              {busy ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : <Github className="w-4 h-4" aria-hidden="true" />}
              Sign in to GitHub
            </button>
            {!status.installed && (
              <p className="mt-3 text-sm text-soft">The GitHub CLI is not on this machine yet. Signing in downloads the official one from GitHub into MergeFalcon's data folder.</p>
            )}
          </>
        )}
      </div>

      {shownError && (
        <p role="alert" className="mt-3 text-sm text-bad">
          {shownError}
        </p>
      )}

      <p className="mt-5 flex items-start gap-1.5 text-xs text-soft">
        <ShieldCheck className="w-3.5 h-3.5 mt-px shrink-0" aria-hidden="true" />
        You sign in on github.com itself. The GitHub CLI keeps the sign-in; MergeFalcon never sees your password or token.
      </p>
    </section>
  );
}
