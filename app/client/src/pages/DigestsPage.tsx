// Digests: the signed-in user's digest destinations (Slack or webhook), each with its own schedule, lookback and
// either "My tags" or its own tags. Edits are drafts until Save. Only the owner ever sees their destinations
// (the server scopes every route to the signed-in email), and URLs are shown masked.
// /digests#<id> scrolls to and highlights one destination (used by the "Change schedule" link in digests).
import { useCallback, useEffect, useState } from 'react';
import { useLocation } from 'react-router';
import {
  Alert, AlertDescription, Button, Checkbox, Empty, EmptyDescription, EmptyHeader, EmptyTitle, Input, Label,
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Skeleton, Switch,
} from '@databricks/appkit-ui/react';
import { BellRing, Hash, Plus, Send, Trash2, Webhook } from 'lucide-react';
import { api, asArray, fmtDateTime, useProfile, useTagLabel } from '../lib/brickwatch';
import { MyTagsSheet, TagPicker } from '../components/MyTagsSheet';
import { useTagsSheet } from '../components/MyTagsBar';

type Freq = 'off' | 'hourly' | 'daily' | 'weekly';
type Lookback = 'since_last' | '7' | '30' | '90';

type ActivityKind = 'workspace' | 'account' | 'terms';
interface Delivery { sent_at: string; trigger: string; status: string; recent_count: number; upcoming_count: number; activity_count?: number; detail: string | null }
interface Destination {
  id: string; name: string; channel_type: 'slack' | 'webhook'; channel_url_masked: string; enabled: boolean;
  digest_frequency: Freq; digest_hour: number; digest_weekday: number; digest_tz: string; digest_lookback: Lookback;
  use_my_tags: boolean; tags: string[]; clouds: string[]; include_usage: boolean;
  include_upcoming: boolean; upcoming_days: number; include_buttons: boolean; activity: ActivityKind[];
  updated_at: string; last_delivery: Delivery | null;
}
interface Draft extends Omit<Destination, 'id' | 'channel_url_masked' | 'updated_at' | 'last_delivery'> { channel_url: string }

const FREQ: [Freq, string][] = [['off', 'Off (send now only)'], ['hourly', 'Hourly'], ['daily', 'Daily'], ['weekly', 'Weekly']];
const LOOKBACK: [Lookback, string][] = [['since_last', 'Since the last digest'], ['7', 'Last 7 days'], ['30', 'Last 30 days'], ['90', 'Last 90 days']];
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const HOURS = Array.from({ length: 24 }, (_, h) => h);
const hourLabel = (h: number) => new Date(2000, 0, 1, h).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
const ACTIVITY: [ActivityKind, string, string][] = [
  ['workspace', 'Workspace previews', 'switched on or off in any workspace in the account'],
  ['account', 'Account settings & previews', 'changed in the account console (shown as setting keys)'],
  ['terms', 'Terms & consents', 'terms accepted, partner-powered AI and serverless opt-ins'],
];
const browserTz = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

const normalise = (d: Destination): Destination => ({
  ...d, tags: asArray(d.tags), clouds: asArray(d.clouds),
  enabled: String(d.enabled) === 'true', use_my_tags: String(d.use_my_tags) === 'true', include_usage: String(d.include_usage) === 'true',
  include_upcoming: String(d.include_upcoming) !== 'false', upcoming_days: Number(d.upcoming_days) || 90, include_buttons: String(d.include_buttons) !== 'false',
  activity: asArray(d.activity) as ActivityKind[],
  digest_hour: Number(d.digest_hour), digest_weekday: Number(d.digest_weekday),
});

const toDraft = (d: Destination | null, n: number): Draft => d
  ? { name: d.name, channel_type: d.channel_type, channel_url: '', enabled: d.enabled, digest_frequency: d.digest_frequency, digest_hour: d.digest_hour,
      digest_weekday: d.digest_weekday, digest_tz: d.digest_tz, digest_lookback: d.digest_lookback, use_my_tags: d.use_my_tags,
      tags: d.tags, clouds: d.clouds, include_usage: d.include_usage,
      include_upcoming: d.include_upcoming, upcoming_days: d.upcoming_days, include_buttons: d.include_buttons, activity: d.activity }
  : { name: n ? `Digest ${n + 1}` : 'My digest', channel_type: 'slack', channel_url: '', enabled: true, digest_frequency: 'weekly', digest_hour: 8,
      digest_weekday: 1, digest_tz: browserTz(), digest_lookback: 'since_last', use_my_tags: true, tags: [], clouds: [], include_usage: false,
      include_upcoming: true, upcoming_days: 90, include_buttons: true, activity: [] };

