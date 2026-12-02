// Timeline view for What's new: one row per feature, with a dot for every stage it reached (solid) and every
// expected move from What's coming (hollow), on a shared axis from a year ago to a few months ahead, with a
// "Today" line. Dots link to their source; the feature name opens its full history.
import { useMemo, useState } from 'react';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle, Skeleton } from '@databricks/appkit-ui/react';
import { useApi, QueryError, StageBadge, fmtDate, str, whenLabel } from '../lib/brickwatch';

type Point = { stage?: string; at?: string; when?: string; baseline?: boolean; url?: string; title?: string };
type Row = Record<string, unknown>;

const DAY = 86_400_000;
const STAGE_DOT: Record<string, string> = {
  GA: 'bg-stage-ga border-stage-ga', 'Public Preview': 'bg-stage-preview border-stage-preview', Beta: 'bg-stage-beta border-stage-beta',
  'Private Preview': 'bg-stage-private border-stage-private', Deprecated: 'bg-stage-deprecated border-stage-deprecated',
};
const STAGE_RING: Record<string, string> = {
  GA: 'border-stage-ga', 'Public Preview': 'border-stage-preview', Beta: 'border-stage-beta',
  'Private Preview': 'border-stage-private', Deprecated: 'border-stage-deprecated',
};
const SHORT: Record<string, string> = { GA: 'GA', 'Public Preview': 'PuPr', Beta: 'Beta', 'Private Preview': 'PrPr', Deprecated: 'Dep' };

