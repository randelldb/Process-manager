import { EmptyState, Page } from '@/components/page';

export function InboxPage() {
  return (
    <Page title="Inbox" description="Incoming e-mails and requests that need your attention.">
      <EmptyState title="Nothing here yet" />
    </Page>
  );
}
