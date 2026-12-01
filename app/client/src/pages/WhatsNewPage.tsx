// What's new: one feed of stage moves and upcoming changes, filtered by the user's followed tags ("For me")
// or showing everything, grouped by week. Click a card for the feature's history and sources.
import { useMemo, useState } from 'react';
import {
  Button, Empty, EmptyDescription, EmptyHeader, EmptyTitle, Input, Skeleton,
} from '@databricks/appkit-ui/react';
import { ArrowRight, CalendarClock, ExternalLink, Search, SlidersHorizontal } from 'lucide-react';
import { useApi, useProfile, useTagLabel, StageBadge, TagBadges, QueryError, fmtDate, weekLabel, str, asArray, whenLabel } from '../lib/brickwatch';
import { FeatureDetailSheet } from '../components/FeatureDetail';
import { MyTagsSheet } from '../components/MyTagsSheet';
import { FeatureTimeline } from '../components/FeatureTimeline';

const isTrue = (v: unknown) => v === true || v === 'true';

type Row = Record<string, unknown>;

function Segmented<T extends string>({ value, options, onChange, label }: { value: T; options: [T, string][]; onChange: (v: T) => void; label: string }) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex rounded-full border border-input bg-card p-0.5">
      {options.map(([v, l]) => (
        <button key={v} type="button" role="radio" aria-checked={value === v} onClick={() => onChange(v)}
          className={`rounded-full px-3.5 py-1 text-[13px] font-medium transition-colors ${value === v ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'}`}>
          {l}
        </button>
      ))}
    </div>
  );
}

const CHANGE: Record<string, string> = {
  breaking_change: 'Breaking change', deprecation: 'Deprecation', default_change: 'Default change', pricing: 'Pricing',
  new_feature: 'New feature', enhancement: 'Enhancement', stage_change: 'Stage change',
};

