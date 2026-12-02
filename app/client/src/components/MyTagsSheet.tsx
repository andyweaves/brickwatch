// "My tags" editor (a side sheet, saved immediately), and the TagPicker it's built from, which the Digests page
// also uses for destinations with their own tags.
import { useState } from 'react';
import { Link } from 'react-router';
import {
  Alert, AlertDescription, Label, Separator, Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, ScrollArea, Switch,
} from '@databricks/appkit-ui/react';
import { BellRing, Check } from 'lucide-react';
import { useProfile, useTags, type TagInfo } from '../lib/brickwatch';

const CLOUD_OPTIONS = [['aws', 'AWS'], ['azure', 'Azure'], ['gcp', 'GCP']] as const;

const GROUPS: { kind: TagInfo['kind']; title: string; hint: string }[] = [
  { kind: 'product', title: 'Products', hint: 'Features that touch the product, even when it isn’t their main product.' },
  { kind: 'topic', title: 'Topics', hint: 'Cross-cutting themes such as AI, security and governance.' },
  { kind: 'review', title: 'Review tags', hint: 'Things you may want to look at before enabling.' },
];

const pct = (share: number) => (share >= 0.01 ? `${Math.round(share * 100)}%` : '<1%');

/**
 * Pill-shaped toggle chip (navy when on). Product tags can carry a usage share: a small meter and percentage
 * (this workspace's DBUs in that product area), with a lava outline when the product is used heavily.
 */
