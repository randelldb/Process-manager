import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { toast } from 'sonner';
import type { RouterInstructions } from '@pm/shared';
import { CodeEditor } from '@/components/code-editor';
import { ConfirmButton } from '@/components/confirm-button';
import { Markdown } from '@/components/markdown';
import { ErrorState, Page } from '@/components/page';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { api, errorText, validationText } from '@/lib/api';

export function RouterPage() {
  const qc = useQueryClient();
  const router = useQuery({
    queryKey: ['router'],
    queryFn: () => api.get<RouterInstructions>('/router'),
  });
  const [text, setText] = useState('');
  useEffect(() => {
    if (router.data) setText(router.data.instructions);
  }, [router.data]);

  const onSaved = (data: RouterInstructions, message: string) => {
    qc.setQueryData(['router'], data);
    toast.success(message);
  };
  const save = useMutation({
    mutationFn: () => api.put<RouterInstructions>('/router', { instructions: text }),
    onSuccess: (data) => onSaved(data, 'Router instructions saved'),
    onError: (err) => toast.error(validationText(err)),
  });
  const reset = useMutation({
    mutationFn: () => api.post<RouterInstructions>('/router/reset'),
    onSuccess: (data) => onSaved(data, 'Router instructions reset to the default'),
    onError: (err) => toast.error(errorText(err)),
  });

  const dirty = router.data ? text !== router.data.instructions : false;

  return (
    <Page
      title="Router"
      description="Decides which process handles an incoming e-mail."
      actions={
        router.data ? (
          <>
            <ConfirmButton
              title="Reset the router instructions?"
              description="Your instructions are replaced by the built-in default."
              confirmLabel="Reset"
              onConfirm={() => reset.mutateAsync()}
            >
              Reset to default
            </ConfirmButton>
            <Button disabled={!dirty || save.isPending} onClick={() => save.mutate()}>
              Save
            </Button>
          </>
        ) : null
      }
    >
      {router.isPending ? (
        <Skeleton className="h-96" />
      ) : router.isError ? (
        <ErrorState error={router.error} />
      ) : (
        <div className="flex flex-col gap-6">
          <Card>
            <CardHeader>
              <CardTitle>How an e-mail is handled</CardTitle>
            </CardHeader>
            <CardContent>
              <ol className="list-inside list-decimal space-y-1 text-sm text-muted-foreground">
                <li>
                  A mailbox (Settings → E-mail triggers) receives a new e-mail. Senders that are not
                  on the allowlist are rejected and never shown to the AI.
                </li>
                <li>
                  The router gets these instructions, the name and description of every enabled{' '}
                  <Link to="/processes" className="underline">
                    process
                  </Link>
                  , and the e-mail. It chooses one process or none.
                </li>
                <li>
                  A match starts a run of that process. No match: the e-mail waits in the{' '}
                  <Link to="/inbox" className="underline">
                    Inbox
                  </Link>{' '}
                  as <em>unrecognized</em>, with the router's reason.
                </li>
              </ol>
              <p className="mt-3 text-sm text-muted-foreground">
                Good process descriptions matter most: the router matches on them.
              </p>
            </CardContent>
          </Card>

          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-medium">Instructions</h2>
              {router.data.isDefault ? (
                <Badge variant="secondary">Default</Badge>
              ) : (
                <Badge variant="outline">Customised</Badge>
              )}
              {dirty ? <Badge variant="outline">Unsaved changes</Badge> : null}
              <span className="font-mono text-xs break-all text-muted-foreground">
                {router.data.path}
              </span>
            </div>
            <Tabs defaultValue="edit">
              <TabsList>
                <TabsTrigger value="edit">Edit</TabsTrigger>
                <TabsTrigger value="preview">Preview</TabsTrigger>
              </TabsList>
              <TabsContent value="edit">
                <CodeEditor language="markdown" value={text} onChange={setText} minHeight="420px" />
              </TabsContent>
              <TabsContent value="preview">
                <div className="rounded-lg border p-4">
                  <Markdown text={text} />
                </div>
              </TabsContent>
            </Tabs>
          </div>

          <Card>
            <CardHeader>
              <CardTitle>Fixed rules</CardTitle>
              <CardDescription>
                Always added after your instructions, so the router stays safe whatever you write
                above. These cannot be changed.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Markdown text={router.data.guardrails} />
            </CardContent>
          </Card>
        </div>
      )}
    </Page>
  );
}
