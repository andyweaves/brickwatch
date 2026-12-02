// Previews & activity: who switched which previews on or off, in which workspace, across the whole account
// (from the audit log), what's on where now, and terms of service / legal opt-ins.
import { useState } from 'react';
import {
  Badge, Empty, EmptyDescription, EmptyHeader, EmptyTitle, Input, Skeleton,
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow, Tabs, TabsContent, TabsList, TabsTrigger,
} from '@databricks/appkit-ui/react';
import { ExternalLink, Search } from 'lucide-react';
import { useApi, QueryError, StageBadge, TagBadges, fmtAgo, fmtDate, fmtDateTime, str } from '../lib/brickwatch';

type Row = Record<string, unknown>;

function Kpi({ label, value, sub, loading }: { label: string; value: unknown; sub: string; loading: boolean }) {
  return (
    <div className="rounded-xl border bg-card p-4">
      <div className="eyebrow">{label}</div>
      {loading ? <Skeleton className="mt-2 h-8 w-16" /> : <div className="mt-1 text-3xl font-semibold tabular-nums">{str(value) || '0'}</div>}
      <div className="text-xs text-muted-foreground">{sub}</div>
    </div>
  );
}

/** Booleans may arrive as true/false or "true"/"false" depending on the result format. */
const bool = (v: unknown): boolean | null => (v === true || v === 'true' ? true : v === false || v === 'false' ? false : null);

function OnOff({ enabled: raw }: { enabled: unknown }) {
  const enabled = bool(raw);
  if (enabled === true) return <Badge variant="outline" className="border-stage-ga/30 bg-stage-ga/10 text-stage-ga">On</Badge>;
  if (enabled === false) return <Badge variant="outline" className="text-muted-foreground">Off</Badge>;
  return <Badge variant="outline" className="text-muted-foreground">Changed</Badge>;
}

/** Date and time, with "3 days ago" underneath. */
function When({ at }: { at: unknown }) {
  return (
    <TableCell className="whitespace-nowrap tabular-nums">
      <div>{fmtDateTime(at)}</div>
      <div className="text-xs text-muted-foreground">{fmtAgo(at)}</div>
    </TableCell>
  );
}

function Person({ email, name }: { email: unknown; name?: unknown }) {
  const e = str(email);
  if (!e) return <span className="text-muted-foreground">—</span>;
  return <span title={str(name) || e} className="font-mono text-[12px]">{e}</span>;
}

type Days = '30' | '90' | '180';
const PERIOD_LABEL: Record<Days, string> = { '30': 'last 30 days', '90': 'last 90 days', '180': 'last 6 months' };

/** Pill-shaped segmented control (navy when selected). */
/** An account-level setting: friendly name (with docs link), stage or "Account setting", review tags, and the raw key. */
function AccountName({ r }: { r: Row }) {
  const name = str(r.preview_name) || str(r.setting_name);
  const key = str(r.setting_name);
  const isPreview = r.is_preview === true || r.is_preview === 'true';
  return (
    <div className="space-y-0.5" title={r.description ? str(r.description) : undefined}>
      <div className="flex flex-wrap items-center gap-1.5">
        {r.docs_link ? (
          <a href={str(r.docs_link)} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}
            className="font-medium text-link hover:underline inline-flex items-center gap-1">{name} <ExternalLink className="size-3 shrink-0" /></a>
        ) : <span className="font-medium">{name}</span>}
        {isPreview && r.stage_label && r.stage_label !== 'Unstated'
          ? <StageBadge label={r.stage_label} />
          : <Badge variant="outline" className="font-normal text-muted-foreground">Account setting</Badge>}
        <TagBadges concern={r.concern_tags} max={2} />
      </div>
      {key && key !== name && <div className="font-mono text-[11px] text-muted-foreground break-all">{key}</div>}
    </div>
  );
}

function Segmented<T extends string>({ value, options, onChange, label }: { value: T; options: readonly (readonly [T, string])[]; onChange: (v: T) => void; label: string }) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex rounded-full border border-input bg-card p-0.5">
      {options.map(([v, l]) => (
        <button key={v} type="button" role="radio" aria-checked={value === v} onClick={() => onChange(v)}
          className={`rounded-full px-3.5 py-1 text-[13px] font-medium ${value === v ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'}`}>{l}</button>
      ))}
    </div>
  );
}