export function Chip({ on, onClick, children, title, usage, suggested }: {
  on: boolean; onClick: () => void; children: React.ReactNode; title?: string; usage?: number | null; suggested?: boolean;
}) {
  const hasUsage = usage !== null && usage !== undefined && usage > 0;
  return (
    <button
      type="button" title={title} aria-pressed={on} onClick={onClick}
      className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[13px] font-medium transition-colors ${
        on ? 'border-primary bg-primary text-primary-foreground'
          : suggested ? 'border-brand bg-brand-soft text-foreground hover:border-primary'
          : 'border-input bg-card text-foreground hover:border-primary'
      }`}
    >
      {on && <Check className="size-3.5" />}
      {children}
      {hasUsage && (
        <span className="inline-flex items-center gap-1" aria-label={`${pct(usage)} of this workspace’s usage`}>
          <span className={`relative h-1.5 w-8 overflow-hidden rounded-full ${on ? 'bg-primary-foreground/30' : 'bg-secondary'}`}>
            <span className={`absolute inset-y-0 left-0 rounded-full ${on ? 'bg-primary-foreground' : 'bg-brand'}`} style={{ width: `${Math.max(8, Math.min(100, usage * 100))}%` }} />
          </span>
          <span className={`text-[11px] tabular-nums ${on ? 'text-primary-foreground/80' : 'text-muted-foreground'}`}>{pct(usage)}</span>
        </span>
      )}
    </button>
  );
}

export interface TagSelection { tags: string[]; clouds: string[]; include_usage: boolean }

/** Controlled picker for clouds, tags (by group, each with an "All" chip) and the heavy-usage switch. */
export function TagPicker({ value, onChange, idPrefix = 'tp' }: { value: TagSelection; onChange: (v: TagSelection) => void; idPrefix?: string }) {
  const tags = useTags();
  const [usageScope, setUsageScope] = useState<'workspace' | 'account'>('workspace');
  const followed = new Set(value.tags);
  const clouds = new Set(value.clouds);
  const share = (t: TagInfo) => (usageScope === 'account' ? t.accountUsageShare : t.usageShare);
  const heavy = (t: TagInfo) => (usageScope === 'account' ? t.accountIsInterest : t.isInterest);
  const set = (patch: Partial<TagSelection>) => onChange({ ...value, ...patch });
  const toggleCloud = (c: string) => {
    const next = clouds.has(c) ? [...clouds].filter((x) => x !== c) : [...clouds, c];
    set({ clouds: next.length === 3 ? [] : next });
  };
  const setGroup = (keys: string[], on: boolean) =>
    set({ tags: on ? [...new Set([...followed, ...keys])] : [...followed].filter((x) => !keys.includes(x)) });
  const toggle = (t: string) => set({ tags: followed.has(t) ? [...followed].filter((x) => x !== t) : [...followed, t] });

  return (
    <div className="space-y-6">
      <section className="space-y-2">
        <div>
          <h3 className="eyebrow">Clouds</h3>
          <p className="text-xs text-muted-foreground">Only changes for these clouds. All means every cloud. Blog posts and previews aren’t cloud-specific, so they always show.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Chip on={clouds.size === 0} onClick={() => set({ clouds: [] })} title="Every cloud (no cloud filter)">All</Chip>
          {CLOUD_OPTIONS.map(([c, l]) => <Chip key={c} on={clouds.has(c)} onClick={() => toggleCloud(c)}>{l}</Chip>)}
        </div>
      </section>
      {GROUPS.map((g) => {
        const keys = tags.filter((t) => t.kind === g.kind).map((t) => t.tag);
        const allOn = keys.length > 0 && keys.every((k) => followed.has(k));
        return (
          <section key={g.kind} className="space-y-2">
            <div>
              <h3 className="eyebrow">{g.title}</h3>
              <p className="text-xs text-muted-foreground">{g.hint}</p>
            </div>
            {g.kind === 'product' && tags.some((t) => t.usageShare ?? t.accountUsageShare) && (
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span className="inline-block size-2.5 rounded-full border border-brand bg-brand-soft" />
                <span>Highlighted: used heavily in</span>
                <span role="radiogroup" aria-label="Usage scope" className="inline-flex rounded-full border border-input bg-card p-0.5">
                  {([['workspace', 'this workspace'], ['account', 'the whole account']] as const).map(([v, l]) => (
                    <button key={v} type="button" role="radio" aria-checked={usageScope === v} onClick={() => setUsageScope(v)}
                      className={`rounded-full px-2.5 py-0.5 text-[12px] font-medium ${usageScope === v ? 'bg-primary text-primary-foreground' : 'hover:text-foreground'}`}>{l}</button>
                  ))}
                </span>
                <span>The meter shows each product’s share of DBUs over the last 30 days.</span>
              </div>
            )}
            <div className="flex flex-wrap gap-2">
              <Chip on={allOn} title={allOn ? `Unfollow all ${g.title.toLowerCase()}` : `Follow all ${g.title.toLowerCase()}`}
                onClick={() => setGroup(keys, !allOn)}>All</Chip>
              {tags.filter((t) => t.kind === g.kind)
                .sort((a, b) => (g.kind === 'product' ? (share(b) ?? 0) - (share(a) ?? 0) : 0))
                .map((t) => (
                  <Chip key={t.tag} on={followed.has(t.tag)} onClick={() => toggle(t.tag)}
                    title={`${t.description}${share(t) ? ` · ${pct(share(t) ?? 0)} of ${usageScope === 'account' ? 'the account’s' : 'this workspace’s'} DBUs` : ''}`}
                    usage={g.kind === 'product' ? share(t) : null} suggested={heavy(t)}>
                    {t.label}
                  </Chip>
                ))}
            </div>
          </section>
        );
      })}
      <div className="flex items-center gap-2">
        <Switch id={`${idPrefix}-usage`} checked={value.include_usage} onCheckedChange={(v) => set({ include_usage: v })} />
        <Label htmlFor={`${idPrefix}-usage`} className="font-normal">
          Also include products this workspace uses heavily
          {tags.some((t) => t.isInterest) ? <span className="text-muted-foreground"> (currently {tags.filter((t) => t.isInterest).map((t) => t.label).join(', ')})</span> : null}
        </Label>
      </div>
    </div>
  );
}

export function MyTagsSheet({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const { profile, saveTags } = useProfile();
  const [error, setError] = useState<string | null>(null);
  const value: TagSelection = { tags: profile?.tags ?? [], clouds: profile?.clouds ?? [], include_usage: profile?.include_usage ?? false };
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="w-full sm:max-w-xl">
        <SheetHeader>
          <SheetTitle className="text-xl">My tags</SheetTitle>
          <SheetDescription>Follow the products and topics you care about. They shape <b>What’s new → My tags</b>, Genie’s answers about “me”, and your digests. Changes save automatically.</SheetDescription>
        </SheetHeader>
        <ScrollArea className="h-[calc(100vh-8rem)] px-4">
          <div className="space-y-6 pb-10">
            {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
            <TagPicker idPrefix="my" value={value} onChange={(v) => { setError(null); saveTags(v.tags, v.include_usage, v.clouds).catch((e: Error) => setError(e.message)); }} />
            <Separator />
            <Link to="/digests" onClick={() => onOpenChange(false)}
              className="flex items-center gap-3 rounded-xl border bg-card p-3 text-sm hover:border-primary">
              <span className="grid size-8 place-items-center rounded-full bg-brand-soft text-brand"><BellRing className="size-4" /></span>
              <span><b>Get these in Slack or a webhook</b><br /><span className="text-muted-foreground">Set up digests and schedules on the Digests tab →</span></span>
            </Link>
          </div>
        </ScrollArea>
      </SheetContent>
    </Sheet>
  );
}
