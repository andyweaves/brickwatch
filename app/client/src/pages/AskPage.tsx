// Genie chat over /api/ask (service principal + server-side "asked by").
// Trust surface: signed-in identity, execution identity disclosed, generated SQL per answer,
// live status, AI disclaimer, and explicit empty/error states.
import { useRef, useState } from 'react';
import {
  Alert, AlertDescription, AlertTitle, Badge, Button, Card, CardContent, CardDescription, CardHeader, CardTitle,
  Collapsible, CollapsibleContent, CollapsibleTrigger, Spinner, Textarea,
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from '@databricks/appkit-ui/react';
import type { GenieAttachmentResponse, GenieStatementResponse, GenieStreamEvent } from '@databricks/appkit-ui/react';
import { ChevronRight } from 'lucide-react';
import { useConfig } from '../lib/brickwatch';
import { Markdown } from '../components/Markdown';
import { MyTagsBar } from '../components/MyTagsBar';

interface Turn {
  id: string;
  question: string;
  status: string; // Genie status, e.g. ASKING_AI, EXECUTING_QUERY, COMPLETED
  text: string;
  attachments: GenieAttachmentResponse[];
  results: Record<string, GenieStatementResponse>;
  error?: string;
}

const SAMPLES = [
  'What are the latest previews I might be interested in?',
  'Which previews have been enabled in my workspaces recently and by whom?',
  'Has anyone accepted any change to ToS recently?',
  'Which AI features went GA in the last 30 days?',
  'What deprecations or breaking changes are coming up?',
];

const STATUS_LABEL: Record<string, string> = {
  SUBMITTED: 'Sending…', FILTERING_CONTEXT: 'Finding relevant data…', ASKING_AI: 'Thinking…',
  PENDING_WAREHOUSE: 'Waiting for the SQL warehouse…', EXECUTING_QUERY: 'Running the query…', COMPLETED: 'Done', FAILED: 'Failed',
};

async function* readSse(resp: Response): AsyncGenerator<GenieStreamEvent> {
  const reader = resp.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const data = block.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6)).join('\n');
      if (data) yield JSON.parse(data) as GenieStreamEvent;
    }
  }
}

