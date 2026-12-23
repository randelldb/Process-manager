import { EmptyState, Page } from '@/components/page';

export function ScriptsPage() {
  return (
    <Page title="Scripts" description="Global and process-specific scripts the agent can run.">
      <EmptyState title="Nothing here yet" />
    </Page>
  );
}
