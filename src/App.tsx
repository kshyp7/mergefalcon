import { useCallback, useEffect, useState } from 'react';
import { Volume2, VolumeX } from 'lucide-react';
import { DashboardView } from './components/DashboardView.tsx';
import { ProjectDetailsView } from './components/ProjectDetailsView.tsx';
import { GithubLoginCard } from './components/GithubLoginCard.tsx';
import { Loom } from './components/Loom.tsx';
import { api } from './lib/api.ts';
import { threadColor } from './lib/loom.ts';
import { setSound, soundOn } from './lib/sound.ts';

/** Hash routes: #/ (dashboard), #/projects/<id>, #/settings. Refresh and back/forward work. */
type Route = { page: 'dashboard' } | { page: 'project'; id: string } | { page: 'settings' };

function parseHash(hash: string): Route {
  const parts = hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  if (parts[0] === 'settings') return { page: 'settings' };
  if (parts[0] === 'projects' && parts[1]) {
    try {
      return { page: 'project', id: decodeURIComponent(parts[1]) };
    } catch {
      return { page: 'dashboard' }; // a damaged link
    }
  }
  return { page: 'dashboard' };
}

function navigate(path: string) {
  window.location.hash = path;
}

interface ShellStatus {
  github: { connected: boolean; username: string | null; demo?: boolean };
}

/** GitHub status for the top bar; refreshed on every page change and every 20 s. */
function useShellStatus(routeKey: string): ShellStatus | null {
  const [status, setStatus] = useState<ShellStatus | null>(null);
  useEffect(() => {
    let cancelled = false;
    const load = () =>
      void api<ShellStatus['github']>('/api/github-status')
        .catch(() => ({ connected: false, username: null }))
        .then((github) => {
          if (!cancelled) setStatus({ github });
        });
    load();
    const timer = window.setInterval(load, 20_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [routeKey]);
  return status;
}

export default function App() {
  const [route, setRoute] = useState<Route>(() => parseHash(window.location.hash));
  const routeKey = route.page === 'project' ? `p:${route.id}` : route.page;
  const status = useShellStatus(routeKey);

  useEffect(() => {
    const onHash = () => {
      setRoute(parseHash(window.location.hash));
      window.scrollTo(0, 0);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const openProject = useCallback((id: string) => navigate(`/projects/${encodeURIComponent(id)}`), []);
  const goDashboard = useCallback(() => navigate('/'), []);

  return (
    <div className="min-h-screen">
      <TopBar route={route} status={status} />
      <main key={routeKey}>
        {route.page === 'dashboard' && <DashboardView onOpenProject={openProject} signedIn={status?.github.connected ?? null} />}
        {route.page === 'project' && <ProjectDetailsView projectId={route.id} onBack={goDashboard} />}
        {route.page === 'settings' && <SettingsPage status={status} />}
      </main>
    </div>
  );
}

function TopBar({ route, status }: { route: Route; status: ShellStatus | null }) {
  const [sound, setSoundState] = useState(soundOn);
  const pill = 'pointer-events-auto rounded-full bg-ground';
  const github = !status ? 'Checking…' : status.github.demo ? 'Demo mode' : !status.github.connected ? 'Not connected' : status.github.username ? `@${status.github.username}` : 'Connected';
  return (
    <header className="fixed z-30 top-3 sm:top-4 inset-x-[max(12px,calc(5vw-1rem))] flex items-center gap-1 sm:gap-2 pointer-events-none">
      <a href="#/" aria-label="MergeFalcon dashboard" className={`${pill} mr-auto px-4 py-2.5 font-display font-[850] text-[1.15rem] tracking-tight`}>
        MergeFalcon
      </a>
      <nav aria-label="Primary" className="contents">
        <a href="#/settings" className={`${pill} hidden md:flex items-center gap-5 px-4 py-2.5 text-sm`} aria-label={`Connections. GitHub: ${github}.`}>
          <Connection label="GitHub" text={github} ok={status ? status.github.connected && !status.github.demo : null} />
        </a>
        <button
          type="button"
          aria-pressed={sound}
          onClick={() => {
            setSound(!sound);
            setSoundState(!sound);
          }}
          className={`${pill} grid place-items-center w-11 h-11 hover:text-act transition-colors`}
          aria-label="Sound"
          title={sound ? 'Sound on' : 'Sound off'}
        >
          {sound ? <Volume2 className="w-5 h-5" aria-hidden="true" /> : <VolumeX className="w-5 h-5" aria-hidden="true" />}
        </button>
        <a href="#/settings" aria-current={route.page === 'settings' ? 'page' : undefined} className={`btn ${route.page === 'settings' ? '' : 'btn-quiet'} pointer-events-auto !min-h-[42px] !px-5 text-sm`}>
          Settings
        </a>
      </nav>
    </header>
  );
}

function Connection({ label, text, ok }: { label: string; text: string; ok: boolean | null }) {
  return (
    <span className="flex items-center gap-2 max-w-52">
      <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${ok ? 'bg-ok' : ok === null ? 'bg-edge' : 'border-2 border-act'}`} aria-hidden="true" />
      <span className="font-bold">{label}</span>
      <span className="truncate text-soft">{text}</span>
    </span>
  );
}

/** The GitHub connection as a rope: whole when signed in, frayed when not. */
function SettingsPage({ status }: { status: ShellStatus | null }) {
  const off = status?.github.connected === false;
  const strands = [0, 1, 2, 3].map((i) => ({ id: `github${i}`, group: 'github', color: threadColor(5 + i), ...(i === 0 ? { tag: 'GitHub' } : {}), ...(off ? { stop: 'github-off', frayed: true } : {}) }));
  return (
    <Loom threads={strands} tagY={100}>
      <div className="page-gutter pt-32 pb-24">
        <div className="gutter" aria-hidden="true">
          <div className="absolute inset-y-0 right-0 w-[34%]" data-rope="github" data-w="6" />
          <span className="absolute bottom-64" data-stop="github-off" />
        </div>
        <div className="min-w-0 space-y-20">
          <GithubLoginCard />
        </div>
      </div>
    </Loom>
  );
}
