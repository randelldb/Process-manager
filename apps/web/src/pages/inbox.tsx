import { ActionRequired } from '@/components/action-required';
import { Page } from '@/components/page';

export function InboxPage() {
  return (
    <Page title="Inbox" description="Requests that need your attention and incoming e-mail.">
      <section>
        <h2 className="mb-2 text-sm font-medium">Action required</h2>
        <ActionRequired />
      </section>
    </Page>
  );
}
