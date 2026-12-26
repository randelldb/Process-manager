import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Brain,
  ChevronRight,
  FileCode2,
  MessagesSquare,
  Plus,
  Send,
  Sparkles,
  Trash2,
  Workflow,
  Wrench,
} from 'lucide-react';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { toast } from 'sonner';
import type { AssistantChange, AssistantMessageView, AssistantSession } from '@pm/shared';
import { Markdown } from '@/components/markdown';
import { ErrorState } from '@/components/page';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Textarea } from '@/components/ui/textarea';
import { api, errorText } from '@/lib/api';
import { postStream } from '@/lib/sse';
import { cn, coarsePointer } from '@/lib/utils';

type Draft = {
  text: string;
  tools: AssistantMessageView['tools'];
  changes: AssistantChange[];
  error?: string;
};

export function AssistantPage() {
  const { sessionId } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const sessions = useQuery({
    queryKey: ['assistant', 'sessions'],
    queryFn: () => api.get<AssistantSession[]>('/assistant/sessions'),
  });
  const messages = useQuery({
    queryKey: ['assistant', 'messages', sessionId],
    queryFn: () => api.get<AssistantMessageView[]>(`/assistant/sessions/${sessionId}`),
    enabled: !!sessionId,
  });
  const [chatsOpen, setChatsOpen] = useState(false);
  const [input, setInput] = useState('');
  const [pending, setPending] = useState<{ user: string; draft: Draft } | null>(null);
  const bottom = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end' });
  }, [messages.data, pending]);

  async function send() {
    const text = input.trim();
    if (!text || pending) return;
    const id = sessionId ?? crypto.randomUUID();
    if (!sessionId) navigate(`/assistant/${id}`, { replace: true });
    setInput('');
    const draft: Draft = { text: '', tools: [], changes: [] };
    setPending({ user: text, draft: { ...draft } });
    const update = () =>
      setPending({
        user: text,
        draft: { ...draft, tools: [...draft.tools], changes: [...draft.changes] },
      });
    try {
      await postStream(`/assistant/sessions/${id}/messages`, { text }, (event, data) => {
        const d = data as Record<string, unknown>;
        if (event === 'text') draft.text += String(d.delta ?? '');
        else if (event === 'tool_call')
          draft.tools.push({
            toolCallId: String(d.toolCallId),
            name: String(d.toolName),
            args: d.args,
          });
        else if (event === 'tool_result') {
          const t = draft.tools.find((x) => x.toolCallId === d.toolCallId);
          if (t) t.result = d.result;
        } else if (event === 'change') {
          draft.changes.push(d.change as AssistantChange);
          const kind = (d.change as AssistantChange).kind;
          queryClient.invalidateQueries({
            queryKey: [kind === 'process' ? 'processes' : kind === 'script' ? 'scripts' : 'skills'],
          });
        } else if (event === 'error') draft.error = String(d.message);
        update();
      });
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      await queryClient.invalidateQueries({ queryKey: ['assistant'] });
      setPending(null);
    }
  }

  function onKey(e: KeyboardEvent<HTMLTextAreaElement>) {
    // Touch keyboards have no Shift+Enter, so there Enter adds a line and the button sends.
    if (e.key === 'Enter' && !e.shiftKey && !coarsePointer()) {
      e.preventDefault();
      void send();
    }
  }

  async function remove(id: string) {
    await api.delete(`/assistant/sessions/${id}`);
    await queryClient.invalidateQueries({ queryKey: ['assistant'] });
    if (id === sessionId) navigate('/assistant');
  }

  const list = messages.data ?? [];
  const chatList = (
    <ul className="flex-1 overflow-auto px-2 pb-2">
      {sessions.data?.map((s) => (
        <li key={s.id} className="group flex items-center">
          <Link
            to={`/assistant/${s.id}`}
            onClick={() => setChatsOpen(false)}
            className={cn(
              'min-w-0 flex-1 truncate rounded-md px-2 py-2.5 text-sm hover:bg-muted md:py-1.5',
              s.id === sessionId && 'bg-muted font-medium',
            )}
          >
            {s.title}
          </Link>
          <button
            className="p-2.5 text-muted-foreground group-hover:visible hover:text-foreground focus-visible:visible md:p-1 pointer-fine:invisible"
            aria-label="Delete chat"
            onClick={() => remove(s.id)}
          >
            <Trash2 className="size-3.5" />
          </button>
        </li>
      ))}
    </ul>
  );
  return (
    <div className="flex h-[calc(100dvh-3rem)]">
      <aside className="hidden w-60 shrink-0 flex-col border-r md:flex">
        <div className="p-3">
          <Button variant="outline" className="w-full" onClick={() => navigate('/assistant')}>
            <Plus className="size-4" /> New chat
          </Button>
        </div>
        {chatList}
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex shrink-0 items-center justify-between border-b px-2 py-1 md:hidden">
          <Dialog open={chatsOpen} onOpenChange={setChatsOpen}>
            <DialogTrigger asChild>
              <Button variant="ghost" size="sm">
                <MessagesSquare className="size-4" /> Chats
              </Button>
            </DialogTrigger>
            <DialogContent aria-describedby={undefined}>
              <DialogHeader>
                <DialogTitle>Chats</DialogTitle>
              </DialogHeader>
              {sessions.data?.length ? (
                chatList
              ) : (
                <p className="text-sm text-muted-foreground">No chats yet.</p>
              )}
            </DialogContent>
          </Dialog>
          <Button variant="ghost" size="sm" onClick={() => navigate('/assistant')}>
            <Plus className="size-4" /> New chat
          </Button>
        </div>
        <div className="flex-1 overflow-auto">
          <div className="mx-auto flex max-w-3xl flex-col gap-4 px-4 py-4 sm:px-6 sm:py-6">
            {!sessionId && !pending ? <Welcome onPick={setInput} /> : null}
            {messages.isError ? <ErrorState error={messages.error} /> : null}
            {list.map((m) =>
              m.role === 'user' ? (
                <UserBubble key={m.id} text={m.text} />
              ) : (
                <AssistantBubble key={m.id} draft={m} />
              ),
            )}
            {pending ? (
              <>
                <UserBubble text={pending.user} />
                <AssistantBubble draft={pending.draft} streaming />
              </>
            ) : null}
            <div ref={bottom} />
          </div>
        </div>
        <div className="border-t p-3 sm:p-4">
          <div className="mx-auto flex max-w-3xl gap-2">
            <Textarea
              rows={2}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={onKey}
              placeholder="Ask the assistant to create or change a skill, script or process…"
              className="max-h-40 resize-none"
              disabled={!!pending}
            />
            <Button
              onClick={() => void send()}
              disabled={!input.trim() || !!pending}
              aria-label="Send"
            >
              <Send className="size-4" />
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

function Welcome({ onPick }: { onPick: (t: string) => void }) {
  const examples = [
    'Create a skill that checks the licence and pricing of a software package.',
    'Set up a software approval process: research the software, write an assessment that I approve, then write the final result to a file.',
    'Remember: software approvals are handled by the IT department.',
  ];
  return (
    <div className="py-2 sm:py-8">
      <h1 className="text-xl font-semibold">Assistant</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        Builds skills, scripts and processes from a prompt, and remembers how this installation
        works. It cannot start runs or see secret values.
      </p>
      <div className="mt-6 flex flex-col gap-2">
        {examples.map((e) => (
          <button
            key={e}
            onClick={() => onPick(e)}
            className="rounded-lg border px-4 py-3 text-left text-sm hover:bg-muted/50"
          >
            {e}
          </button>
        ))}
      </div>
    </div>
  );
}

function UserBubble({ text }: { text: string }) {
  return (
    <div className="ml-auto max-w-[85%] whitespace-pre-wrap wrap-anywhere rounded-2xl bg-primary px-4 py-2 text-sm text-primary-foreground">
      {text}
    </div>
  );
}

const changeIcon = { skill: Sparkles, script: FileCode2, process: Workflow, memory: Brain };

function AssistantBubble({ draft, streaming }: { draft: Draft; streaming?: boolean }) {
  return (
    <div className="flex max-w-full flex-col sm:max-w-[95%] gap-2">
      {draft.tools.length ? <ToolCalls tools={draft.tools} /> : null}
      {draft.text ? (
        <Markdown text={draft.text} />
      ) : streaming ? (
        <p className="text-sm text-muted-foreground">Thinking…</p>
      ) : null}
      {draft.changes.length ? (
        <div className="flex flex-col gap-1.5">
          {draft.changes.map((c, i) => {
            const Icon = changeIcon[c.kind];
            const label = (
              <>
                <Icon className="size-4 shrink-0" />
                <span className="min-w-0 wrap-anywhere">
                  {c.action === 'created' ? 'Created' : 'Updated'} {c.kind}:{' '}
                  <strong>{c.label}</strong>
                </span>
                {c.link ? <ChevronRight className="ml-auto size-4 shrink-0" /> : null}
              </>
            );
            return c.link ? (
              <Link
                key={i}
                to={c.link}
                className="flex items-center gap-2 rounded-md border border-emerald-300 bg-emerald-50 px-3 py-2 text-sm hover:bg-emerald-100 dark:border-emerald-800 dark:bg-emerald-950/40"
              >
                {label}
              </Link>
            ) : (
              <div
                key={i}
                className="flex items-center gap-2 rounded-md border px-3 py-2 text-sm text-muted-foreground"
              >
                {label}
              </div>
            );
          })}
        </div>
      ) : null}
      {draft.error ? (
        <div className="rounded-md border border-destructive/40 bg-destructive/5 p-2 text-sm text-destructive">
          {draft.error}
        </div>
      ) : null}
    </div>
  );
}

function ToolCalls({ tools }: { tools: Draft['tools'] }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="text-xs text-muted-foreground">
      <button
        className="flex items-center gap-1 text-left hover:text-foreground"
        onClick={() => setOpen(!open)}
      >
        <ChevronRight
          className={cn('size-3.5 shrink-0 transition-transform', open && 'rotate-90')}
        />
        <Wrench className="size-3.5 shrink-0" /> {tools.map((t) => t.name).join(', ')}
      </button>
      {open ? (
        <div className="mt-2 flex flex-col gap-2">
          {tools.map((t) => (
            <div key={t.toolCallId} className="rounded-md border p-2">
              <p className="font-mono font-medium text-foreground">{t.name}</p>
              <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono">
                {JSON.stringify(t.args, null, 2)}
              </pre>
              {t.result !== undefined ? (
                <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words border-t pt-1 font-mono">
                  {JSON.stringify(t.result, null, 2)}
                </pre>
              ) : (
                <p className="mt-1">running…</p>
              )}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