function scheduleSummary(d: Draft): string {
  if (!d.enabled) return 'Paused: nothing is sent on a schedule.';
  switch (d.digest_frequency) {
    case 'off': return 'No schedule: use “Send now” whenever you like.';
    case 'hourly': return 'Checked every hour; sent only when something new matches.';
    case 'daily': return `Every day at ${hourLabel(d.digest_hour)} (${d.digest_tz}), when something new matches.`;
    default: return `Every ${WEEKDAYS[d.digest_weekday - 1]} at ${hourLabel(d.digest_hour)} (${d.digest_tz}), when something new matches.`;
  }
}

function Field({ label, children, htmlFor }: { label: string; children: React.ReactNode; htmlFor?: string }) {
  return <div className="space-y-1"><Label htmlFor={htmlFor}>{label}</Label>{children}</div>;
}

function DestinationCard({ dest, index, highlighted, onSaved, onCancelNew }: {
  dest: Destination | null; index: number; highlighted: boolean;
  onSaved: (list: Destination[]) => void; onCancelNew?: () => void;
}) {
  const { profile } = useProfile();
  const tagLabel = useTagLabel();
  const [, openTags] = useTagsSheet();
  const initial = toDraft(dest, index);
  const [draft, setDraft] = useState<Draft>(initial);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const set = (patch: Partial<Draft>) => { setDraft((d) => ({ ...d, ...patch })); setMsg(null); };
  const isNew = !dest;
  const dirty = isNew || JSON.stringify(draft) !== JSON.stringify(initial);
  const myTags = profile?.tags ?? [];
  const effectiveTags = draft.use_my_tags ? myTags : draft.tags;
  const canSave = dirty && draft.name.trim() !== '' && (!isNew || draft.channel_url.trim() !== '');
  const id = dest?.id ?? 'new';

  const run = (fn: () => Promise<string | void>) => {
    setBusy(true);
    setMsg(null);
    fn().then((t) => t && setMsg({ ok: true, text: t }), (e: Error) => setMsg({ ok: false, text: e.message })).finally(() => setBusy(false));
  };
  const save = () => run(async () => {
    const body = { ...draft, name: draft.name.trim(), channel_url: draft.channel_url.trim() || undefined };
    const r = isNew
      ? await api<{ destinations: Destination[] }>('/api/me/destinations', { method: 'POST', body: JSON.stringify(body) })
      : await api<{ destinations: Destination[] }>(`/api/me/destinations/${dest.id}`, { method: 'PUT', body: JSON.stringify(body) });
    onSaved(r.destinations); // remounts this card with the saved values
  });

  return (
    <li id={id} className={`scroll-mt-24 rounded-xl border bg-card p-4 shadow-[0_1px_2px_rgba(27,49,57,.06),0_4px_14px_rgba(27,49,57,.05)] ${highlighted ? 'ring-2 ring-brand' : ''}`}>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (canSave) save(); }}>
        <div className="flex flex-wrap items-center gap-3">
          <span className="grid size-9 place-items-center rounded-full bg-brand-soft text-brand">
            {draft.channel_type === 'slack' ? <Hash className="size-4" /> : <Webhook className="size-4" />}
          </span>
          <Input aria-label="Destination name" value={draft.name} maxLength={60} onChange={(e) => set({ name: e.target.value })}
            className="h-9 max-w-xs rounded-full font-semibold" />
          {!isNew && <span className="font-mono text-xs text-muted-foreground">{dest.channel_url_masked}</span>}
          <span className="ml-auto flex items-center gap-2 text-sm">
            <Switch id={`${id}-enabled`} checked={draft.enabled} onCheckedChange={(v) => set({ enabled: v })} />
            <Label htmlFor={`${id}-enabled`} className="font-normal">{draft.enabled ? 'On' : 'Paused'}</Label>
          </span>
        </div>

        <div className="grid gap-3 sm:grid-cols-[10rem_1fr]">
          <Field label="Send to">
            <Select value={draft.channel_type} onValueChange={(v) => set({ channel_type: v as Draft['channel_type'] })}>
              <SelectTrigger aria-label="Channel type"><SelectValue /></SelectTrigger>
              <SelectContent><SelectItem value="slack">Slack</SelectItem><SelectItem value="webhook">Webhook (JSON)</SelectItem></SelectContent>
            </Select>
          </Field>
          <Field label={isNew ? (draft.channel_type === 'slack' ? 'Slack incoming-webhook URL' : 'Webhook URL') : 'Change URL (optional)'} htmlFor={`${id}-url`}>
            <Input id={`${id}-url`} type="password" autoComplete="off" value={draft.channel_url} onChange={(e) => set({ channel_url: e.target.value })}
              placeholder={isNew ? (draft.channel_type === 'slack' ? 'https://hooks.slack.com/services/…' : 'https://…') : 'Leave blank to keep the current URL'} />
          </Field>
        </div>

        <div className="grid gap-3 sm:grid-cols-4">
          <Field label="Schedule">
            <Select value={draft.digest_frequency} onValueChange={(v) => set({ digest_frequency: v as Freq })}>
              <SelectTrigger aria-label="Schedule"><SelectValue /></SelectTrigger>
              <SelectContent>{FREQ.map(([v, l]) => <SelectItem key={v} value={v}>{l}</SelectItem>)}</SelectContent>
            </Select>
          </Field>
          {draft.digest_frequency === 'weekly' && (
            <Field label="Day">
              <Select value={String(draft.digest_weekday)} onValueChange={(v) => set({ digest_weekday: Number(v) })}>
                <SelectTrigger aria-label="Day"><SelectValue /></SelectTrigger>
                <SelectContent>{WEEKDAYS.map((d, i) => <SelectItem key={d} value={String(i + 1)}>{d}</SelectItem>)}</SelectContent>
              </Select>
            </Field>
          )}
          {(draft.digest_frequency === 'daily' || draft.digest_frequency === 'weekly') && (
            <Field label="Time">
              <Select value={String(draft.digest_hour)} onValueChange={(v) => set({ digest_hour: Number(v) })}>
                <SelectTrigger aria-label="Time"><SelectValue /></SelectTrigger>
                <SelectContent>{HOURS.map((h) => <SelectItem key={h} value={String(h)}>{hourLabel(h)}</SelectItem>)}</SelectContent>
              </Select>
            </Field>
          )}
          <Field label="Include changes">
            <Select value={draft.digest_lookback} onValueChange={(v) => set({ digest_lookback: v as Lookback })}>
              <SelectTrigger aria-label="Lookback"><SelectValue /></SelectTrigger>
              <SelectContent>{LOOKBACK.map(([v, l]) => <SelectItem key={v} value={v}>{l}</SelectItem>)}</SelectContent>
            </Select>
          </Field>
        </div>
        <p className="text-xs text-muted-foreground">
          {scheduleSummary(draft)}{' '}
          {draft.digest_lookback === 'since_last' ? 'Each digest covers only what’s new since the previous one.' : 'Each digest repeats the whole period, so items can appear more than once.'}
          {draft.digest_tz !== browserTz() && (
            <> <button type="button" className="text-link underline-offset-2 hover:underline" onClick={() => set({ digest_tz: browserTz() })}>Use my time zone ({browserTz()})</button></>
          )}
        </p>

        <fieldset className="space-y-3">
          <legend className="eyebrow mb-1">Tags</legend>
          <div role="radiogroup" aria-label="Tags for this destination" className="inline-flex rounded-full border border-input bg-background p-0.5">
            {([[true, 'My tags'], [false, 'Custom tags']] as const).map(([v, l]) => (
              <button key={l} type="button" role="radio" aria-checked={draft.use_my_tags === v}
                onClick={() => set(v || draft.tags.length ? { use_my_tags: v } : { use_my_tags: v, tags: myTags, clouds: profile?.clouds ?? [], include_usage: profile?.include_usage ?? false })}
                className={`rounded-full px-3.5 py-1 text-[13px] font-medium ${draft.use_my_tags === v ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'}`}>{l}</button>
            ))}
          </div>
          {draft.use_my_tags ? (
            <div className="flex flex-wrap items-center gap-2 text-sm">
              {myTags.length ? myTags.slice(0, 10).map((t) => <span key={t} className="rounded-full bg-secondary px-2.5 py-0.5 text-[13px] font-medium">{tagLabel(t)}</span>)
                : <span className="text-muted-foreground">You don’t follow any tags yet.</span>}
              {myTags.length > 10 && <span className="text-muted-foreground">+{myTags.length - 10}</span>}
              <Button type="button" size="sm" variant="outline" className="rounded-full" onClick={() => openTags(true)}>Edit My tags</Button>
              <span className="basis-full text-xs text-muted-foreground">Follows My tags (and clouds), so changes there apply here straight away.</span>
            </div>
          ) : (
            <div className="rounded-xl border bg-background p-3">
              <TagPicker idPrefix={id} value={{ tags: draft.tags, clouds: draft.clouds, include_usage: draft.include_usage }} onChange={(v) => set(v)} />
            </div>
          )}
          {effectiveTags.length === 0 && (draft.activity.length
            ? <p className="text-xs text-muted-foreground">No tags selected: this destination only gets account activity.</p>
            : <p className="text-xs text-destructive">No tags selected: nothing will be sent until you pick some tags or activity below.</p>)}
        </fieldset>

        <fieldset className="space-y-2">
          <legend className="eyebrow mb-1">What to include</legend>
          <p className="text-xs text-muted-foreground">Recent changes for the tags above are always included.</p>
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="flex items-start gap-2 text-sm">
              <Checkbox checked={draft.include_upcoming} onCheckedChange={(v) => set({ include_upcoming: v === true })} className="mt-0.5" />
              <span className="flex-1"><b className="font-medium">🗓️ Coming up</b><br /><span className="text-xs text-muted-foreground">What’s coming for these tags, in the next</span>
                <Select value={String(draft.upcoming_days)} disabled={!draft.include_upcoming} onValueChange={(v) => set({ upcoming_days: Number(v) })}>
                  <SelectTrigger aria-label="Coming up window" className="mt-1 h-8 w-32"><SelectValue /></SelectTrigger>
                  <SelectContent>{[14, 30, 60, 90].map((n) => <SelectItem key={n} value={String(n)}>{n} days</SelectItem>)}</SelectContent>
                </Select>
              </span>
            </label>
            <label className="flex items-start gap-2 text-sm">
              <Checkbox checked={draft.include_buttons} onCheckedChange={(v) => set({ include_buttons: v === true })} className="mt-0.5" />
              <span><b className="font-medium">🔘 Buttons</b><br /><span className="text-xs text-muted-foreground">Open Brickwatch, Edit tags and Change schedule links</span></span>
            </label>
          </div>
          <div className="space-y-2 rounded-xl border bg-background p-3">
            <p className="text-sm"><b className="font-medium">🔎 Activity in this account</b> <span className="text-xs text-muted-foreground">(not filtered by tags; same period as the digest, on and off)</span></p>
            <div className="grid gap-2 sm:grid-cols-3">
              {ACTIVITY.map(([k, label, hint]) => (
                <label key={k} className="flex items-start gap-2 text-sm">
                  <Checkbox checked={draft.activity.includes(k)} className="mt-0.5"
                    onCheckedChange={(v) => set({ activity: v === true ? [...draft.activity, k] : draft.activity.filter((x) => x !== k) })} />
                  <span>{label}<br /><span className="text-xs text-muted-foreground">{hint}</span></span>
                </label>
              ))}
            </div>
            {draft.activity.length > 0 && <p className="text-xs text-muted-foreground">Shows who made each change: emails are visible to everyone in the channel.</p>}
          </div>
        </fieldset>

        {dest?.last_delivery && (
          <p className="text-xs text-muted-foreground">
            Last digest: {fmtDateTime(dest.last_delivery.sent_at)}{dest.last_delivery.trigger === 'now' ? ' (sent now)' : ''},{' '}
            {dest.last_delivery.status === 'sent' ? `${dest.last_delivery.recent_count} recent, ${dest.last_delivery.upcoming_count} coming up${dest.last_delivery.activity_count ? `, ${dest.last_delivery.activity_count} activity` : ''}` : `failed (${dest.last_delivery.detail ?? 'unknown error'})`}.
          </p>
        )}
        {msg && <Alert variant={msg.ok ? 'default' : 'destructive'}><AlertDescription>{msg.text}</AlertDescription></Alert>}

        <div className="flex flex-wrap items-center gap-2 border-t pt-3">
          <Button type="submit" className="rounded-full" disabled={busy || !canSave}>{isNew ? 'Add destination' : 'Save changes'}</Button>
          {isNew ? (
            onCancelNew && <Button type="button" variant="ghost" className="rounded-full" disabled={busy} onClick={onCancelNew}>Cancel</Button>
          ) : (
            <>
              {dirty && <Button type="button" variant="ghost" className="rounded-full" disabled={busy} onClick={() => setDraft(initial)}>Discard</Button>}
              {dirty && <span className="text-xs text-muted-foreground">Unsaved changes</span>}
              <span className="ml-auto flex flex-wrap gap-2">
                <Button type="button" size="sm" variant="outline" className="rounded-full" disabled={busy}
                  onClick={() => run(async () => { await api(`/api/me/destinations/${dest.id}/test`, { method: 'POST' }); return 'Test sent. Check your channel.'; })}>Send test</Button>
                <Button type="button" size="sm" className="rounded-full bg-brand text-brand-foreground hover:bg-brand/90" disabled={busy || dirty}
                  title={dirty ? 'Save your changes first' : undefined}
                  onClick={() => run(async () => {
                    const r = await api<{ recent: number; upcoming: number; activity: number; destinations: Destination[] }>(`/api/me/destinations/${dest.id}/send-now`, { method: 'POST' });
                    onSaved(r.destinations); // refreshes "Last digest"
                    const extra = [draft.include_upcoming ? `${r.upcoming} coming up` : '', draft.activity.length ? `${r.activity} activity` : ''].filter(Boolean);
                    return `Sent: ${r.recent} recent change${r.recent === 1 ? '' : 's'}${extra.length ? `, ${extra.join(', ')}` : ''}. This doesn’t change the schedule.`;
                  })}><Send className="size-3.5" /> Send now</Button>
                <Button type="button" size="sm" variant={confirmRemove ? 'destructive' : 'ghost'} className="rounded-full" disabled={busy}
                  onClick={() => (confirmRemove
                    ? run(async () => { onSaved((await api<{ destinations: Destination[] }>(`/api/me/destinations/${dest.id}`, { method: 'DELETE' })).destinations); })
                    : setConfirmRemove(true))}
                  onBlur={() => setConfirmRemove(false)}>
                  <Trash2 className="size-3.5" /> {confirmRemove ? 'Click again to remove' : 'Remove'}
                </Button>
              </span>
            </>
          )}
        </div>
      </form>
    </li>
  );
}