function ResultTable({ result }: { result: GenieStatementResponse }) {
  const cols = result.manifest?.schema?.columns ?? [];
  const rows = result.result?.data_array ?? [];
  if (!rows.length) return <p className="text-sm text-muted-foreground">The query returned no rows.</p>;
  return (
    <div className="max-h-80 overflow-auto rounded border">
      <Table>
        <TableHeader><TableRow>{cols.map((c) => <TableHead key={c.name}>{c.name}</TableHead>)}</TableRow></TableHeader>
        <TableBody>
          {rows.slice(0, 50).map((r, i) => (
            <TableRow key={i}>
              {r.map((v, j) => (
                <TableCell key={j} className="max-w-xs truncate">
                  {typeof v === 'string' && v.startsWith('https://') ? <a href={v} target="_blank" rel="noreferrer" className="underline">link</a> : v ?? '—'}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {rows.length > 50 && <p className="p-2 text-xs text-muted-foreground">Showing 50 of {rows.length} rows.</p>}
    </div>
  );
}

function Answer({ turn }: { turn: Turn }) {
  const queries = turn.attachments.filter((a) => a.query?.query);
  const suggested = turn.attachments.flatMap((a) => a.suggestedQuestions ?? []);
  const done = turn.status === 'COMPLETED' || turn.status === 'FAILED' || !!turn.error;
  return (
    <div className="space-y-3">
      <div className="ml-auto w-fit max-w-[80%] rounded-2xl rounded-br-md bg-primary px-4 py-2 text-sm text-primary-foreground">{turn.question}</div>
      <Card className="rounded-2xl rounded-tl-md">
        <CardContent className="space-y-3 pt-4">
          {!done && <p className="flex items-center gap-2 text-sm text-muted-foreground"><Spinner className="size-4" />{STATUS_LABEL[turn.status] ?? 'Working…'}</p>}
          {turn.error && <Alert variant="destructive"><AlertTitle>Genie couldn’t answer</AlertTitle><AlertDescription>{turn.error}. Try rephrasing.</AlertDescription></Alert>}
          {turn.text && <Markdown text={turn.text} />}
          {queries.map((a) => (
            <div key={a.attachmentId} className="space-y-2">
              {a.query?.description && <p className="text-sm text-muted-foreground">{a.query.description}</p>}
              {a.attachmentId && turn.results[a.attachmentId] && <ResultTable result={turn.results[a.attachmentId]} />}
              <Collapsible>
                <CollapsibleTrigger className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
                  <ChevronRight className="size-3" /> Generated SQL{a.query?.title ? `: ${a.query.title}` : ''}
                </CollapsibleTrigger>
                <CollapsibleContent><pre className="mt-1 overflow-auto rounded bg-muted p-2 text-xs">{a.query?.query}</pre></CollapsibleContent>
              </Collapsible>
            </div>
          ))}
          {done && !turn.error && !turn.text && queries.length === 0 && <p className="text-sm text-muted-foreground">Genie didn’t return an answer. Try a more specific question.</p>}
          {done && !turn.error && (
            <p className="text-xs text-muted-foreground">AI-generated by Genie from Brickwatch data, which is itself AI-classified from public Databricks docs. Check the generated SQL and sources before relying on it.</p>
          )}
          {suggested.length > 0 && <p className="text-xs text-muted-foreground">Try next: {suggested.slice(0, 3).join(' · ')}</p>}
        </CardContent>
      </Card>
    </div>
  );
}

export function AskPage() {
  const { email, executesAs } = useConfig();
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const conversationId = useRef<string | undefined>(undefined);

  const update = (id: string, fn: (t: Turn) => Turn) => setTurns((ts) => ts.map((t) => (t.id === id ? fn(t) : t)));

  async function ask(question: string) {
    const q = question.trim();
    if (!q || busy) return;
    const id = crypto.randomUUID();
    setTurns((ts) => [...ts, { id, question: q, status: 'SUBMITTED', text: '', attachments: [], results: {} }]);
    setInput('');
    setBusy(true);
    try {
      const resp = await fetch('/api/ask', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: q, conversationId: conversationId.current }),
      });
      if (!resp.ok || !resp.body) throw new Error(`Request failed (${resp.status})`);
      for await (const ev of readSse(resp)) {
        if (ev.type === 'message_start') conversationId.current = ev.conversationId;
        else if (ev.type === 'status') update(id, (t) => ({ ...t, status: ev.status }));
        else if (ev.type === 'message_result') {
          const m = ev.message;
          const text = (m.attachments ?? []).map((a) => a.text?.content).filter(Boolean).join('\n\n');
          update(id, (t) => ({ ...t, status: m.status, text, attachments: m.attachments ?? [], error: m.error }));
        } else if (ev.type === 'query_result') update(id, (t) => ({ ...t, results: { ...t.results, [ev.attachmentId]: ev.data } }));
        else if (ev.type === 'error') update(id, (t) => ({ ...t, error: ev.error }));
      }
    } catch (e) {
      update(id, (t) => ({ ...t, error: e instanceof Error ? e.message : String(e) }));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <div>
        <h2 className="text-2xl font-semibold tracking-tight">Ask Genie</h2>
        <p className="text-sm text-muted-foreground">Ask about new and upcoming features, stage moves, review flags, preview changes across your workspaces, and terms accepted.</p>
      </div>
      <MyTagsBar hint="Genie uses these when you ask about “me”, e.g. “What are the latest previews I might be interested in?”" />
      <Card className="rounded-xl">
        <CardHeader>
          <CardTitle className="eyebrow">Powered by Genie</CardTitle>
          <CardDescription className="space-y-1">
            <span className="flex flex-wrap items-center gap-2">
              <Badge variant="secondary">{email ?? 'Signed in'}</Badge>
              <span className="text-xs">
                {executesAs === 'service_principal'
                  ? "Queries run as the Brickwatch app's service principal over Brickwatch's own tables. Your email is passed to Genie only to personalise answers."
                  : 'Queries run with your own permissions.'}
              </span>
            </span>
          </CardDescription>
        </CardHeader>
        {turns.length === 0 && (
          <CardContent className="flex flex-wrap gap-2">
            {SAMPLES.map((s) => <Button key={s} variant="outline" size="sm" className="h-auto whitespace-normal rounded-full py-1.5 text-left" onClick={() => void ask(s)}>{s}</Button>)}
          </CardContent>
        )}
      </Card>
      {turns.map((t) => <Answer key={t.id} turn={t} />)}
      <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); void ask(input); }}>
        <Textarea
          value={input} onChange={(e) => setInput(e.target.value)} placeholder="e.g. Which Unity Catalog features moved to Public Preview this quarter?"
          aria-label="Your question" className="min-h-12 rounded-xl bg-card"
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void ask(input); } }}
        />
        <div className="flex flex-col gap-2">
          <Button type="submit" className="rounded-full bg-brand text-brand-foreground hover:bg-brand/90" disabled={busy || !input.trim()}>{busy ? 'Asking…' : 'Ask'}</Button>
          {turns.length > 0 && <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => { setTurns([]); conversationId.current = undefined; }}>New chat</Button>}
        </div>
      </form>
    </div>
  );
}
