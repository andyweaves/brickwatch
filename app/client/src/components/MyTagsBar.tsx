// The "My tags" bar (followed tags + Edit) shown on What's new and Ask Genie. The tag sheet's open state lives in
// the URL (?tags=edit), so links such as the digest's "Edit tags" button open it directly.
import { useSearchParams } from 'react-router';
import { Button } from '@databricks/appkit-ui/react';
import { SlidersHorizontal } from 'lucide-react';
import { useProfile, useTagLabel } from '../lib/brickwatch';
import { MyTagsSheet } from './MyTagsSheet';

/** Open/close the My tags sheet through the ?tags=edit search param. */
export function useTagsSheet(): [boolean, (open: boolean) => void] {
  const [params, setParams] = useSearchParams();
  const open = params.get('tags') === 'edit';
  const setOpen = (o: boolean) =>
    setParams((p) => {
      const next = new URLSearchParams(p);
      if (o) next.set('tags', 'edit');
      else next.delete('tags');
      return next;
    }, { replace: !o });
  return [open, setOpen];
}

export function MyTagsBar({ hint }: { hint?: string }) {
  const { profile, error, reload } = useProfile();
  const tagLabel = useTagLabel();
  const [open, setOpen] = useTagsSheet();
  const myTags = profile?.tags ?? [];
  return (
    <>
      <div className="flex flex-wrap items-center gap-2 rounded-xl border bg-card p-3">
        <span className="eyebrow mr-1">My tags</span>
        {error ? (
          <span className="text-sm text-destructive">Couldn’t load your tags. <button type="button" className="underline" onClick={reload}>Retry</button></span>
        ) : profile === null ? (
          <span className="text-sm text-muted-foreground">Loading…</span>
        ) : myTags.length === 0 ? (
          <span className="text-sm text-muted-foreground">None yet</span>
        ) : (
          myTags.slice(0, 8).map((t) => <span key={t} className="rounded-full bg-secondary px-2.5 py-0.5 text-[13px] font-medium">{tagLabel(t)}</span>)
        )}
        {myTags.length > 8 && <span className="text-sm text-muted-foreground">+{myTags.length - 8}</span>}
        {hint && <span className="basis-full text-xs text-muted-foreground sm:order-last">{hint}</span>}
        <Button size="sm" variant={myTags.length ? 'outline' : 'default'} className={`ml-auto rounded-full ${myTags.length ? '' : 'bg-brand text-brand-foreground hover:bg-brand/90'}`} onClick={() => setOpen(true)}>
          <SlidersHorizontal className="size-3.5" /> {myTags.length ? 'Edit' : 'Pick tags'}
        </Button>
      </div>
      <MyTagsSheet open={open} onOpenChange={setOpen} />
    </>
  );
}
