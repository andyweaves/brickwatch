// Side sheet with one feature's stage history and every source Brickwatch linked to it.
import {
  Badge, Skeleton, Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, ScrollArea,
} from '@databricks/appkit-ui/react';
import { ExternalLink } from 'lucide-react';
import { useApi, fmtDate, whenLabel, StageBadge, QueryError, SourceLink, str } from '../lib/brickwatch';

const KIND: Record<string, string> = { release_note: 'Release note', whats_coming: "What's coming", blog: 'Blog', preview: 'Preview' };

function Detail({ featureId, name }: { featureId: string; name: string }) {
  const { data, loading, error } = useApi(`/api/data/features/${encodeURIComponent(featureId)}`);
  const stages = (data ?? []).filter((r) => r.row_kind === 'stage').reverse();
  const expected = (data ?? []).filter((r) => r.row_kind === 'expected').reverse(); // soonest first
  const items = (data ?? []).filter((r) => r.row_kind === 'item');
  return (
    <SheetContent className="w-full sm:max-w-xl">
      <SheetHeader>
        <SheetTitle className="text-xl">{name}</SheetTitle>
        <SheetDescription>Stage history and every source Brickwatch linked to this feature.</SheetDescription>
      </SheetHeader>
      <ScrollArea className="h-[calc(100vh-8rem)] px-4">
        {error && <QueryError error={error} />}
        {loading && <Skeleton className="h-40" />}
        {data && (
          <div className="space-y-6 pb-8">
            <section>
              <h3 className="eyebrow mb-3">Stage history</h3>
              {expected.length > 0 && (
                <ol className="relative ml-2 mb-4 border-l border-dashed border-brand/60 pl-5 space-y-4">
                  {expected.map((e) => (
                    <li key={`exp-${str(e.at)}-${str(e.title)}`} className="relative">
                      <span className="absolute -left-[26px] top-1 size-3 rounded-full border-2 border-brand bg-card" />
                      <div className="flex flex-wrap items-center gap-2">
                        {e.label && str(e.label) !== 'Unstated' ? <StageBadge label={e.label} /> : <span className="eyebrow !text-brand">Upcoming change</span>}
                        <span className="text-sm font-medium">When: {whenLabel(e.reason, e.at)}</span>
                        <span className="rounded-full bg-brand-soft px-2 py-0.5 text-[11px] text-foreground">expected</span>
                      </div>
                      <SourceLink url={e.url}><span className="text-xs text-muted-foreground">What’s coming: {str(e.title)}</span></SourceLink>
                    </li>
                  ))}
                </ol>
              )}
              {stages.length === 0 ? (
                <p className="text-sm text-muted-foreground">No source states a stage for this feature yet.</p>
              ) : (
                <ol className="relative ml-2 border-l border-border pl-5 space-y-4">
                  {stages.map((s) => (
                    <li key={`${str(s.label)}-${str(s.at)}`} className="relative">
                      <span className="absolute -left-[26px] top-1 size-3 rounded-full border-2 border-card bg-brand" />
                      <div className="flex flex-wrap items-center gap-2">
                        <StageBadge label={s.label} />
                        <span className="text-sm tabular-nums">{String(s.is_baseline) === 'true' ? 'Already at this stage when tracking started' : fmtDate(s.at)}</span>
                      </div>
                      <SourceLink url={s.url}><span className="text-xs text-muted-foreground">{KIND[str(s.kind)] ?? str(s.kind)}: {str(s.title)}</span></SourceLink>
                    </li>
                  ))}
                </ol>
              )}
            </section>
            <section>
              <h3 className="eyebrow mb-2">Sources ({items.length})</h3>
              <ul className="divide-y rounded-xl border bg-card">
                {items.map((it) => (
                  <li key={`${str(it.url)}-${str(it.at)}-${str(it.cloud)}`} className="p-3 text-sm space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant="outline" className="font-normal text-muted-foreground">{KIND[str(it.kind)] ?? str(it.kind)}{it.cloud ? ` · ${str(it.cloud).toUpperCase()}` : ''}</Badge>
                      <StageBadge label={it.label} />
                      <span className="ml-auto text-xs text-muted-foreground tabular-nums">{fmtDate(it.at)}</span>
                    </div>
                    <SourceLink url={it.url}><span className="font-medium inline-flex items-center gap-1">{str(it.title)}{it.url ? <ExternalLink className="size-3 text-muted-foreground" /> : null}</span></SourceLink>
                    {it.reason ? <p className="text-xs text-muted-foreground">{str(it.reason)}</p> : null}
                  </li>
                ))}
              </ul>
            </section>
            <p className="text-xs text-muted-foreground">Stages and tags are AI-classified from public Databricks documentation and may be wrong. Check the sources.</p>
          </div>
        )}
      </ScrollArea>
    </SheetContent>
  );
}

export function FeatureDetailSheet({ feature, onClose }: { feature: { id: string; name: string } | null; onClose: () => void }) {
  return (
    <Sheet open={!!feature} onOpenChange={(o) => !o && onClose()}>
      {feature && <Detail featureId={feature.id} name={feature.name} />}
    </Sheet>
  );
}
