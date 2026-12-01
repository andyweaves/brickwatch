// Shared client helpers: app config/identity context, value normalisers, and semantic badges.
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Alert, AlertDescription, AlertTitle, Badge, Skeleton } from '@databricks/appkit-ui/react';

export interface BrickwatchConfig {
  ns: string; // catalog.schema of the Brickwatch views
  executesAs: 'service_principal' | 'user';
  email: string | null;
}

const ConfigContext = createContext<BrickwatchConfig | null>(null);

type Row = Record<string, unknown>;

/** GET a JSON endpoint (re-fetched when the URL changes). Page data comes from Lakebase via /api/data/*. */
export function useApi<T = Row[]>(url: string | null): { data: T | null; loading: boolean; error: string | null } {
  const [state, setState] = useState<{ url: string | null; data: T | null; error: string | null }>({ url: null, data: null, error: null });
  useEffect(() => {
    if (!url) return;
    let live = true;
    fetch(url)
      .then(async (r) => {
        const body = (await r.json().catch(() => ({}))) as T & { error?: string };
        if (!r.ok) throw new Error(body.error ?? `Request failed (${r.status})`);
        return body;
      })
      .then((data) => live && setState({ url, data, error: null }), (e: Error) => live && setState({ url, data: null, error: e.message }));
    return () => { live = false; };
  }, [url]);
  const current = state.url === url;
  return { data: current ? state.data : null, loading: !!url && !current, error: current ? state.error : null };
}

/** Loads /api/config + /api/whoami once; children render only when the namespace is known. */
export function ConfigProvider({ children }: { children: ReactNode }) {
  const [config, setConfig] = useState<BrickwatchConfig | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const getJson = async <T,>(url: string): Promise<T> => {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`${url} returned ${r.status}`);
      return (await r.json()) as T;
    };
    Promise.all([
      getJson<{ ns: string; executesAs: BrickwatchConfig['executesAs'] }>('/api/config'),
      getJson<{ email: string | null }>('/api/whoami'),
    ])
      .then(([cfg, me]) => setConfig({ ns: cfg.ns, executesAs: cfg.executesAs, email: me.email ?? null }))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, []);

  if (error)
    return (
      <Alert variant="destructive" className="m-6">
        <AlertTitle>Brickwatch couldn’t start</AlertTitle>
        <AlertDescription>{error}</AlertDescription>
      </Alert>
    );
  if (!config) return <Skeleton className="m-6 h-24" />;
  return (
    <ConfigContext.Provider value={config}>
      <TagsProvider><ProfileProvider>{children}</ProfileProvider></TagsProvider>
    </ConfigContext.Provider>
  );
}

export function useConfig(): BrickwatchConfig {
  const c = useContext(ConfigContext);
  if (!c) throw new Error('useConfig outside ConfigProvider');
  return c;
}

/** ARRAY<STRING> columns may arrive as arrays or JSON strings depending on format. */
export function asArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === 'string' && v.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(v);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
}

/** String form of a query value (primitives as-is, anything else as JSON). */
export function str(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  return JSON.stringify(v);
}