function RecentChanges({ days }: { days: Days }) {
  const [scope, setScope] = useState<'workspace' | 'account'>('workspace');
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const { data, loading, error } = useApi(`/api/data/activity/changes?${new URLSearchParams({ scope, search: query, days }).toString()}`);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <div role="radiogroup" aria-label="Scope" className="inline-flex rounded-full border border-input bg-card p-0.5">
          {([['workspace', 'Workspace previews'], ['account', 'Account settings & previews']] as const).map(([v, l]) => (
            <button key={v} type="button" role="radio" aria-checked={scope === v} onClick={() => setScope(v)}
              className={`rounded-full px-3.5 py-1 text-[13px] font-medium ${scope === v ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'}`}>{l}</button>
          ))}
        </div>
        <form className="relative ml-auto w-full sm:w-72" onSubmit={(e) => { e.preventDefault(); setQuery(search.trim()); }}>
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={search} onChange={(e) => setSearch(e.target.value)} onBlur={() => setQuery(search.trim())} placeholder="Preview, workspace or person" aria-label="Search changes" className="rounded-full pl-9" />
        </form>
      </div>
      {scope === 'account' && <p className="text-xs text-muted-foreground">Changes made in the account console. Names, stages and review tags come from the account Settings API when Brickwatch has an account service principal; otherwise only the internal setting key is known.</p>}
      {error && <QueryError error={error} />}
      {loading && <Skeleton className="h-64 rounded-xl" />}
      {data && data.length === 0 && (
        <Empty className="rounded-xl border bg-card"><EmptyHeader><EmptyTitle>No changes found</EmptyTitle>
          <EmptyDescription>Nothing matches{query ? ` “${query}”` : ''} in the {PERIOD_LABEL[days]}. Try a longer period.</EmptyDescription></EmptyHeader></Empty>
      )}
      {data && data.length > 0 && (
        <p className="text-xs text-muted-foreground">
          <b className="text-foreground">{data.length >= 1000 ? 'Latest 1,000' : data.length} change{data.length === 1 ? '' : 's'}</b> in the {PERIOD_LABEL[days]}
          {` (${fmtDate((data as Row[])[data.length - 1]?.event_time)} – ${fmtDate((data as Row[])[0]?.event_time)})`}{query ? ` matching “${query}”` : ''}, newest first: older changes are further down.
        </p>
      )}
      {data && data.length > 0 && (
        <div className="overflow-hidden rounded-xl border bg-card">
          <Table>
            <TableHeader><TableRow><TableHead>When</TableHead>{scope === 'workspace' && <TableHead>Workspace</TableHead>}<TableHead>Preview</TableHead><TableHead>Now</TableHead><TableHead>By</TableHead><TableHead>How</TableHead></TableRow></TableHeader>
            <TableBody>
              {(data as Row[]).map((r) => (
                <TableRow key={`${str(r.event_time)}-${str(r.workspace_id)}-${str(r.setting_name)}`} className="align-top">
                  <When at={r.event_time} />
                  {scope === 'workspace' && (
                    <TableCell className="whitespace-normal min-w-36">
                      <div className="font-medium break-words">{str(r.workspace_name)}</div>
                      <div className="font-mono text-[11px] text-muted-foreground">{str(r.workspace_id)}</div>
                    </TableCell>
                  )}
                  <TableCell className="whitespace-normal min-w-64">
                    {scope === 'account' ? <AccountName r={r} /> : (
                      <div className="flex flex-wrap items-center gap-1.5">
                        {r.docs_link ? (
                          <a href={str(r.docs_link)} target="_blank" rel="noreferrer" className="font-medium text-link hover:underline inline-flex items-center gap-1">
                            {str(r.preview_name)} <ExternalLink className="size-3 shrink-0" />
                          </a>
                        ) : <span className="font-medium">{str(r.preview_name)}</span>}
                        {r.stage_label && r.stage_label !== 'Unstated' ? <StageBadge label={r.stage_label} /> : null}
                        <TagBadges concern={r.concern_tags} max={1} />
                      </div>
                    )}
                  </TableCell>
                  <TableCell><OnOff enabled={r.enabled} /></TableCell>
                  <TableCell className="whitespace-normal min-w-48 break-all"><Person email={r.actor} name={r.actor_name} /></TableCell>
                  <TableCell className="text-muted-foreground">{str(r.via)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}

type Place = { workspace?: string; workspace_id?: string; by?: string; at?: string };
/** ARRAY<STRUCT> columns may arrive as arrays or JSON strings depending on the result format. */
function parsePlaces(v: unknown): Place[] {
  if (Array.isArray(v)) return v as Place[];
  if (typeof v === 'string') {
    try {
      const p: unknown = JSON.parse(v);
      return Array.isArray(p) ? (p as Place[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function WhatsOnWhere() {
  const [scope, setScope] = useState<'workspace' | 'account'>('workspace');
  const { data, loading, error } = useApi(`/api/data/activity/state?scope=${scope}`);
  const [expanded, setExpanded] = useState<string | null>(null);
  return (
    <div className="space-y-3">
      <Segmented label="Scope" value={scope} onChange={setScope} options={[['workspace', 'Workspace previews'], ['account', 'Account settings & previews']] as const} />
      <p className="text-xs text-muted-foreground">
        {scope === 'workspace'
          ? 'Previews someone switched on and haven’t switched off, per the audit log. Previews drop off once they’re GA or no longer listed on the Previews page. Previews that are on by default without anyone switching them aren’t logged, so they don’t appear here.'
          : 'Account-level previews and settings currently switched on in the account console, per the audit log.'}
      </p>
      {error && <QueryError error={error} />}
      {loading && <Skeleton className="h-64 rounded-xl" />}
      {data && data.length === 0 && <Empty className="rounded-xl border bg-card"><EmptyHeader><EmptyTitle>No previews switched on</EmptyTitle><EmptyDescription>No workspace has a preview switched on in the audit log.</EmptyDescription></EmptyHeader></Empty>}
      <ul className="grid gap-2 md:grid-cols-2">
        {(data as Row[] | undefined)?.map((r) => {
          const key = str(r.preview_name);
          const places = parsePlaces(r.places);
          const isOpen = expanded === key;
          return (
            <li key={key} className="rounded-xl border bg-card p-4">
              <button type="button" className="w-full text-left" onClick={() => setExpanded(isOpen ? null : key)} aria-expanded={isOpen}>
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1">
                    {scope === 'account' ? <AccountName r={r} /> : <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-semibold">{key}</span>
                      {r.stage_label && r.stage_label !== 'Unstated' ? <StageBadge label={r.stage_label} /> : null}
                      {r.docs_link ? (
                        <a href={str(r.docs_link)} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} className="inline-flex items-center gap-0.5 text-xs text-link hover:underline">
                          Docs <ExternalLink className="size-3" />
                        </a>
                      ) : null}
                    </div>}
                    <div className="text-xs text-muted-foreground">last switched on {fmtAgo(r.last_changed_at)}</div>
                  </div>
                  {scope === 'workspace' && <div className="text-right"><div className="text-2xl font-semibold tabular-nums leading-none">{str(r.workspaces)}</div><div className="eyebrow">workspaces</div></div>}
                </div>
              </button>
              {isOpen && (
                <ul className="mt-3 divide-y border-t text-sm">
                  {places.map((p) => (
                    <li key={`${p.workspace}-${p.at}`} className="flex flex-wrap items-center gap-x-2 py-1.5">
                      <span className="font-medium">{p.workspace}</span>
                      {scope === 'workspace' && p.workspace_id ? <span className="font-mono text-[11px] text-muted-foreground">{p.workspace_id}</span> : null}
                      <span className="text-muted-foreground">by <Person email={p.by} /></span>
                      <span className="ml-auto text-xs text-muted-foreground tabular-nums">{fmtAgo(p.at)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

const ACTION: Record<string, string> = { accepted: 'Accepted', reminder_sent: 'Reminder sent', enabled: 'Enabled', disabled: 'Disabled', changed: 'Changed', 'reset to default': 'Reset to default' };

function TermsAndConsents({ days }: { days: Days }) {
  const { data, loading, error } = useApi(`/api/data/activity/terms?days=${days}`);
  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">
        Tracked from the audit log: <b>terms of service</b> accepted for a workspace (and reminder emails), the <b>partner-powered AI</b> opt-in
        (lets AI features use partner-hosted models), and <b>serverless terms</b> accepted on SQL warehouses.
      </p>
      {error && <QueryError error={error} />}
      {loading && <Skeleton className="h-40 rounded-xl" />}
      {data && data.length === 0 && <Empty className="rounded-xl border bg-card"><EmptyHeader><EmptyTitle>No terms accepted or changed in the {PERIOD_LABEL[days]}</EmptyTitle><EmptyDescription>New acceptances will show up here after the next weekly refresh.</EmptyDescription></EmptyHeader></Empty>}
      {data && data.length > 0 && (
        <div className="overflow-hidden rounded-xl border bg-card">
          <Table>
            <TableHeader><TableRow><TableHead>When</TableHead><TableHead>What</TableHead><TableHead>Action</TableHead><TableHead>Where</TableHead><TableHead>By</TableHead></TableRow></TableHeader>
            <TableBody>
              {(data as Row[]).map((r) => (
                <TableRow key={`${str(r.event_time)}-${str(r.detail)}`} className="align-top">
                  <When at={r.event_time} />
                  <TableCell className="font-medium" title={str(r.detail)}>{str(r.kind_label)}</TableCell>
                  <TableCell>{ACTION[str(r.action)] ?? str(r.action)}</TableCell>
                  <TableCell className="whitespace-normal break-words min-w-36">{str(r.workspace_name)}</TableCell>
                  <TableCell className="whitespace-normal break-all min-w-48"><Person email={r.actor} /></TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}

export function ActivityPage() {
  const [days, setDays] = useState<Days>('30');
  const [tab, setTab] = useState('recent');
  const k = useApi(`/api/data/activity/summary?days=${days}`);
  const s = k.data?.[0];
  const period = PERIOD_LABEL[days];
  return (
    <div className="mx-auto max-w-6xl space-y-5">
      <div>
        <h2 className="text-2xl font-semibold tracking-tight">Previews &amp; activity</h2>
        <p className="text-sm text-muted-foreground">Who switched which previews on or off, in every workspace in this account, from the audit log.</p>
      </div>
      <Segmented label="Period" value={days} onChange={setDays} options={[['30', '30 days'], ['90', '90 days'], ['180', '6 months']] as const} />
      {k.error && <QueryError error={k.error} />}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Kpi label="Switched on" value={s?.switched_on} sub={`previews & settings, ${period}`} loading={k.loading} />
        <Kpi label="Workspaces" value={s?.workspaces} sub={`with preview changes, ${period}`} loading={k.loading} />
        <Kpi label="People" value={s?.people} sub={`who made changes, ${period}`} loading={k.loading} />
        <Kpi label="Terms & consents" value={s?.terms} sub={`accepted or enabled, ${period}`} loading={k.loading} />
      </div>
      <Tabs value={tab} onValueChange={setTab} className="space-y-3">
        <TabsList className="rounded-full">
          <TabsTrigger value="recent" className="rounded-full">Recent changes</TabsTrigger>
          <TabsTrigger value="where" className="rounded-full">What’s on where</TabsTrigger>
          <TabsTrigger value="terms" className="rounded-full">Terms &amp; consents</TabsTrigger>
        </TabsList>
        <TabsContent value="recent"><RecentChanges days={days} /></TabsContent>
        <TabsContent value="where"><WhatsOnWhere /></TabsContent>
        <TabsContent value="terms"><TermsAndConsents days={days} /></TabsContent>
      </Tabs>
      <p className="text-xs text-muted-foreground">Emails of the people who made changes are visible to everyone with access to Brickwatch.</p>
    </div>
  );
}
