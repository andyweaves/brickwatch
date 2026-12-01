// "My tags" editor: follow tags (saved immediately) and optionally set up a weekly Slack / webhook digest.
import { useEffect, useState } from 'react';
import {
  Alert, AlertDescription, Button, Input, Label, Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
  Separator, Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, ScrollArea, Switch,
} from '@databricks/appkit-ui/react';
import { Check } from 'lucide-react';
import { useProfile, useTags, fmtDateTime, type TagInfo } from '../lib/brickwatch';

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

const FREQ = [['off', 'Off'], ['hourly', 'Hourly'], ['daily', 'Daily'], ['weekly', 'Weekly']] as const;
const LOOKBACK = [['since_last', 'Since my last digest'], ['7', 'Last 7 days'], ['30', 'Last 30 days'], ['90', 'Last 90 days']] as const;
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const HOURS = Array.from({ length: 24 }, (_, h) => h);
const hourLabel = (h: number) => new Date(2000, 0, 1, h).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
const browserTz = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

function DigestSettings() {
  const { profile, saveDigest, removeDigest, testDigest, sendDigestNow, saveSchedule } = useProfile();
  const [type, setType] = useState<'slack' | 'webhook'>(profile?.channel_type ?? 'slack');
  const [url, setUrl] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const run = (fn: () => Promise<void>, ok: string) => {
    setBusy(true);
    setMsg(null);
    fn().then(() => { if (ok) setMsg({ ok: true, text: ok }); }, (e: Error) => setMsg({ ok: false, text: e.message })).finally(() => setBusy(false));
  };
  const has = !!profile?.channel_url_masked;
  const freq = profile?.digest_frequency ?? 'weekly';
  const sched = {
    digest_frequency: freq, digest_hour: profile?.digest_hour ?? 8, digest_weekday: profile?.digest_weekday ?? 1,
    // Schedules follow the browser's time zone (saved with each change).
    digest_tz: browserTz(), digest_lookback: profile?.digest_lookback ?? 'since_last',
  };
  const update = (patch: Partial<typeof sched>) => run(() => saveSchedule({ ...sched, ...patch }), '');
  // Keep the stored time zone in step with the browser's (so "8:00" means 8:00 where the user is).
  const storedTz = profile?.digest_tz;
  useEffect(() => {
    if (has && storedTz && storedTz !== browserTz()) void saveSchedule({ ...sched, digest_tz: browserTz() }).catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the stored zone or channel changes
  }, [has, storedTz]);
  const last = profile?.last_delivery;
  const summary = freq === 'off' ? 'Scheduled digests are off.'
    : freq === 'hourly' ? 'Checked every hour; sent only when something new matches.'
    : freq === 'daily' ? `Every day at ${hourLabel(sched.digest_hour)} (${sched.digest_tz}), when something new matches.`
    : `Every ${WEEKDAYS[sched.digest_weekday - 1]} at ${hourLabel(sched.digest_hour)} (${sched.digest_tz}), when something new matches.`;
  return (
    <section className="space-y-3">
      <div>
        <h3 className="eyebrow">Digest (optional)</h3>
        <p className="text-sm text-muted-foreground">
          Recent changes (stage moves and newly listed upcoming changes) plus what’s coming in the next 90 days, for your tags and clouds,
          sent to Slack or a webhook. Brickwatch refreshes its data daily.
        </p>
      </div>
      {has && (
        <div className="space-y-3 rounded-xl border bg-card p-3 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <span>Sending to <b>{profile?.channel_type === 'slack' ? 'Slack' : 'webhook'}</b> · <span className="font-mono text-xs">{profile?.channel_url_masked}</span></span>
            <Button size="sm" variant="ghost" className="ml-auto rounded-full" disabled={busy} onClick={() => run(removeDigest, 'Digest stopped.')}>Remove</Button>
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="space-y-1">
              <Label>Schedule</Label>
              <Select value={freq} onValueChange={(v) => update({ digest_frequency: v as typeof freq })}>
                <SelectTrigger aria-label="Schedule"><SelectValue /></SelectTrigger>
                <SelectContent>{FREQ.map(([v, l]) => <SelectItem key={v} value={v}>{l}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label>Include changes</Label>
              <Select value={sched.digest_lookback} onValueChange={(v) => update({ digest_lookback: v as typeof sched.digest_lookback })}>
                <SelectTrigger aria-label="Lookback"><SelectValue /></SelectTrigger>
                <SelectContent>{LOOKBACK.map(([v, l]) => <SelectItem key={v} value={v}>{l}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            {freq === 'weekly' && (
              <div className="space-y-1">
                <Label>Day</Label>
                <Select value={String(sched.digest_weekday)} onValueChange={(v) => update({ digest_weekday: Number(v) })}>
                  <SelectTrigger aria-label="Day"><SelectValue /></SelectTrigger>
                  <SelectContent>{WEEKDAYS.map((d, i) => <SelectItem key={d} value={String(i + 1)}>{d}</SelectItem>)}</SelectContent>
                </Select>
              </div>
            )}
            {(freq === 'daily' || freq === 'weekly') && (
              <div className="space-y-1">
                <Label>Time</Label>
                <Select value={String(sched.digest_hour)} onValueChange={(v) => update({ digest_hour: Number(v) })}>
                  <SelectTrigger aria-label="Time"><SelectValue /></SelectTrigger>
                  <SelectContent>{HOURS.map((h) => <SelectItem key={h} value={String(h)}>{hourLabel(h)}</SelectItem>)}</SelectContent>
                </Select>
              </div>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            {summary}
            {sched.digest_lookback === 'since_last' ? ' Each digest covers only what’s new since the previous one.' : ' Each digest repeats the whole period, so items can appear more than once.'}
            {last ? ` Last digest: ${fmtDateTime(last.sent_at)}${last.trigger === 'now' ? ' (sent now)' : ''}, ${last.status === 'sent' ? `${last.recent_count} recent, ${last.upcoming_count} coming up` : `failed (${last.detail ?? 'unknown error'})`}.` : ''}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" className="rounded-full" disabled={busy} onClick={() => run(testDigest, 'Test sent. Check your channel.')}>Send test</Button>
            <Button size="sm" className="rounded-full bg-brand text-brand-foreground hover:bg-brand/90" disabled={busy}
              onClick={() => run(() => sendDigestNow().then((r) => {
                setMsg({ ok: true, text: `Sent: ${r.recent} recent change${r.recent === 1 ? '' : 's'} and ${r.upcoming} coming up. This doesn’t change your schedule.` });
              }), '')}>
              Send my digest now
            </Button>
          </div>
        </div>
      )}
      <form className="grid gap-2 sm:grid-cols-[9rem_1fr_auto] sm:items-end" onSubmit={(e) => {
        e.preventDefault();
        run(() => saveDigest(type, url.trim()).then(() => { setUrl(''); return saveSchedule(sched); }), 'Saved.');
      }}>
        <div className="space-y-1">
          <Label>Send to</Label>
          <Select value={type} onValueChange={(v) => setType(v as 'slack' | 'webhook')}>
            <SelectTrigger aria-label="Channel type"><SelectValue /></SelectTrigger>
            <SelectContent><SelectItem value="slack">Slack</SelectItem><SelectItem value="webhook">Webhook (JSON)</SelectItem></SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <Label htmlFor="digest-url">{has ? 'Change URL' : type === 'slack' ? 'Slack incoming-webhook URL' : 'Webhook URL'}</Label>
          <Input id="digest-url" type="password" autoComplete="off" value={url} onChange={(e) => setUrl(e.target.value)}
            placeholder={type === 'slack' ? 'https://hooks.slack.com/services/…' : 'https://…'} />
        </div>
        <Button type="submit" className="rounded-full" disabled={busy || !url.trim()}>Save</Button>
      </form>
      <p className="text-xs text-muted-foreground">The URL is stored in the Brickwatch database and never shown again in full.</p>
      {msg && <Alert variant={msg.ok ? 'default' : 'destructive'}><AlertDescription>{msg.text}</AlertDescription></Alert>}
    </section>
  );
}

export function MyTagsSheet({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const tags = useTags();
  const { profile, saveTags } = useProfile();
  const [error, setError] = useState<string | null>(null);
  const [usageScope, setUsageScope] = useState<'workspace' | 'account'>('workspace');
  const followed = new Set(profile?.tags ?? []);
  const clouds = new Set(profile?.clouds ?? []);
  const share = (t: TagInfo) => (usageScope === 'account' ? t.accountUsageShare : t.usageShare);
  const heavy = (t: TagInfo) => (usageScope === 'account' ? t.accountIsInterest : t.isInterest);
  const toggleCloud = (c: string) => {
    const next = clouds.has(c) ? [...clouds].filter((x) => x !== c) : [...clouds, c];
    setError(null);
    saveTags([...followed], undefined, next.length === 3 ? [] : next).catch((e: Error) => setError(e.message));
  };
  const setGroup = (keys: string[], on: boolean) => {
    const next = on ? [...new Set([...followed, ...keys])] : [...followed].filter((x) => !keys.includes(x));
    setError(null);
    saveTags(next).catch((e: Error) => setError(e.message));
  };
  const toggle = (t: string) => {
    const next = followed.has(t) ? [...followed].filter((x) => x !== t) : [...followed, t];
    setError(null);
    saveTags(next).catch((e: Error) => setError(e.message));
  };
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="w-full sm:max-w-xl">
        <SheetHeader>
          <SheetTitle className="text-xl">My tags</SheetTitle>
          <SheetDescription>Follow the products and topics you care about. They shape <b>What’s new → My tags</b>, Ask’s answers about “me”, and your weekly digest. Changes save automatically.</SheetDescription>
        </SheetHeader>
        <ScrollArea className="h-[calc(100vh-8rem)] px-4">
          <div className="space-y-6 pb-10">
            {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
            <section className="space-y-2">
              <div>
                <h3 className="eyebrow">Clouds</h3>
                <p className="text-xs text-muted-foreground">Only show changes for these clouds. All means every cloud. Blog posts and previews aren’t cloud-specific, so they always show.</p>
              </div>
              <div className="flex flex-wrap gap-2">
                <Chip on={clouds.size === 0} onClick={() => { setError(null); saveTags([...followed], undefined, []).catch((e: Error) => setError(e.message)); }}
                  title="Every cloud (no cloud filter)">All</Chip>
                {CLOUD_OPTIONS.map(([c, l]) => <Chip key={c} on={clouds.has(c)} onClick={() => toggleCloud(c)}>{l}</Chip>)}
              </div>
            </section>
            {GROUPS.map((g) => (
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
                  {(() => {
                    const keys = tags.filter((t) => t.kind === g.kind).map((t) => t.tag);
                    const allOn = keys.length > 0 && keys.every((k) => followed.has(k));
                    return (
                      <Chip on={allOn} title={allOn ? `Unfollow all ${g.title.toLowerCase()}` : `Follow all ${g.title.toLowerCase()}`}
                        onClick={() => setGroup(keys, !allOn)}>All</Chip>
                    );
                  })()}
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
            ))}
            <div className="flex items-center gap-2">
              <Switch id="usage" checked={profile?.include_usage ?? false} onCheckedChange={(v) => { saveTags([...followed], v).catch((e: Error) => setError(e.message)); }} />
              <Label htmlFor="usage" className="font-normal">
                Also include products this workspace uses heavily
                {tags.some((t) => t.isInterest) ? <span className="text-muted-foreground"> (currently {tags.filter((t) => t.isInterest).map((t) => t.label).join(', ')})</span> : null}
              </Label>
            </div>
            <Separator />
            <DigestSettings />
          </div>
        </ScrollArea>
      </SheetContent>
    </Sheet>
  );
}