export function fmtDate(v: unknown): string {
  if (!v) return '—';
  const d = new Date(str(v));
  return Number.isNaN(d.getTime()) ? str(v) : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

export function fmtDateTime(v: unknown): string {
  if (!v) return '—';
  const d = new Date(str(v));
  return Number.isNaN(d.getTime()) ? str(v) : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export const STAGE_OPTIONS = [
  { value: 'all', label: 'All stages' },
  { value: 'private_preview', label: 'Private Preview' },
  { value: 'beta', label: 'Beta' },
  { value: 'public_preview', label: 'Public Preview' },
  { value: 'ga', label: 'GA' },
  { value: 'deprecation', label: 'Deprecated' },
  { value: 'unstated', label: 'Unstated' },
];

const STAGE_STYLE: Record<string, string> = {
  GA: 'bg-stage-ga/12 text-stage-ga border-stage-ga/30',
  'Public Preview': 'bg-stage-preview/12 text-stage-preview border-stage-preview/30',
  Beta: 'bg-stage-beta/12 text-stage-beta border-stage-beta/30',
  'Private Preview': 'bg-stage-private/10 text-stage-private border-stage-private/30',
  Deprecated: 'bg-stage-deprecated/12 text-stage-deprecated border-stage-deprecated/30',
};

/** Stage pill, one colour per stage (GA green, Public Preview blue, Beta violet, Deprecated red). */
export function StageBadge({ label }: { label: unknown }) {
  const l = str(label) || 'Unstated';
  if (l === 'Unstated') return <Badge variant="outline" className="text-muted-foreground font-normal">Stage not stated</Badge>;
  return <Badge variant="outline" className={`font-medium ${STAGE_STYLE[l] ?? ''}`}>{l}</Badge>;
}

export interface TagInfo {
  tag: string;
  label: string;
  kind: 'product' | 'topic' | 'review';
  description: string;
  n: number; // features carrying the tag
  usageShare: number | null; // share of this workspace's DBUs in the tag's product area (product tags only)
  isInterest: boolean; // usage share at or above the interest threshold
  accountUsageShare: number | null; // same, across every workspace in the account
  accountIsInterest: boolean;
}

const TagsContext = createContext<TagInfo[]>([]);

/** Tags and their labels from config/taxonomy.yml (published as `app_tags`). Until loaded, raw keys are shown. */
function TagsProvider({ children }: { children: ReactNode }) {
  const { data } = useApi<Record<string, unknown>[]>('/api/data/tags');
  const tags = useMemo<TagInfo[]>(
    () => (data ?? []).map((r) => ({
      tag: str(r.tag), label: str(r.label) || str(r.tag), kind: str(r.kind) as TagInfo['kind'], description: str(r.description), n: Number(r.n ?? 0),
      usageShare: r.usage_share === null || r.usage_share === undefined ? null : Number(r.usage_share),
      isInterest: r.is_interest === true || r.is_interest === 'true',
      accountUsageShare: r.account_usage_share === null || r.account_usage_share === undefined ? null : Number(r.account_usage_share),
      accountIsInterest: r.account_is_interest === true || r.account_is_interest === 'true',
    })),
    [data],
  );
  return <TagsContext.Provider value={tags}>{children}</TagsContext.Provider>;
}

export function useTags(): TagInfo[] {
  return useContext(TagsContext);
}

/** Returns a function mapping a tag key to its display label. */
export function useTagLabel(): (tag: string) => string {
  const tags = useTags();
  const labels = useMemo(() => new Map(tags.map((t) => [t.tag, t.label])), [tags]);
  return useCallback((tag: string) => labels.get(tag) ?? tag, [labels]);
}

/**
 * Tag pills for an item: tags the user follows first (navy outline), then review tags (amber), then product tags
 * (neutral). Topic tags are only shown when followed. `concern` is accepted for rows that only carry review tags.
 */
export function TagBadges({ tags, concern, max = 4 }: { tags?: unknown; concern?: unknown; max?: number }) {
  const all = useTags();
  const { profile } = useOptionalProfile();
  const info = useMemo(() => new Map(all.map((t) => [t.tag, t])), [all]);
  const followed = new Set(profile?.tags ?? []);
  const keys = [...new Set([...asArray(concern), ...asArray(tags)])];
  const kind = (t: string) => info.get(t)?.kind ?? (asArray(concern).includes(t) ? 'review' : 'topic');
  const rank = (t: string) => (followed.has(t) ? 0 : kind(t) === 'review' ? 1 : kind(t) === 'product' ? 2 : 9);
  const visible = keys.filter((t) => rank(t) < 9).sort((x, y) => rank(x) - rank(y));
  const shown = visible.slice(0, max);
  const hidden = visible.length - shown.length;
  const label = (t: string) => info.get(t)?.label ?? t;
  return (
    <span className="inline-flex flex-wrap gap-1">
      {shown.map((t) => {
        const cls = kind(t) === 'review'
          ? 'border-warning/50 bg-warning/15 text-foreground'
          : followed.has(t) ? 'border-primary/60 text-foreground' : 'text-muted-foreground';
        return <Badge key={t} variant="outline" className={`font-normal ${cls}`} title={followed.has(t) ? 'You follow this tag' : undefined}>{label(t)}</Badge>;
      })}
      {hidden > 0 && <Badge variant="outline" className="font-normal text-muted-foreground" title={visible.slice(max).map(label).join(', ')}>+{hidden}</Badge>}
    </span>
  );
}

export function QueryError({ error }: { error: unknown }) {
  return (
    <Alert variant="destructive">
      <AlertTitle>Couldn’t load this data</AlertTitle>
      <AlertDescription>{String(error)}</AlertDescription>
    </Alert>
  );
}

export function SourceLink({ url, children }: { url: unknown; children: ReactNode }) {
  if (!url) return <>{children}</>;
  return (
    <a href={str(url)} target="_blank" rel="noreferrer" className="underline-offset-2 hover:underline">
      {children}
    </a>
  );
}

// ------------------------------------------------------------------------------------------------
// The signed-in user's profile: followed tags and the optional weekly digest channel (/api/me).
// ------------------------------------------------------------------------------------------------
export interface Profile {
  tags: string[];
  include_usage: boolean;
  clouds: string[]; // empty = all clouds
  digest_frequency: 'off' | 'hourly' | 'daily' | 'weekly';
  digest_hour: number; // 0-23, in digest_tz
  digest_weekday: number; // ISO: 1 = Monday
  digest_tz: string;
  digest_lookback: 'since_last' | '7' | '30' | '90';
  last_digest_at: string | null;
  last_delivery: { sent_at: string; trigger: string; status: string; recent_count: number; upcoming_count: number; detail: string | null } | null;
  channel_type: 'slack' | 'webhook' | null;
  channel_url_masked: string | null;
}

interface ProfileState {
  profile: Profile | null;
  error: string | null;
  reload: () => void;
  saveTags: (tags: string[], includeUsage?: boolean, clouds?: string[]) => Promise<void>;
  saveDigest: (channelType: 'slack' | 'webhook', url: string) => Promise<void>;
  removeDigest: () => Promise<void>;
  testDigest: () => Promise<void>;
  sendDigestNow: () => Promise<{ recent: number; upcoming: number }>;
  saveSchedule: (s: Pick<Profile, 'digest_frequency' | 'digest_hour' | 'digest_weekday' | 'digest_tz' | 'digest_lookback'>) => Promise<void>;
}

const ProfileContext = createContext<ProfileState | null>(null);

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, { ...init, headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) } });
  const body = (await r.json().catch(() => ({}))) as T & { error?: string };
  if (!r.ok) throw new Error(body.error ?? `${url} returned ${r.status}`);
  return body;
}

