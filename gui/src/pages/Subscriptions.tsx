import { Info, Users } from 'lucide-react';
import { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import type { FeedResponse } from '../../../src/shared/clientapi';
import { api } from '../api';
import { Feed } from '../components/Feed';
import { SubsCarousel } from '../components/SubsCarousel';
import { SubscriptionsDownloadModal } from '../components/SubscriptionsDownloadModal';
import { Empty } from '../components/ui';
import { useApp } from '../state';
import { viewPath } from '../util';

export function SubscriptionsPage() {
  const { state } = useApp();
  const visit = useLocation().key;
  const [toolsOpen, setToolsOpen] = useState(false);
  if (!state) return null;
  const subscriptions = state.subscriptions;

  return (
    <div className="page">
      <div className="page-header">
        <div className="subscriptions-tools-heading">
          <h1>Subscriptions</h1>
          <div className="subscriptions-tools-description">
            <p>The newest content from the creators you follow, from every algorithm node you use.</p>
            <button
              type="button"
              className="ghost icon subscriptions-tools-info"
              aria-label="Subscription tools: recent URLs and auto uploader"
              title="Subscription tools"
              onClick={() => setToolsOpen(true)}
            >
              <Info size={18} />
            </button>
          </div>
        </div>
      </div>
      <SubsCarousel subscriptions={subscriptions} />
      {subscriptions.length === 0 ? (
        <Empty icon={<Users size={42} />} title="No subscriptions yet">
          <p>
            Open any content or creator page and press Subscribe — or <Link to={viewPath('subscriptions-all')}>add subscriptions</Link> from the creators you
            know.
          </p>
        </Empty>
      ) : (
        <Feed
          fresh
          deps={[subscriptions.map((s) => s.id).join(), visit]}
          load={(cursor) => api<FeedResponse>('/api/subscriptions/feed', { body: { cursor } })}
        />
      )}
      {toolsOpen && <SubscriptionsDownloadModal onClose={() => setToolsOpen(false)} />}
    </div>
  );
}
