// The fixed Subscriptions tab. Its saved page configuration (id `subscriptions`, hidden
// from the left panel and Settings → Pages) is rendered through PageView, so it gets the
// same grid/list/shorts layouts, filters, thumbnails and Customize header as Videos. The
// description, info/tools modal, carousel and no-subscriptions empty state stay here.
import { Info, Users } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { SUBSCRIPTIONS_PAGE_ID, subscriptionsPage } from '../../../src/shared/clientdefaults';
import { PageView } from '../components/feed/PageView';
import { SubsCarousel } from '../components/SubsCarousel';
import { SubscriptionsDownloadModal } from '../components/SubscriptionsDownloadModal';
import { Empty } from '../components/ui';
import { useApp } from '../state';
import { viewPath } from '../util';

export function SubscriptionsPage() {
  const { state } = useApp();
  const [toolsOpen, setToolsOpen] = useState(false);
  if (!state) return null;
  const subscriptions = state.subscriptions;
  const page = state.settings.pages.find((entry) => entry.id === SUBSCRIPTIONS_PAGE_ID) ?? subscriptionsPage();

  return (
    <>
      <PageView
        key={page.id}
        page={page}
        fresh
        description={<p>The newest content from the creators you follow, from every algorithm node you use.</p>}
        headerTools={
          <button
            type="button"
            className="ghost icon subscriptions-tools-info"
            aria-label="Subscription tools: recent URLs and auto uploader"
            title="Subscription tools"
            onClick={() => setToolsOpen(true)}
          >
            <Info size={18} />
          </button>
        }
        afterHeader={<SubsCarousel subscriptions={subscriptions} />}
        empty={
          <Empty icon={<Users size={42} />} title="No subscriptions yet">
            <p>
              Open any content or creator page and press Subscribe — or <Link to={viewPath('subscriptions-all')}>add subscriptions</Link> from the
              creators you know.
            </p>
          </Empty>
        }
      />
      {toolsOpen && <SubscriptionsDownloadModal onClose={() => setToolsOpen(false)} />}
    </>
  );
}
