import { useCallback, useEffect, useState } from 'react';
import { Volume2, VolumeX } from 'lucide-react';
import { DashboardView } from './components/DashboardView.tsx';
import { ProjectDetailsView } from './components/ProjectDetailsView.tsx';
import { SettingsView } from './components/SettingsView.tsx';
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
  ai: { configured: boolean; model: string | null };
  github: { connected: boolean; username: string | null; method: 'token' | 'browser' | null };
}

/** AI and GitHub status for the top bar; refreshed on every page change and every 20 s. */
function useShellStatus(routeKey: string): ShellStatus | null {
  const [status, setStatus] = useState<ShellStatus | null>(null);
  useEffect(() => {
    let cancelled = false;
    const load = () =>
      void Promise.all([
        api<{ aiConfigured: boolean; aiModel: string | null }>('/api/health').catch(() => ({ aiConfigured: false, aiModel: null })),
        api<ShellStatus['github']>('/api/github-status').catch(() => ({ connected: false, username: null, method: null })),
      ]).then(([h, g]) => {
        if (!cancelled) setStatus({ ai: { configured: h.aiConfigured, model: h.aiModel }, github: g });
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
        {route.page === 'dashboard' && <DashboardView onOpenProject={openProject} />}
        {route.page === 'project' && <ProjectDetailsView projectId={route.id} onBack={goDashboard} />}
        {route.page === 'settings' && <SettingsPage status={status} />}
      </main>
    </div>
  );
}

function TopBar({ route, status }: { route: Route; status: ShellStatus | null }) {
  const [sound, setSoundState] = useState(soundOn);
  const pill = 'pointer-events-auto rounded-full bg-ground';
  const github = !status ? 'Checking…' : !status.github.connected ? 'Not connected' : status.github.username ? `@${status.github.username}` : 'Connected';
  const ai = !status ? 'Checking…' : status.ai.configured ? (status.ai.model ?? 'Configured') : 'Not set up';
  return (
    <header className="fixed z-30 top-3 sm:top-4 inset-x-[max(12px,calc(5vw-1rem))] flex items-center gap-1 sm:gap-2 pointer-events-none">
      <a href="#/" aria-label="MergeFalcon dashboard" className={`${pill} mr-auto px-4 py-2.5 font-display font-[850] text-[1.15rem] tracking-tight`}>
        MergeFalcon
      </a>
      <nav aria-label="Primary" className="contents">
        <a href="#/settings" className={`${pill} hidden md:flex items-center gap-5 px-4 py-2.5 text-sm`} aria-label={`Connections. AI: ${ai}. GitHub: ${github}.`}>
          <Connection label="AI" text={ai} ok={status ? status.ai.configured : null} />
          <Connection label="GitHub" text={github} ok={status ? status.github.connected : null} />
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

/** Two connections, two ropes: each one is whole when it is set up and frayed when it isn't. */
function SettingsPage({ status }: { status: ShellStatus | null }) {
  const noop = useCallback(() => undefined, []);
  const strands = (group: string, first: number, ok: boolean | undefined, tag: string) =>
    [0, 1, 2, 3].map((i) => ({ id: `${group}${i}`, group, color: threadColor(first + i), ...(i === 0 ? { tag } : {}), ...(ok === false ? { stop: `${group}-off`, frayed: true } : {}) }));
  return (
    <Loom threads={[...strands('ai', 0, status?.ai.configured, 'AI'), ...strands('github', 5, status?.github.connected, 'GitHub')]} tagY={100}>
      <div className="page-gutter pt-32 pb-24">
        <div className="gutter" aria-hidden="true">
          <div className="absolute inset-y-0 left-0 w-[34%]" data-rope="ai" data-w="6" />
          <div className="absolute inset-y-0 right-0 w-[34%]" data-rope="github" data-w="6" />
          <span className="absolute top-72" data-stop="ai-off" />
          <span className="absolute bottom-64" data-stop="github-off" />
        </div>
        <div className="min-w-0 space-y-20">
          <SettingsView onActiveAiChange={noop} />
          <GithubLoginCard />
        </div>
      </div>
    </Loom>
  );
}