function ProfileProvider({ children }: { children: ReactNode }) {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    api<Profile>('/api/me').then((p) => { setProfile({ ...p, tags: asArray(p.tags), clouds: asArray(p.clouds) }); setError(null); }, (e: Error) => setError(e.message));
  }, []);
  useEffect(load, [load]);
  const reload = load;

  const state = useMemo<ProfileState>(() => {
    const apply = (p: Profile) => setProfile({ ...p, tags: asArray(p.tags), clouds: asArray(p.clouds) });
    return {
      profile,
      error,
      reload,
      saveTags: async (tags, includeUsage, clouds) => {
        const prev = profile;
        const body = { tags, include_usage: includeUsage ?? profile?.include_usage ?? false, clouds: clouds ?? profile?.clouds ?? [] };
        setProfile((p) => (p ? { ...p, ...body } : p)); // optimistic
        try {
          apply(await api<Profile>('/api/me/tags', { method: 'PUT', body: JSON.stringify(body) }));
        } catch (e) {
          setProfile(prev);
          throw e;
        }
      },
      saveDigest: async (channel_type, channel_url) => apply(await api<Profile>('/api/me/digest', { method: 'PUT', body: JSON.stringify({ channel_type, channel_url }) })),
      removeDigest: async () => apply(await api<Profile>('/api/me/digest', { method: 'DELETE' })),
      testDigest: async () => { await api('/api/me/digest/test', { method: 'POST' }); },
      sendDigestNow: async () => {
        const r = await api<{ recent: number; upcoming: number }>('/api/me/digest/send-now', { method: 'POST' });
        load();
        return r;
      },
      saveSchedule: async (sched) => {
        setProfile((p) => (p ? { ...p, ...sched } : p)); // optimistic
        await api('/api/me/digest/schedule', { method: 'PUT', body: JSON.stringify(sched) });
        load();
      },
    };
  }, [profile, error, reload, load]);

  return <ProfileContext.Provider value={state}>{children}</ProfileContext.Provider>;
}

export function useProfile(): ProfileState {
  const p = useContext(ProfileContext);
  if (!p) throw new Error('useProfile outside ConfigProvider');
  return p;
}

/** Like useProfile, but returns an empty state outside the provider (for shared components). */
function useOptionalProfile(): { profile: Profile | null } {
  return useContext(ProfileContext) ?? { profile: null };
}

/** "This week", "Last week", or "Week of 3 Nov" for a date. */
export function weekLabel(v: unknown): string {
  const d = new Date(str(v));
  if (Number.isNaN(d.getTime())) return 'Undated';
  const monday = (x: Date) => { const m = new Date(x); m.setHours(0, 0, 0, 0); m.setDate(m.getDate() - ((m.getDay() + 6) % 7)); return m; };
  const weeks = Math.round((monday(new Date()).getTime() - monday(d).getTime()) / (7 * 86400000));
  if (weeks <= 0) return 'This week';
  if (weeks === 1) return 'Last week';
  return `Week of ${monday(d).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' })}`;
}

/** Relative time for recent events ("3 days ago"), absolute date beyond a month. */
export function fmtAgo(v: unknown): string {
  const d = new Date(str(v));
  if (Number.isNaN(d.getTime())) return '—';
  const days = Math.floor((Date.now() - d.getTime()) / 86400000);
  if (days < 1) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 31) return `${days} days ago`;
  return fmtDate(v);
}

/** Expected timing as stated ("In August"), with the resolved year added when the text doesn't give one. */
export function whenLabel(when: unknown, date: unknown): string {
  const w = str(when);
  const d = new Date(str(date));
  if (!w) return Number.isNaN(d.getTime()) ? '' : fmtDate(date);
  return /(19|20)\d{2}/.test(w) || Number.isNaN(d.getTime()) ? w : `${w} (${d.getUTCFullYear()})`;
}