function points(v: unknown): Point[] {
  if (Array.isArray(v)) return v as Point[];
  if (typeof v === 'string') {
    try {
      const p: unknown = JSON.parse(v);
      return Array.isArray(p) ? (p as Point[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function Dot({ p, left, expected }: { p: Point; left: number; expected?: boolean }) {
  const stage = p.stage && p.stage !== 'Unstated' ? p.stage : '';
  const label = expected
    ? `${stage || 'Upcoming change'} · expected ${whenLabel(p.when, p.at)}${p.title ? ` · ${p.title}` : ''}`
    : p.baseline ? `Already ${stage} when tracking started` : `${stage} · ${fmtDate(p.at)}${p.title ? ` · ${p.title}` : ''}`;
  const cls = expected
    ? `border-2 border-dashed bg-card ${STAGE_RING[stage] ?? 'border-brand'}`
    : p.baseline ? `border-2 bg-card ${STAGE_RING[stage] ?? 'border-muted-foreground'}` : `border-2 ${STAGE_DOT[stage] ?? 'bg-muted-foreground border-muted-foreground'}`;
  const dot = (
    <span className="group absolute top-1/2 -translate-x-1/2 -translate-y-1/2" style={{ left: `${left}%` }}>
      <span className={`block size-3.5 rounded-full ${cls}`} />
      <span className="pointer-events-none absolute left-1/2 top-4 -translate-x-1/2 whitespace-nowrap text-[10px] font-medium text-muted-foreground">
        {SHORT[stage] ?? (expected ? 'Change' : '')}
      </span>
    </span>
  );
  return p.url ? <a href={p.url} target="_blank" rel="noreferrer" title={label} aria-label={label}>{dot}</a> : <span title={label}>{dot}</span>;
}

export function FeatureTimeline({ tags, clouds, search, onOpen }: {
  tags: string[]; clouds: string[]; search: string; onOpen: (id: string, name: string) => void;
}) {
  const params = new URLSearchParams({ tags: tags.join(','), clouds: clouds.join(','), search });
  const { data, loading, error } = useApi(`/api/data/timeline?${params.toString()}`);
  const rows = (data ?? []) as Row[];

  const [now] = useState(() => Date.now());
  const axis = useMemo(() => {
    const start = now - 365 * DAY;
    const latest = rows.flatMap((r) => points(r.expected)).map((p) => new Date(str(p.at)).getTime()).filter((t) => !Number.isNaN(t));
    const end = Math.min(now + 365 * DAY, Math.max(now + 90 * DAY, ...latest.map((t) => t + 30 * DAY)));
    const pos = (t: number) => Math.max(0, Math.min(100, ((t - start) / (end - start)) * 100));
    const ticks: { label: string; left: number }[] = [];
    const d = new Date(start);
    d.setDate(1);
    d.setMonth(d.getMonth() + 1);
    for (; d.getTime() < end; d.setMonth(d.getMonth() + 2)) {
      ticks.push({ label: d.toLocaleDateString(undefined, { month: 'short', year: d.getMonth() === 0 ? 'numeric' : undefined }), left: pos(d.getTime()) });
    }
    return { start, pos, ticks, today: pos(now) };
  }, [rows, now]);

  if (error) return <QueryError error={error} />;
  if (loading) return <Skeleton className="h-96 rounded-xl" />;
  if (!rows.length) {
    return (
      <Empty className="rounded-xl border bg-card">
        <EmptyHeader><EmptyTitle>No features to show</EmptyTitle>
          <EmptyDescription>No stage moves in the last year or expected moves match these tags{search ? ' and search' : ''}.</EmptyDescription></EmptyHeader>
      </Empty>
    );
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5"><span className="size-3 rounded-full border-2 border-stage-ga bg-stage-ga" /> Stage reached</span>
        <span className="inline-flex items-center gap-1.5"><span className="size-3 rounded-full border-2 border-dashed border-stage-ga bg-card" /> Expected (What’s coming)</span>
        <span className="inline-flex items-center gap-1.5"><span className="size-3 rounded-full border-2 border-stage-preview bg-card" /> Already at that stage when tracking started</span>
        <span className="inline-flex items-center gap-1.5"><span className="h-3 w-0.5 bg-brand" /> Today</span>
        <span>Hover a dot for details, click it for the source.</span>
      </div>
      <div className="overflow-x-auto rounded-xl border bg-card">
        <div className="min-w-[56rem]">
          {/* Month axis */}
          <div className="grid grid-cols-[16rem_1fr] border-b">
            <div className="px-3 py-2 eyebrow">{rows.length} feature{rows.length === 1 ? '' : 's'}</div>
            <div className="relative h-9 mr-6">
              {axis.ticks.map((t) => (
                <span key={t.label + t.left} className="absolute top-2.5 -translate-x-1/2 text-[11px] text-muted-foreground tabular-nums" style={{ left: `${t.left}%` }}>{t.label}</span>
              ))}
              <span className="absolute top-0 -translate-x-1/2 rounded-full bg-brand px-1.5 text-[10px] font-semibold text-brand-foreground" style={{ left: `${axis.today}%` }}>Today</span>
            </div>
          </div>
          <ul className="divide-y">
            {rows.map((r) => {
              const past = points(r.stages);
              const expected = points(r.expected);
              const at = (p: Point) => (p.baseline ? axis.start : new Date(str(p.at)).getTime());
              const all = [...past.map(at), ...expected.map((p) => new Date(str(p.at)).getTime())].filter((t) => !Number.isNaN(t));
              const lo = all.length ? axis.pos(Math.min(...all)) : 0;
              const hi = all.length ? axis.pos(Math.max(...all)) : 0;
              return (
                <li key={str(r.feature_id)} className="grid grid-cols-[16rem_1fr] items-center hover:bg-muted/40">
                  <button type="button" onClick={() => onOpen(str(r.feature_id), str(r.feature_name))} className="min-w-0 px-3 py-2.5 text-left">
                    <div className="truncate text-sm font-medium hover:underline" title={str(r.feature_name)}>{str(r.feature_name)}</div>
                    <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                      <span className="truncate">{str(r.product_area)}</span>
                      <StageBadge label={r.current_stage_label} />
                    </div>
                  </button>
                  <div className="relative h-12 mr-6">
                    {axis.ticks.map((t) => <span key={t.label + t.left} className="absolute inset-y-0 w-px bg-border/60" style={{ left: `${t.left}%` }} />)}
                    <span className="absolute inset-y-0 w-0.5 bg-brand/70" style={{ left: `${axis.today}%` }} />
                    {all.length > 1 && <span className="absolute top-1/2 h-0.5 -translate-y-1/2 bg-border" style={{ left: `${lo}%`, width: `${hi - lo}%` }} />}
                    {past.map((p) => <Dot key={`p-${p.stage}-${p.at}`} p={p} left={axis.pos(at(p))} />)}
                    {expected.map((p) => <Dot key={`e-${p.stage}-${p.at}-${p.title}`} p={p} left={axis.pos(new Date(str(p.at)).getTime())} expected />)}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      </div>
      {rows.length >= 60 && <p className="text-xs text-muted-foreground">Showing the 60 features with the most recent activity. Search or narrow your tags to see others.</p>}
    </div>
  );
}