export function DigestsPage() {
  const [list, setList] = useState<Destination[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [tagsOpen, setTagsOpen] = useTagsSheet();
  const { hash } = useLocation();
  const target = hash.slice(1);

  const load = useCallback(() => {
    api<Destination[]>('/api/me/destinations').then((d) => { setList(d.map(normalise)); setError(null); }, (e: Error) => setError(e.message));
  }, []);
  useEffect(load, [load]);

  // Deep link: scroll to the destination in the URL hash once it's on the page.
  useEffect(() => {
    if (target && list) document.getElementById(target)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [target, list]);

  const saved = (d: Destination[]) => { setList(d.map(normalise)); setAdding(false); };
  const showNew = adding || (list !== null && list.length === 0);

  return (
    <div className="mx-auto max-w-4xl space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-2xl font-semibold tracking-tight">Digests</h2>
          <p className="text-sm text-muted-foreground">
            Get recent stage moves and what’s coming up for your tags in Slack or any webhook, on your own schedule. Only you can see your destinations, and URLs are stored securely and never shown in full.
          </p>
        </div>
        {list && list.length > 0 && !adding && (
          <Button className="rounded-full" onClick={() => setAdding(true)}><Plus className="size-4" /> Add destination</Button>
        )}
      </div>

      {error && <Alert variant="destructive"><AlertDescription>Couldn’t load your digests: {error}. <button type="button" className="underline" onClick={load}>Retry</button></AlertDescription></Alert>}
      {!list && !error && <div className="space-y-3">{[0, 1].map((i) => <Skeleton key={i} className="h-64 rounded-xl" />)}</div>}

      {list && list.length === 0 && (
        <Empty className="rounded-xl border bg-card">
          <EmptyHeader>
            <BellRing className="mx-auto size-6 text-brand" />
            <EmptyTitle>No digests yet</EmptyTitle>
            <EmptyDescription>Add a Slack incoming webhook (or any https webhook) below. You can add more later, e.g. a team channel with its own tags.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}

      <ul className="space-y-4">
        {list?.map((d, i) => (
          <DestinationCard key={`${d.id}-${d.updated_at}`} dest={d} index={i} highlighted={d.id === target} onSaved={saved} />
        ))}
        {showNew && <DestinationCard key="new" dest={null} index={list?.length ?? 0} highlighted={false} onSaved={saved}
          onCancelNew={list && list.length > 0 ? () => setAdding(false) : undefined} />}
      </ul>

      <MyTagsSheet open={tagsOpen} onOpenChange={setTagsOpen} />
    </div>
  );
}
