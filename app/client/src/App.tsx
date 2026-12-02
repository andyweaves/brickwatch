import { createBrowserRouter, Navigate, NavLink, Outlet, RouterProvider } from 'react-router';
import { Activity, BellRing, MessageSquareText, Sparkles } from 'lucide-react';
import { ConfigProvider, useConfig, useApi, fmtDateTime, str } from './lib/brickwatch';
import { WhatsNewPage } from './pages/WhatsNewPage';
import { ActivityPage } from './pages/ActivityPage';
import { AskPage } from './pages/AskPage';
import { DigestsPage } from './pages/DigestsPage';

const NAV = [
  { to: '/', label: 'What’s new', icon: Sparkles, end: true },
  { to: '/activity', label: 'Previews & activity', icon: Activity },
  { to: '/ask', label: 'Ask Genie', icon: MessageSquareText },
  { to: '/digests', label: 'Digests', icon: BellRing },
];

/** Segmented, pill-shaped tab bar (navy when selected). */
function Nav() {
  return (
    <nav aria-label="Main" className="flex gap-0.5 overflow-x-auto rounded-full border border-border bg-background p-0.5">
      {NAV.map(({ to, label, icon: Icon, end }) => (
        <NavLink key={to} to={to} end={end}
          className={({ isActive }) => `flex items-center gap-1.5 whitespace-nowrap rounded-full px-3.5 py-1.5 text-[13px] font-medium transition-colors ${
            isActive ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'}`}>
          <Icon className="size-4" /> {label}
        </NavLink>
      ))}
    </nav>
  );
}

/** Freshness + failed sources, so stale or partial data is never silent. */
function Footer() {
  const { data } = useApi('/api/data/status');
  const failed = (data ?? []).filter((r) => r.status === 'FAILED');
  const latest = (data ?? []).reduce<string | null>((m, r) => (!m || String(r.run_at) > m ? String(r.run_at) : m), null);
  return (
    <footer className="border-t px-4 md:px-6 py-3 text-xs text-muted-foreground flex flex-wrap gap-x-4 gap-y-1">
      <span>Refreshed daily{latest ? ` · last run ${fmtDateTime(latest)}` : ''}</span>
      {failed.length > 0 && (
        <span className="text-destructive">Some sources didn’t update: {failed.map((f) => `${str(f.source)}${f.cloud ? ` (${str(f.cloud)})` : ''}`).join(', ')}</span>
      )}
      <span className="md:ml-auto">Stages and tags are AI-classified from public Databricks docs. Check the sources.</span>
    </footer>
  );
}

function Layout() {
  const { email } = useConfig();
  return (
    <div className="min-h-screen bg-background flex flex-col">
      <header className="sticky top-0 z-20 border-b bg-card/95 backdrop-blur px-4 md:px-6 py-2.5 flex flex-wrap items-center gap-x-5 gap-y-2">
        <div className="flex items-center gap-2">
          <span className="grid size-7 place-items-center rounded-lg bg-brand text-brand-foreground"><Sparkles className="size-4" /></span>
          <h1 className="text-[17px] font-semibold tracking-tight">Brickwatch <span className="font-medium text-muted-foreground">· Databricks feature tracker</span></h1>
        </div>
        <Nav />
        {email && <span className="ml-auto hidden text-xs text-muted-foreground md:block">{email}</span>}
      </header>
      <main className="flex-1 w-full px-4 py-6 md:px-6">
        <Outlet />
      </main>
      <Footer />
    </div>
  );
}

const router = createBrowserRouter([
  {
    element: <ConfigProvider><Layout /></ConfigProvider>,
    children: [
      { path: '/', element: <WhatsNewPage /> },
      { path: '/activity', element: <ActivityPage /> },
      { path: '/digests', element: <DigestsPage /> },
      { path: '/ask', element: <AskPage /> },
      { path: '*', element: <Navigate to="/" replace /> },
    ],
  },
]);

export default function App() {
  return <RouterProvider router={router} />;
}