function FeedCard({ r, onOpen }: { r: Row; onOpen: () => void }) {
  const upcoming = r.kind === 'coming_soon';
  const tagLabel = useTagLabel();
  // The product area's own tag is usually among the pills; don't repeat it as text.
  const areaShownAsTag = asArray(r.tags).some((t) => tagLabel(t) === str(r.product_area));
  return (
    <li>
      <button type="button" onClick={onOpen} disabled={!r.feature_id}
        className="group w-full rounded-xl border bg-card p-4 text-left shadow-[0_1px_2px_rgba(27,49,57,.06),0_4px_14px_rgba(27,49,57,.05)] transition hover:border-input enabled:cursor-pointer">
        <div className="flex items-start gap-3">
          <span className={`mt-0.5 grid size-8 shrink-0 place-items-center rounded-full ${upcoming ? 'bg-brand-soft text-brand' : 'bg-secondary text-foreground'}`}>
            {upcoming ? <CalendarClock className="size-4" /> : <ArrowRight className="size-4" />}
          </span>
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="font-semibold text-foreground">{str(r.title)}</span>
              {upcoming ? (
                <>
                  <span className="eyebrow !text-brand">Coming soon{r.change_type && CHANGE[str(r.change_type)] ? ` · ${CHANGE[str(r.change_type)]}` : ''}</span>
                  {r.expected_when ? (
                    <span className="inline-flex items-center gap-1 rounded-full bg-brand-soft px-2 py-0.5 text-xs font-medium text-foreground" title="Expected timing, as stated on the What’s coming page">
                      <CalendarClock className="size-3 text-brand" /> When: {whenLabel(r.expected_when, r.expected_date)}
                    </span>
                  ) : null}
                </>
              ) : (
                <span className="inline-flex items-center gap-1 text-sm text-muted-foreground">moved to <StageBadge label={r.stage_label} /></span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2 pt-0.5 text-xs text-muted-foreground">
              {!areaShownAsTag && <span className="font-medium text-foreground/80">{str(r.product_area)}</span>}
              {r.cloud ? <span>{areaShownAsTag ? '' : '· '}{str(r.cloud)}</span> : null}
              <TagBadges tags={r.tags} concern={r.concern_tags} max={4} />
              <span className="ml-auto tabular-nums" title={upcoming ? 'When this entry appeared on the What’s coming page' : 'When the stage was first seen'}>
                {!upcoming ? fmtDate(r.event_at) : isTrue(r.is_new) ? `New on What’s coming · ${fmtDate(r.first_seen_at)}` : 'From What’s coming'}
              </span>
              {r.url ? (
                <a href={str(r.url)} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} className="inline-flex items-center gap-1 text-link hover:underline">
                  Source <ExternalLink className="size-3" />
                </a>
              ) : null}
            </div>
          </div>
        </div>
      </button>
    </li>
  );
}

export function WhatsNewPage() {
  const { profile, error: profileError, reload } = useProfile();
  const tagLabel = useTagLabel();
  const [mode, setMode] = useState<'me' | 'all'>('me');
  const [days, setDays] = useState<'30' | '90' | '180'>('90');
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [tagsOpen, setTagsOpen] = useState(false);
  const [open, setOpen] = useState<{ id: string; name: string } | null>(null);
  const [view, setView] = useState<'cards' | 'timeline'>('cards');

  const myTags = profile?.tags ?? [];
  const myClouds = profile?.clouds ?? [];
  const needsTags = mode === 'me' && profile !== null && myTags.length === 0;
  // "For me" waits for the profile, so it never briefly shows everything.
  const waiting = mode === 'me' && profile === null;
  const params = new URLSearchParams({ tags: mode === 'me' ? myTags.join(',') : '', clouds: mode === 'me' ? myClouds.join(',') : '', search: query, days });
  const { data, loading, error } = useApi(needsTags || waiting || view !== 'cards' ? null : `/api/data/feed?${params.toString()}`);

  // Future-dated items (expected changes) go in "Coming up", soonest first; the rest are grouped by week, newest first.
  const [now] = useState(() => Date.now());
  const { upcoming, groups } = useMemo(() => {
    const rows = (needsTags || waiting ? [] : data ?? []) as Row[];
    const future = rows.filter((r) => new Date(str(r.event_at)).getTime() > now).reverse();
    const out: { label: string; rows: Row[] }[] = [];
    for (const r of rows.filter((x) => !future.includes(x))) {
      const l = weekLabel(r.event_at);
      if (out.at(-1)?.label !== l) out.push({ label: l, rows: [] });
      out.at(-1)!.rows.push(r);
    }
    return { upcoming: future, groups: out };
  }, [data, needsTags, waiting, now]);

  return (
    <div className="mx-auto max-w-4xl space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-2xl font-semibold tracking-tight">What’s new</h2>
          <p className="text-sm text-muted-foreground">Databricks features moving through Beta, Public Preview and GA, and changes coming soon.</p>
        </div>
      </div>

      {/* My tags bar */}
      <div className="flex flex-wrap items-center gap-2 rounded-xl border bg-card p-3">
        <span className="eyebrow mr-1">My tags</span>
        {profileError ? (
          <span className="text-sm text-destructive">Couldn’t load your tags. <button type="button" className="underline" onClick={reload}>Retry</button></span>
        ) : profile === null ? (
          <span className="text-sm text-muted-foreground">Loading…</span>
        ) : myTags.length === 0 ? (
          <span className="text-sm text-muted-foreground">None yet</span>
        ) : (
          myTags.slice(0, 8).map((t) => <span key={t} className="rounded-full bg-secondary px-2.5 py-0.5 text-[13px] font-medium">{tagLabel(t)}</span>)
        )}
        {myTags.length > 8 && <span className="text-sm text-muted-foreground">+{myTags.length - 8}</span>}
        <Button size="sm" variant={myTags.length ? 'outline' : 'default'} className={`ml-auto rounded-full ${myTags.length ? '' : 'bg-brand text-brand-foreground hover:bg-brand/90'}`} onClick={() => setTagsOpen(true)}>
          <SlidersHorizontal className="size-3.5" /> {myTags.length ? 'Edit' : 'Pick tags'}
        </Button>
      </div>

      {/* Controls */}
      <div className="flex flex-wrap items-center gap-2">
        <Segmented label="Feed" value={mode} onChange={setMode} options={[['me', 'My tags'], ['all', 'All']]} />
        {view === 'cards' && <Segmented label="Period" value={days} onChange={setDays} options={[['30', '30 days'], ['90', '90 days'], ['180', '6 months']]} />}
        <Segmented label="View" value={view} onChange={setView} options={[['cards', 'Cards'], ['timeline', 'Timeline']]} />
        <form className="relative ml-auto w-full sm:w-64" onSubmit={(e) => { e.preventDefault(); setQuery(search.trim()); }}>
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={search} onChange={(e) => setSearch(e.target.value)} onBlur={() => setQuery(search.trim())} placeholder="Search features" aria-label="Search features" className="rounded-full pl-9" />
        </form>
      </div>

      {mode === 'me' && myClouds.length > 0 && myClouds.length < 3 && (
        <p className="text-xs text-muted-foreground">Showing {myClouds.map((c) => c.toUpperCase()).join(' and ')} changes only (plus blog posts and previews). Change this under Edit → Clouds.</p>
      )}

      {view === 'timeline' && !needsTags && !waiting && (
        <FeatureTimeline tags={mode === 'me' ? myTags : []} clouds={mode === 'me' ? myClouds : []} search={query}
          onOpen={(id, name) => setOpen({ id, name })} />
      )}

      {error && <QueryError error={error} />}
      {view === 'cards' && (loading || waiting) && !needsTags && !profileError && <div className="space-y-3">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-24 rounded-xl" />)}</div>}

      {needsTags && (
        <Empty className="rounded-xl border bg-card">
          <EmptyHeader>
            <EmptyTitle>Pick the tags you care about</EmptyTitle>
            <EmptyDescription>Follow products like Genie or Unity Catalog, or topics like Generative AI, and this feed shows just those.</EmptyDescription>
          </EmptyHeader>
          <div className="flex gap-2">
            <Button className="rounded-full bg-brand text-brand-foreground hover:bg-brand/90" onClick={() => setTagsOpen(true)}>Pick tags</Button>
            <Button variant="outline" className="rounded-full" onClick={() => setMode('all')}>Show all</Button>
          </div>
        </Empty>
      )}

      {view === 'cards' && !loading && !needsTags && !waiting && data && data.length === 0 && (
        <Empty className="rounded-xl border bg-card">
          <EmptyHeader>
            <EmptyTitle>Nothing in this period</EmptyTitle>
            <EmptyDescription>{query ? 'Try a shorter search, or ' : ''}Try a longer period{mode === 'me' ? ', more tags, or All' : ''}.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}

      {view === 'cards' && upcoming.length > 0 && (
        <section className="space-y-2">
          <h3 className="eyebrow pt-2 !text-brand">Coming up <span className="font-normal normal-case tracking-normal">· {upcoming.length}, soonest first</span></h3>
          <ul className="space-y-2">
            {upcoming.map((r) => (
              <FeedCard key={`up-${str(r.feature_id)}-${str(r.title)}`} r={r}
                onOpen={() => r.feature_id && setOpen({ id: str(r.feature_id), name: str(r.title) })} />
            ))}
          </ul>
        </section>
      )}

      {view === 'cards' && groups.map((g) => (
        <section key={g.label} className="space-y-2">
          <h3 className="eyebrow pt-2">{g.label} <span className="font-normal normal-case tracking-normal">· {g.rows.length}</span></h3>
          <ul className="space-y-2">
            {g.rows.map((r) => (
              <FeedCard key={`${str(r.kind)}-${str(r.feature_id)}-${str(r.title)}-${str(r.stage)}`} r={r}
                onOpen={() => r.feature_id && setOpen({ id: str(r.feature_id), name: str(r.title) })} />
            ))}
          </ul>
        </section>
      ))}
      {view === 'cards' && data && data.length >= 300 && <p className="text-center text-xs text-muted-foreground">Showing the latest 300. Narrow the period or search to see more.</p>}

      <MyTagsSheet open={tagsOpen} onOpenChange={setTagsOpen} />
      <FeatureDetailSheet feature={open} onClose={() => setOpen(null)} />
    </div>
  );
}
