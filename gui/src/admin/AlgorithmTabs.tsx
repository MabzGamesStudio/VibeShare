import { useCallback, useEffect, useRef, useState } from 'react';
import type { CensoredSet, CensoredWordsChange, CensoredWordsPage } from '../../../src/shared/protocol';
import { formatSource, parseContentId, sourceFromUrl } from '../../../src/shared/sources';
import {
  CREATOR_KIND_LABELS,
  FORMAT_LABELS,
  FORMATS,
  RATING_LABELS,
  RATINGS,
  type CreatorKind,
  type Format,
  type Rating,
} from '../../../src/shared/taxonomy';
import { isAgeRatingTopic, legacyRatingOfTopics } from '../../../src/shared/age-rating';
import { AgeRatingPicker } from '../components/AgeRatingPicker';
import { ContentDataTab } from '../components/AboutContent';
import { Chips, CopyButton, Loading, Modal, Spinner, toggle } from '../components/ui';
import { ThumbPicker } from '../components/PublishFields';
import { useThumbnailSrc } from '../media';
import { formatDuration, splitList, timeAgo } from '../util';
import { isMobileViewport } from '../mobileViewport';
import { Groups, Topics } from './GroupsTopics';
import { ListControls, Pager, Sentinel, useConsoleList, type Paging } from './paging';
import { admin, message } from './api';
import { useToast } from './AdminApp';
import { Claims } from './ClaimsTab';
import { Peers } from './PeersTab';
import { ApiKeys, Sources } from './SourcesTabs';

interface Submission {
  id: string;
  contentId: string;
  accountId: string;
  verifiedCreator?: string;
  thumbnail?: string;
  createdAt: string;
  request: {
    title: string;
    description?: string;
    format?: Format;
    rating?: Rating;
    topics?: string[];
    tags?: string[];
    creator?: { name?: string; kind?: CreatorKind };
    providers?: string[];
  };
}

interface Suggestion {
  id: string;
  contentId: string;
  title?: string;
  kind: string;
  value: string;
  votes: { account: string; reason: string; timestamp?: number }[];
  createdAt: string;
}

/** Content a client suggested as related to a creator, for the operator to accept or delete. */
interface CreatorSuggestion {
  id: string;
  creatorId: string;
  creatorName?: string;
  contentId: string;
  contentRef: string;
  title?: string;
  message?: string;
  status: string;
  createdAt: string;
}

/** Account links proposed without the creator's key, for the operator to link or not. */
interface AccountLinkProposalView {
  id: string;
  creatorId: string;
  creatorName?: string;
  accounts: { platform: string; handle: string; url?: string }[];
  status: string;
  createdAt: string;
}

/** An icon a client suggested for a creator, for the operator to accept or delete. */
interface IconSuggestionView {
  id: string;
  creatorId: string;
  creatorName?: string;
  icon: string;
  status: string;
  createdAt: string;
}

/**
 * A node's preview image, fetched and decrypted by the browser rather than pointed
 * at directly: the node's thumbnail route only answers encrypted requests.
 */
function AdminThumb({
  src,
  variant = 'row',
  alt = '',
  title,
  lazy = false,
  onClick,
}: {
  src?: string;
  variant?: 'row' | 'large' | 'fill';
  alt?: string;
  title?: string;
  lazy?: boolean;
  onClick?: () => void;
}) {
  const media = useThumbnailSrc(src);
  const [failedSrc, setFailedSrc] = useState<string>();
  const failed = media.failed || (media.src !== undefined && failedSrc === media.src);
  if (!src) return null;
  if (variant === 'fill') {
    if (failed) return <span className="faint small">Preview unavailable</span>;
    if (!media.src) return <span className="faint small" aria-busy="true">Loading preview…</span>;
    return <img src={media.src} alt={alt} title={title} onClick={onClick} onError={() => setFailedSrc(media.src)} />;
  }
  if (variant === 'large') {
    if (failed) {
      return (
        <div className="admin-thumb-large" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: 120 }}>
          <span className="small faint">Preview unavailable</span>
        </div>
      );
    }
    if (!media.src) {
      return (
        <div className="admin-thumb-large" aria-busy="true" style={{ position: 'relative', overflow: 'hidden', minHeight: 120 }}>
          <span className="image-skeleton" />
        </div>
      );
    }
    return (
      <img
        src={media.src}
        alt={alt}
        title={title}
        className="admin-thumb-large"
        style={onClick ? { cursor: 'zoom-in' } : undefined}
        onClick={onClick}
        onError={() => setFailedSrc(media.src)}
      />
    );
  }
  if (failed || !media.src) {
    return <div className="admin-thumb empty" aria-busy={media.loading || undefined} title={failed ? 'Preview unavailable' : title} onClick={onClick} />;
  }
  return <img src={media.src} alt={alt} title={title} className="admin-thumb" loading={lazy ? 'lazy' : undefined} onClick={onClick} onError={() => setFailedSrc(media.src)} />;
}

function SubmissionCard({ submission, done }: { submission: Submission; done: () => void }) {
  const r = submission.request;
  const [title, setTitle] = useState(r.title);
  const [format, setFormat] = useState<Format>(r.format ?? 'other');
  const [rating, setRating] = useState<Rating>(r.rating ?? 'all');
  const [tags, setTags] = useState((r.tags ?? []).join(', '));
  const [topics, setTopics] = useState((r.topics ?? []).join(', '));
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);

  const act = async (action: 'accept' | 'reject') => {
    try {
      await admin(`/v1/admin/submissions/${submission.id}/${action}`, {
        body: action === 'accept' ? { title, format, rating, tags: splitList(tags), topics: splitList(topics), note } : { note },
      });
      done();
    } catch (e) {
      setError(message(e));
    }
  };

  return (
    <div className="card" style={{ display: 'grid', gridTemplateColumns: '200px 1fr', gap: 18 }}>
      <div className="preview-thumb">
        {submission.thumbnail ? <AdminThumb src={submission.thumbnail} variant="fill" /> : <span className="faint small">No thumbnail</span>}
      </div>
      <div className="form-stack" style={{ gap: 10 }}>
        <div className="row between">
          <input type="text" value={title} onChange={(e) => setTitle(e.target.value)} style={{ fontWeight: 600 }} />
        </div>
        <div className="small muted">
          {r.creator?.name ?? 'No creator name'} ({r.creator?.kind ?? 'unknown'}){' '}
          {submission.verifiedCreator ? <span className="badge ok">key verified</span> : <span className="badge">unverified</span>} ·{' '}
          {timeAgo(submission.createdAt)}
        </div>
        <div className="mono tiny faint">{submission.contentId}</div>
        {r.description && <p className="small">{r.description}</p>}
        <div className="form-grid">
          <label className="field">
            Format
            <select value={format} onChange={(e) => setFormat(e.target.value as Format)}>
              {FORMATS.map((f) => (
                <option key={f} value={f}>
                  {FORMAT_LABELS[f]}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            Rating
            <select value={rating} onChange={(e) => setRating(e.target.value as Rating)}>
              {RATINGS.map((x) => (
                <option key={x} value={x}>
                  {RATING_LABELS[x]}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            Topics
            <input type="text" value={topics} onChange={(e) => setTopics(e.target.value)} />
          </label>
          <label className="field">
            Tags
            <input type="text" value={tags} onChange={(e) => setTags(e.target.value)} />
          </label>
        </div>
        {r.providers?.length ? <div className="tiny faint">Hosted on {r.providers.length} provider(s)</div> : null}
        <input type="text" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note to the submitter (optional)" />
        {error && <div className="banner danger small">{error}</div>}
        <div className="row">
          <button className="primary" onClick={() => act('accept')}>
            List it
          </button>
          <button onClick={() => act('reject')}>Reject</button>
          <a className="link small" href={`/v1/content/${encodeURIComponent(submission.contentId)}`} target="_blank" rel="noreferrer">
            raw
          </a>
        </div>
      </div>
    </div>
  );
}

function Review({ section }: { section: 'submissions' | 'suggestions' | 'creators' | 'icons' | 'links' }) {
  const [submissions, setSubmissions] = useState<Submission[] | null>(null);
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [creatorIdeas, setCreatorIdeas] = useState<CreatorSuggestion[]>([]);
  const [accountLinks, setAccountLinks] = useState<AccountLinkProposalView[]>([]);
  const [icons, setIcons] = useState<IconSuggestionView[]>([]);
  const [toast, show] = useToast();
  const load = useCallback(() => {
    admin<{ submissions: Submission[] }>('/v1/admin/submissions').then((r) => setSubmissions(r.submissions)).catch((e) => show(message(e)));
    admin<{ suggestions: Suggestion[] }>('/v1/admin/suggestions').then((r) => setSuggestions(r.suggestions)).catch(() => undefined);
    admin<{ suggestions: CreatorSuggestion[] }>('/v1/admin/creator-suggestions')
      .then((r) => setCreatorIdeas(r.suggestions))
      .catch(() => undefined);
    admin<{ suggestions: IconSuggestionView[] }>('/v1/admin/creator-icons')
      .then((r) => setIcons(r.suggestions))
      .catch(() => undefined);
    admin<{ proposals: AccountLinkProposalView[] }>('/v1/admin/account-links')
      .then((r) => setAccountLinks(r.proposals))
      .catch(() => undefined);
  }, [show]);
  useEffect(load, [load]);

  return (
    <div className="form-stack">
      {toast && <div className="banner info small">{toast}</div>}
      {section === 'submissions' && (<>
      <h2>Submissions</h2>
      {!submissions ? (
        <Loading />
      ) : submissions.length === 0 ? (
        <p className="muted small">Nothing waiting.</p>
      ) : (
        submissions.map((submission) => <SubmissionCard key={submission.id} submission={submission} done={load} />)
      )}
      </>
      )}
      {section === 'suggestions' && (<>
      <h2 style={{ marginTop: 20 }}>Suggestions</h2>
      {suggestions.length === 0 ? (
        <p className="muted small">Nothing waiting.</p>
      ) : (
        <div className="card" style={{ padding: 0 }}>
          <table className="table">
            <tbody>
              {suggestions.map((s) => (
                <tr key={s.id}>
                  <td>
                    <strong>
                      {s.kind}: {s.value}
                    </strong>{' '}
                    on {s.title ?? s.contentId}
                    {s.votes.map((vote, i) => (
                      <div key={i} className="small muted">
                        “{vote.reason}”{vote.timestamp !== undefined && <span className="badge">at {formatDuration(vote.timestamp)}</span>}
                      </div>
                    ))}
                  </td>
                  <td className="small">{s.votes.length} agree</td>
                  <td>
                    <div className="row">
                      <button
                        className="small primary"
                        onClick={async () => {
                          await admin(`/v1/admin/suggestions/${s.id}/accept`, { body: {} }).catch((e) => show(message(e)));
                          load();
                        }}
                      >
                        {s.kind === 'report' ? 'Block content' : 'Accept'}
                      </button>
                      <button
                        className="small"
                        onClick={async () => {
                          await admin(`/v1/admin/suggestions/${s.id}/reject`, { body: {} }).catch((e) => show(message(e)));
                          load();
                        }}
                      >
                        Reject
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      </>
      )}
      {section === 'creators' && (<>
      <h2 style={{ marginTop: 20 }}>Content for creators</h2>
      {creatorIdeas.length === 0 ? (
        <p className="muted small">Nothing waiting.</p>
      ) : (
        <div className="card" style={{ padding: 0 }}>
          <table className="table">
            <tbody>
              {creatorIdeas.map((s) => (
                <tr key={s.id}>
                  <td>
                    <strong>{s.creatorName ?? s.creatorId}</strong> ← <code>{s.contentRef}</code>
                    {s.title ? ` (${s.title})` : ''}
                    {s.message && <div className="small muted">“{s.message}”</div>}
                  </td>
                  <td>
                    <div className="row">
                      <button
                        className="small primary"
                        onClick={async () => {
                          await admin(`/v1/admin/creator-suggestions/${s.id}/accept`, { body: {} }).catch((e) => show(message(e)));
                          load();
                        }}
                      >
                        Accept
                      </button>
                      <button
                        className="small danger"
                        onClick={async () => {
                          await admin(`/v1/admin/creator-suggestions/${s.id}/delete`, { body: {} }).catch((e) => show(message(e)));
                          load();
                        }}
                      >
                        Delete
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      </>
      )}
      {section === 'icons' && (<>
      <h2 style={{ marginTop: 20 }}>Creator icons</h2>
      {icons.length === 0 ? (
        <p className="muted small">Nothing waiting.</p>
      ) : (
        <div className="card" style={{ padding: 0 }}>
          <table className="table">
            <tbody>
              {icons.map((s) => (
                <tr key={s.id}>
                  <td>
                    <img src={s.icon} alt="" style={{ width: 32, height: 32, borderRadius: 6, verticalAlign: 'middle', marginRight: 8 }} />
                    <strong>{s.creatorName ?? s.creatorId}</strong>
                  </td>
                  <td>
                    <div className="row">
                      <button
                        className="small primary"
                        onClick={async () => {
                          await admin(`/v1/admin/creator-icons/${s.id}/accept`, { body: {} }).catch((e) => show(message(e)));
                          load();
                        }}
                      >
                        Use it
                      </button>
                      <button
                        className="small danger"
                        onClick={async () => {
                          await admin(`/v1/admin/creator-icons/${s.id}/delete`, { body: {} }).catch((e) => show(message(e)));
                          load();
                        }}
                      >
                        Delete
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      </>
      )}
      {section === 'links' && (<>
      <h2 style={{ marginTop: 20 }}>Account links without the creator key</h2>
      {accountLinks.length === 0 ? (
        <p className="muted small">Nothing waiting.</p>
      ) : (
        <div className="card" style={{ padding: 0 }}>
          <table className="table">
            <tbody>
              {accountLinks.map((p) => (
                <tr key={p.id}>
                  <td>
                    <strong>{p.creatorName ?? p.creatorId}</strong>
                    <div className="small muted">
                      {p.accounts.map((a) => a.url || `${a.platform}:${a.handle}`).join(' · ')}
                    </div>
                  </td>
                  <td>
                    <div className="row">
                      <button
                        className="small primary"
                        onClick={async () => {
                          await admin(`/v1/admin/account-links/${p.id}/accept`, { body: {} }).catch((e) => show(message(e)));
                          load();
                        }}
                      >
                        Link them
                      </button>
                      <button
                        className="small danger"
                        onClick={async () => {
                          await admin(`/v1/admin/account-links/${p.id}/delete`, { body: {} }).catch((e) => show(message(e)));
                          load();
                        }}
                      >
                        Delete
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      </>
      )}
    </div>
  );
}

interface Entry {
  id: string;
  sources: string[];
  status: 'listed' | 'blocked' | 'pending';
  origin?: 'operator' | 'submission' | 'crawler' | 'report' | 'peer';
  adapter?: string;
  pageUrl?: string;
  reason?: string;
  title: string;
  description?: string;
  format: Format;
  rating: Rating;
  topics: string[];
  tags: string[];
  language?: string;
  creatorId?: string;
  link?: string;
  providers?: string[];
  likes: number;
  dislikes: number;
  updatedAt: string;
  addedAt?: string;
  publishedAt?: string;
  /** ISO time this listing is deleted unless refreshed; absent = indefinite. */
  expiresAt?: string;
  durationSeconds?: number;
  notes?: { kind: string; value: string; reason: string; timestamp?: number }[];
  /** Preview image: a /v1/thumbnails/… path on this node, or a remote image. */
  thumbnail?: string;
  /** Platform numbers clients claimed (views, likes, comments…). */
  platformStats?: Record<string, number>;
  /** Free-form content data: short string pairs. */
  data?: Record<string, string>;
}

/** Where an entry was found, in operator words (kept separate from its status). */
function originLabel(entry: Entry): string {
  switch (entry.origin) {
    case 'crawler':
      return `crawler${entry.adapter ? ` (${entry.adapter})` : ''}`;
    case 'submission':
      return 'user upload';
    case 'report':
      return 'user suggestion';
    case 'peer':
      return 'peer node';
    case 'operator':
      return 'the operator';
    default:
      return 'unknown';
  }
}

/** The age-rating reason note of an entry, when one is tagged. */
function ratingReasonOf(entry: { notes?: { kind: string; value: string; reason: string }[] }): { value: string; reason: string } | null {
  return entry.notes?.find((note) => note.kind === 'rating') ?? null;
}

/** A timestamp first, then how long ago it was (2 weeks ago, 5 mins ago). */
function stampWithAgo(value?: string): string {
  if (!value) return '—';
  return `${new Date(value).toLocaleString()} (${timeAgo(value) || 'just now'})`;
}

/** The correction items "Correct the metadata" covers: what one correction touches. */
const CORRECT_ITEMS: { id: string; label: string }[] = [
  { id: 'title', label: 'Correct the title' },
  { id: 'description', label: 'Correct the content description' },
  { id: 'topics', label: 'Correct the topics' },
  { id: 'thumbnail', label: 'Correct the thumbnail' },
  { id: 'data', label: 'Correct the content data' },
  { id: 'format', label: 'Correct the format' },
  { id: 'rating', label: 'Correct the age rating' },
  { id: 'creator', label: 'Add the creator' },
  { id: 'published', label: 'Add the publish time' },
  { id: 'tag', label: 'Add a tag' },
];

/**
 * Correcting one thing about a catalog entry: the correction item to apply, and why
 * (optional — the reason is kept as a note on the entry). Each item saves through the
 * ordinary content edit; the content-data pairs save through their own route as they
 * are edited.
 */
function CorrectModal({ entry, onClose, onChanged }: { entry: Entry; onClose: () => void; onChanged?: () => void }) {
  const [item, setItem] = useState('title');
  const [reason, setReason] = useState('');
  const [title, setTitle] = useState(entry.title ?? '');
  const [description, setDescription] = useState(entry.description ?? '');
  const [topics, setTopics] = useState<string[]>(entry.topics ?? []);
  const topicSuggestions = useTopicSuggestions();
  const [thumbnail, setThumbnail] = useState<string | undefined>(undefined);
  // The entry's own preview is decrypted for display; the canonical value stays
  // `entry.thumbnail` until the operator picks a replacement.
  const existingThumb = useThumbnailSrc(thumbnail ? undefined : entry.thumbnail);
  const [format, setFormat] = useState<Format>(entry.format);
  const [ratingTopics, setRatingTopics] = useState<string[]>(entry.topics ?? []);
  const [creator, setCreator] = useState(entry.creatorId ?? '');
  const [published, setPublished] = useState(entry.publishedAt ? new Date(entry.publishedAt).toISOString().slice(0, 16) : '');
  const [tag, setTag] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, show] = useToast();

  const ready =
    (item !== 'title' || Boolean(title.trim())) &&
    (item !== 'tag' || Boolean(tag.trim())) &&
    (item !== 'thumbnail' || Boolean(thumbnail)) &&
    (item !== 'published' || Boolean(published));

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const patch: Partial<Entry> & { id: string; thumbnail?: string | boolean } = { id: entry.id };
      const notes = [...(entry.notes ?? [])];
      if (reason.trim()) notes.push({ kind: 'correction', value: item, reason: reason.trim() });
      switch (item) {
        case 'title':
          patch.title = title.trim();
          break;
        case 'description':
          // Empty clears the description (a missing field keeps it).
          patch.description = description.trim();
          break;
        case 'topics':
          patch.topics = topics.map((topic) => topic.trim()).filter(Boolean);
          break;
        case 'thumbnail':
          patch.thumbnail = thumbnail;
          break;
        case 'format':
          patch.format = format;
          break;
        case 'rating':
          // The age ratings are topics; the legacy rating is the strongest of them.
          patch.topics = ratingTopics;
          patch.rating = legacyRatingOfTopics(ratingTopics);
          break;
        case 'creator':
          patch.creatorId = creator.trim();
          break;
        case 'published':
          patch.publishedAt = new Date(published).toISOString();
          break;
        case 'tag':
          notes.push({ kind: 'tag', value: tag.trim(), reason: reason.trim() || 'tagged by the operator' });
          break;
        case 'data':
          break; // the pairs table below saves itself
      }
      patch.notes = notes;
      await admin('/v1/admin/content', { method: 'PUT', body: patch });
      show('Corrected.');
      onChanged?.();
      onClose();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Correct the metadata"
      onClose={onClose}
      wide
      actions={
        <button className="primary" disabled={busy || !ready} onClick={() => void save()}>
          {busy ? <Spinner /> : 'Save correction'}
        </button>
      }
    >
      <div className="form-stack">
        <label className="field">
          What
          <select value={item} onChange={(e) => setItem(e.target.value)}>
            {CORRECT_ITEMS.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        {item === 'title' && (
          <label className="field">
            Title
            <input type="text" value={title} onChange={(e) => setTitle(e.target.value)} />
          </label>
        )}
        {item === 'description' && (
          <label className="field">
            Content description
            <textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={4} placeholder="Empty removes the description" />
          </label>
        )}
        {item === 'topics' && (
          <div className="field">
            Topics
            <TopicsEditor topics={topics} onChange={setTopics} suggestions={topicSuggestions} />
          </div>
        )}
        {item === 'thumbnail' && (
          <ThumbPicker
            value={thumbnail ?? existingThumb.src}
            onChange={setThumbnail}
            preview={
              thumbnail || existingThumb.src
                ? undefined
                : existingThumb.loading
                  ? <span className="faint small" aria-busy="true">Loading preview…</span>
                  : existingThumb.failed
                    ? <span className="faint small">Preview unavailable</span>
                    : undefined
            }
          />
        )}
        {item === 'data' && (
          <div className="field">
            Content data
            <ContentDataTab
              data={entry.data}
              onSave={async (next) => {
                await admin(`/v1/admin/content/${encodeURIComponent(entry.id)}/data`, { body: { data: next } });
                onChanged?.();
              }}
            />
            <span className="hint">Pairs save as they are edited.</span>
          </div>
        )}
        {item === 'format' && (
          <label className="field">
            Format
            <select value={format} onChange={(e) => setFormat(e.target.value as Format)}>
              {FORMATS.map((f) => (
                <option key={f} value={f}>
                  {FORMAT_LABELS[f]}
                </option>
              ))}
            </select>
          </label>
        )}
        {item === 'rating' && (
          <div className="field">
            <span>Age rating</span>
            <AgeRatingPicker topics={ratingTopics} onChange={setRatingTopics} />
          </div>
        )}
        {item === 'creator' && (
          <label className="field">
            Creator <span className="hint">A key id, `name:…` or a link id — empty removes it</span>
            <input type="text" className="mono" value={creator} onChange={(e) => setCreator(e.target.value)} />
          </label>
        )}
        {item === 'published' && (
          <label className="field">
            Published
            <input type="datetime-local" value={published} onChange={(e) => setPublished(e.target.value)} />
          </label>
        )}
        {item === 'tag' && (
          <label className="field">
            Tag
            <input type="text" value={tag} onChange={(e) => setTag(e.target.value)} placeholder="e.g. jump-scares" />
          </label>
        )}
        <label className="field">
          Why <span className="hint">(optional)</span>
          <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} placeholder="Describe what in the content shows this." />
        </label>
        {error && <div className="banner danger small">{error}</div>}
      </div>
    </Modal>
  );
}

/** The topics this node already knows, offered as suggestions (a topic's id is its name's hash). */
function useTopicSuggestions(): string[] {
  const [names, setNames] = useState<string[]>([]);
  useEffect(() => {
    admin<{ topics: { name: string }[] }>('/v1/admin/topics')
      .then((r) => setNames(r.topics.map((topic) => topic.name)))
      .catch(() => undefined);
  }, []);
  return names;
}

/**
 * The topics editor, the way the client's page customization does it: every topic is a
 * chip the operator clicks to remove, a typed name adds exactly that topic — the id is
 * the hash of its name, never a near-match — and the node's own topics are offered as
 * un-highlighted suggestions to click in.
 */
function TopicsEditor({
  topics,
  onChange,
  suggestions,
}: {
  topics: string[];
  onChange: (topics: string[]) => void;
  suggestions: string[];
}) {
  const [draft, setDraft] = useState('');
  const add = (name: string) => {
    const topic = name.trim();
    if (!topic) return;
    // Exact add: the typed name is the topic itself ("thing" never becomes "thingaweek").
    if (!topics.some((one) => one.toLowerCase() === topic.toLowerCase())) onChange([...topics, topic]);
    setDraft('');
  };
  // Suggestions stay a nudge, not a wall: five at a time.
  const offered = [...topics, ...suggestions.filter((one) => !topics.some((topic) => topic.toLowerCase() === one.toLowerCase())).slice(0, 5)];
  return (
    <div className="form-stack" style={{ gap: 8 }}>
      <Chips options={offered} selected={topics} onToggle={(topic) => onChange(toggle(topics, topic))} />
      <div className="row" style={{ gap: 6 }}>
        <input
          type="text"
          value={draft}
          placeholder="Add a topic"
          aria-label="New topic"
          style={{ flex: 1 }}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') add(draft);
          }}
        />
        <button type="button" className="small" disabled={!draft.trim()} onClick={() => add(draft)}>
          Add
        </button>
      </div>
    </div>
  );
}

/**
 * The topics of one catalog entry: the topics editor row. The age-rating topic is not
 * edited here — the age-rating picker owns it — but it is kept in step whenever the
 * rest of the topics are edited (the content edit keeps the topic ids matching the
 * names).
 */
function TopicsWarnings({
  topics,
  notes,
  onChange,
  suggestions,
}: {
  topics: string[];
  notes: NonNullable<Entry['notes']>;
  onChange: (topics: string[], notes: NonNullable<Entry['notes']>) => void;
  suggestions: string[];
}) {
  const isRating = (topic: string) => isAgeRatingTopic(topic);

  return (
    <div className="form-stack">
      <label className="field">
        Topics
        <TopicsEditor
          topics={topics.filter((topic) => !isRating(topic))}
          onChange={(next) => onChange([...next, ...topics.filter(isRating)], notes)}
          suggestions={suggestions.filter((topic) => !isRating(topic))}
        />
      </label>
    </div>
  );
}

/**
 * The content image full screen: the picture fills the width or the height, whichever
 * fits, on a plain dark backdrop. Any click or Escape puts it away.
 */
function PreviewOverlay({ src, onClose }: { src: string; onClose: () => void }) {
  const media = useThumbnailSrc(src);
  const [failedSrc, setFailedSrc] = useState<string>();
  const failed = media.failed || (media.src !== undefined && failedSrc === media.src);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="preview-overlay" onClick={onClose}>
      {failed ? (
        <span className="small" style={{ color: 'rgba(255, 255, 255, 0.75)' }}>
          Preview unavailable
        </span>
      ) : media.src ? (
        <img src={media.src} alt="" onError={() => setFailedSrc(media.src)} />
      ) : (
        <span className="image-skeleton" aria-busy="true" />
      )}
    </div>
  );
}

/** Everything the node knows about one entry, opened by clicking it in the catalog. */
function EntryDetails({
  entry,
  onClose,
  onEdit,
  onChanged,
}: {
  entry: Entry;
  onClose: () => void;
  onEdit: () => void;
  onChanged?: () => void;
}) {
  const fullId = [entry.id, ...entry.sources].join('~');
  const [toast, show] = useToast();
  const [correcting, setCorrecting] = useState(false);
  const [preview, setPreview] = useState(false);
  return (
    <>
      {preview && entry.thumbnail && <PreviewOverlay src={entry.thumbnail} onClose={() => setPreview(false)} />}
      {correcting && <CorrectModal entry={entry} onClose={() => setCorrecting(false)} onChanged={onChanged} />}
    <Modal
      title="Content details"
      onClose={onClose}
      wide
      actions={
        <div className="row between" style={{ width: '100%' }}>
          <div className="row">
            <button onClick={onClose}>Close</button>
            <button className="primary" onClick={onEdit}>
              Edit
            </button>
            <button onClick={() => setCorrecting(true)}>Correct the metadata</button>
          </div>
          <div className="row">
            {entry.status === 'listed' ? (
              <button
                className="danger"
                onClick={async () => {
                  const reason = window.prompt('Reason (shown to clients)', 'Blocked by the operator');
                  if (reason === null) return;
                  await admin(`/v1/admin/content/${encodeURIComponent(entry.id)}/block`, { body: { reason } }).catch((e) => show(message(e)));
                  onChanged?.();
                  onClose();
                }}
              >
                Block
              </button>
            ) : (
              <button
                onClick={async () => {
                  await admin('/v1/admin/content', { method: 'PUT', body: { id: entry.id, status: 'listed' } }).catch((e) => show(message(e)));
                  onChanged?.();
                  onClose();
                }}
              >
                List
              </button>
            )}
            <button
              className="danger"
              title="Forget it: clients see it as unknown"
              onClick={async () => {
                await admin(`/v1/admin/content/${encodeURIComponent(entry.id)}`, { method: 'DELETE' }).catch((e) => show(message(e)));
                onChanged?.();
                onClose();
              }}
            >
              Forget
            </button>
          </div>
        </div>
      }
    >
      <div className="form-stack">
        {entry.thumbnail && (
          <AdminThumb
            src={entry.thumbnail}
            variant="large"
            alt="Preview image"
            title="Open full screen"
            onClick={() => setPreview(true)}
          />
        )}
        <div>
          <h3>{entry.title}</h3>
          <div className="mono tiny faint">{fullId}</div>
        </div>
        <dl className="kv">
          <dt>Status</dt>
          <dd>
            <span className={`badge ${entry.status === 'listed' ? 'ok' : entry.status === 'pending' ? 'warn' : 'danger'}`}>{entry.status}</span>
            {entry.reason && <div className="tiny" style={{ color: 'var(--danger)' }}>{entry.reason}</div>}
          </dd>
          <dt>Found via</dt>
          <dd>{originLabel(entry)}</dd>
          <dt>Format</dt>
          <dd>
            {FORMAT_LABELS[entry.format]}
            {entry.durationSeconds ? ` · ${formatDuration(entry.durationSeconds)}` : ''}
            {entry.language ? ` · ${entry.language}` : ''}
          </dd>
          <dt>Age rating</dt>
          <dd>
            <span className="badge">{RATING_LABELS[entry.rating]}</span>
            {(() => {
              const reason = ratingReasonOf(entry);
              return reason ? <span className="badge">{reason.value === 'other' ? reason.reason : reason.value}</span> : null;
            })()}
          </dd>
          <dt>Topics</dt>
          <dd>{entry.topics?.length ? entry.topics.join(', ') : '—'}</dd>
          <dt>Creator</dt>
          <dd className="mono tiny">{entry.creatorId ?? '—'}</dd>
          <dt>Published</dt>
          <dd>{stampWithAgo(entry.publishedAt)}</dd>
          <dt>Votes</dt>
          <dd>
            👍 {entry.likes} · 👎 {entry.dislikes}
          </dd>
          <dt>Platform numbers</dt>
          <dd>
            {entry.platformStats && Object.keys(entry.platformStats).length
              ? Object.entries(entry.platformStats)
                  .map(([key, value]) => `${key} ${value}`)
                  .join(' · ')
              : 'None reported'}
          </dd>
          <dt>Content id</dt>
          <dd className="mono tiny">{entry.sources.length ? entry.sources.join(' · ') : 'No fallback sources'}</dd>
          {entry.pageUrl && (
            <>
              <dt>Page</dt>
              <dd>
                <a className="link" href={entry.pageUrl} target="_blank" rel="noreferrer">
                  {entry.pageUrl}
                </a>
              </dd>
            </>
          )}
          <dt>Added</dt>
          <dd>
            {stampWithAgo(entry.addedAt)}
            {entry.updatedAt ? ` · updated ${stampWithAgo(entry.updatedAt)}` : ''}
          </dd>
        </dl>
        {entry.description && <p className="small">{entry.description}</p>}
        <div style={{ marginBottom: 24, paddingBottom: 8 }}>
          <h3 style={{ marginBottom: 8 }}>Content data</h3>
          <ContentDataTab
            data={entry.data}
            onSave={async (next) => {
              await admin(`/v1/admin/content/${encodeURIComponent(entry.id)}/data`, { body: { data: next } }).catch((e) => show(message(e)));
              onChanged?.();
            }}
          />
        </div>
      </div>
    </Modal>
    </>
  );
}
const blankEntry = (): Partial<Entry> => ({ id: '', title: '', format: 'video', rating: 'all', topics: [], tags: [], status: 'listed' });

function EntryEditor({ entry, onClose, onSaved }: { entry: Partial<Entry>; onClose: () => void; onSaved: () => void }) {
  const [draft, setDraft] = useState(entry);
  const topicSuggestions = useTopicSuggestions();
  const [idText, setIdText] = useState(entry.id ? [entry.id, ...(entry.sources ?? [])].join('~') : '');
  const [error, setError] = useState<string | null>(null);
  const resolvedId = (() => {
    const text = idText.trim();
    if (parseContentId(text)) return text;
    const source = sourceFromUrl(text);
    return source ? formatSource(source) : '';
  })();

  const save = async () => {
    try {
      await admin('/v1/admin/content', {
        method: 'PUT',
        // The preview image is shown here but never edited back: the thumbnail field
        // only accepts data: URLs (set it with Add content or a suggestion).
        body: {
          ...draft,
          previousId: entry.id,
          id: resolvedId,
          // An empty string clears the lifetime (indefinite); undefined keeps it.
          expiresAt: draft.expiresAt ? draft.expiresAt : '',
          sources: undefined,
          likes: undefined,
          dislikes: undefined,
          updatedAt: undefined,
          thumbnail: undefined,
          // Tags are no longer tracked (topics replaced them): never write the legacy
          // fold again, it would drag stale tags back into the topics.
          tags: undefined,
        },
      });
      onSaved();
    } catch (e) {
      setError(message(e));
    }
  };

  return (
    <Modal
      title={entry.id ? 'Edit entry' : 'Add content'}
      onClose={onClose}
      wide
      actions={
        <button className="primary" onClick={save} disabled={!resolvedId || !draft.title}>
          Save
        </button>
      }
    >
      <div className="form-stack">
        <label className="field">
          Content id or link
          <input type="text" className="mono" value={idText} onChange={(e) => setIdText(e.target.value)} placeholder="vs1… or https://youtube.com/watch?v=…" />
          {resolvedId && resolvedId !== idText.trim() && <span className="hint">Id: {resolvedId}</span>}
          {entry.id && <span className="hint">Changing this moves the listing to a new id; clients that saved the old id keep their own copy.</span>}
        </label>
        {entry.thumbnail && <AdminThumb src={entry.thumbnail} variant="large" alt="Preview image" />}
        <label className="field">
          Title
          <input type="text" value={draft.title ?? ''} onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
        </label>
        <label className="field">
          Description
          <textarea value={draft.description ?? ''} onChange={(e) => setDraft({ ...draft, description: e.target.value })} rows={3} />
        </label>
        <div className="form-grid">
          <label className="field">
            Status
            <select value={draft.status} onChange={(e) => setDraft({ ...draft, status: e.target.value as Entry['status'] })}>
              <option value="listed">Listed (whitelist)</option>
              <option value="blocked">Blocked (blacklist)</option>
            </select>
          </label>
          <label className="field">
            Format
            <select value={draft.format} onChange={(e) => setDraft({ ...draft, format: e.target.value as Format })}>
              {FORMATS.map((f) => (
                <option key={f} value={f}>
                  {FORMAT_LABELS[f]}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            Language
            <input type="text" value={draft.language ?? ''} onChange={(e) => setDraft({ ...draft, language: e.target.value || undefined })} />
          </label>
        </div>
        <div className="field">
          <span>Age rating</span>
          {/* The rating is one of the topics (age-rating-…); the legacy rating field is
              derived from it so filtering and older clients keep working. */}
          <AgeRatingPicker
            topics={draft.topics ?? []}
            onChange={(topics) => setDraft({ ...draft, topics, rating: legacyRatingOfTopics(topics) })}
          />
        </div>
        <TopicsWarnings
          topics={draft.topics ?? []}
          notes={draft.notes ?? []}
          onChange={(topics, notes) => setDraft({ ...draft, topics, notes })}
          suggestions={topicSuggestions}
        />
        <label className="field">
          Creator id
          <input type="text" value={draft.creatorId ?? ''} onChange={(e) => setDraft({ ...draft, creatorId: e.target.value || undefined })} />
        </label>
        <div className="form-grid">
          <label className="field">
            Duration (seconds)
            <input
              type="number"
              min={0}
              value={draft.durationSeconds ?? ''}
              onChange={(e) => setDraft({ ...draft, durationSeconds: e.target.value ? Number(e.target.value) : undefined })}
            />
          </label>
          <label className="field">
            Published
            <input
              type="date"
              value={(draft.publishedAt ?? '').slice(0, 10)}
              onChange={(e) => setDraft({ ...draft, publishedAt: e.target.value ? new Date(e.target.value).toISOString() : undefined })}
            />
          </label>
          <label className="field">
            Lifetime
            <select
              value={draft.expiresAt ? 'expires' : 'indefinite'}
              onChange={(e) => setDraft({ ...draft, expiresAt: e.target.value === 'expires' ? new Date(Date.now() + 30 * 86400_000).toISOString() : undefined })}
            >
              <option value="indefinite">Indefinite</option>
              <option value="expires">Expires on</option>
            </select>
            {draft.expiresAt && (
              <input
                type="date"
                value={draft.expiresAt.slice(0, 10)}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    expiresAt: e.target.value ? new Date(`${e.target.value}T23:59:59.000Z`).toISOString() : undefined,
                  })
                }
              />
            )}
            <span className="hint">
              {draft.adapter === 'youtube' && draft.origin === 'crawler'
                ? 'YouTube API listings are deleted after 30 days unless refreshed by the crawler.'
                : 'When the date passes, the listing is removed. Leave indefinite to keep it.'}
            </span>
          </label>
        </div>
        <label className="field">
          Link (where the content lives outside VibeShare)
          <input type="text" className="mono" value={draft.link ?? ''} onChange={(e) => setDraft({ ...draft, link: e.target.value || undefined })} placeholder="yt:… or url:…" />
        </label>
        <label className="field">
          Page URL
          <input type="url" value={draft.pageUrl ?? ''} onChange={(e) => setDraft({ ...draft, pageUrl: e.target.value || undefined })} />
        </label>
        <label className="field">
          Providers <span className="hint">Node references, comma separated</span>
          <input type="text" defaultValue={(draft.providers ?? []).join(', ')} onBlur={(e) => setDraft({ ...draft, providers: splitList(e.target.value) })} />
        </label>
        <div className="field">
          <span>Platform metrics</span>
          {Object.entries(draft.platformStats ?? {}).map(([name, value]) => (
            <div key={name} className="row" style={{ gap: 6, flexWrap: 'nowrap', marginBottom: 6 }}>
              <input type="text" value={name} disabled style={{ opacity: 0.7 }} />
              <input
                type="number"
                value={value}
                onChange={(e) => setDraft({ ...draft, platformStats: { ...(draft.platformStats ?? {}), [name]: Number(e.target.value) } })}
              />
              <button
                className="small danger"
                aria-label="Remove"
                onClick={() => {
                  const { [name]: _gone, ...rest } = draft.platformStats ?? {};
                  setDraft({ ...draft, platformStats: rest });
                }}
              >
                ×
              </button>
            </div>
          ))}
          <button
            className="small"
            style={{ marginTop: 8 }}
            onClick={() => {
              const name = window.prompt('Metric name (views, likes, comments…)');
              if (name?.trim()) setDraft({ ...draft, platformStats: { ...(draft.platformStats ?? {}), [name.trim()]: 0 } });
            }}
          >
            + Add metric
          </button>
        </div>
        {draft.status === 'blocked' && (
          <label className="field">
            Reason shown to clients
            <input type="text" value={draft.reason ?? ''} onChange={(e) => setDraft({ ...draft, reason: e.target.value })} />
          </label>
        )}
        {error && <div className="banner danger small">{error}</div>}
      </div>
    </Modal>
  );
}


function Catalog() {
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [items, setItems] = useState<Entry[] | null>(null);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [loading, setLoading] = useState(false);
  const [editing, setEditing] = useState<Partial<Entry> | null>(null);
  const [details, setDetails] = useState<Entry | null>(null);
  const [provider, setProvider] = useState('');
  const [toast, show] = useToast();
  const { prefs, save: savePaging } = useConsoleList('catalog');

  const fetchAt = useCallback(
    async (at: number, append: boolean) => {
      setLoading(true);
      try {
        const result = await admin<{ items: Entry[]; total?: number }>(
          `/v1/admin/content?q=${encodeURIComponent(q)}&status=${status}&limit=${prefs.perPage}&cursor=${at}`
        );
        setItems((list) => (append ? [...(list ?? []), ...result.items] : result.items));
        setTotal(result.total ?? 0);
      } catch (e) {
        show(message(e));
      } finally {
        setLoading(false);
      }
    },
    [q, status, prefs.perPage, show]
  );
  useEffect(() => {
    setPage(0);
    void fetchAt(0, false);
  }, [fetchAt]);
  const load = useCallback(() => void fetchAt(0, false), [fetchAt]);

  return (
    <div className="form-stack">
      {toast && <div className="banner info small">{toast}</div>}
      <div className="card form-stack">
        <h3>Import from a provider</h3>
        <p className="small muted">Queues everything a provider hosts for review. Nothing is listed until you accept it.</p>
        <div className="row">
          <input type="text" value={provider} onChange={(e) => setProvider(e.target.value)} placeholder="vs:provider:vk1…@https://… or URL" style={{ flex: 1 }} />
          <button
            disabled={!provider.trim()}
            onClick={async () => {
              try {
                const result = await admin<{ queued: number; skipped: number }>('/v1/admin/import', { body: { provider: provider.trim() } });
                show(`Queued ${result.queued} for review (${result.skipped} already known)`);
              } catch (e) {
                show(message(e));
              }
            }}
          >
            Import
          </button>
        </div>
      </div>
      <div className="row">
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search titles or ids" style={{ flex: 1 }} />
        <select value={status} onChange={(e) => setStatus(e.target.value)} style={{ width: 'auto' }}>
          <option value="">All</option>
          <option value="listed">Listed</option>
          <option value="pending">Found by the crawler, waiting for review</option>
          <option value="blocked">Blocked</option>
        </select>
        {status === 'pending' && items && items.length > 0 && (
          <button
            onClick={async () => {
              await admin('/v1/admin/content/bulk', { body: { ids: items.map((entry) => entry.id), status: 'listed' } }).catch((e) => show(message(e)));
              load();
            }}
          >
            List all {items.length}
          </button>
        )}
        <ListControls prefs={prefs} save={savePaging} />
        <button className="primary" onClick={() => setEditing(blankEntry())}>
          Add content
        </button>
      </div>
      {items && prefs.paging === 'pages' && (
        <Pager
          page={page}
          perPage={prefs.perPage}
          total={total}
          loading={loading}
          go={(next) => {
            setPage(next);
            void fetchAt(next * prefs.perPage, false);
          }}
        />
      )}
      <p className="hint">Ids that are not here are reported to clients as “unknown”.</p>
      {!items ? (
        <Loading />
      ) : (
        <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
          <table className="table">
            <tbody>
              {(items ?? []).map((entry) => (
                <tr key={entry.id}>
                  <td style={{ cursor: 'pointer' }} title="Open details" onClick={() => setDetails(entry)}>
                    {entry.thumbnail ? <AdminThumb src={entry.thumbnail} lazy /> : <div className="admin-thumb empty" title="No preview image" />}
                  </td>
                  <td
                    style={{ cursor: 'pointer', width: '100%', maxWidth: 420, overflow: 'hidden' }}
                    title="Open details"
                    onClick={() => setDetails(entry)}
                  >
                    <strong className="ellipsis" style={{ display: 'block' }} title={entry.title}>
                      {entry.title}
                    </strong>
                    <div className="mono tiny faint ellipsis" title={entry.id}>
                      {entry.id}
                    </div>
                    {entry.expiresAt && (
                      <div className="tiny faint">expires {new Date(entry.expiresAt).toLocaleDateString()}</div>
                    )}
                  </td>
                  <td className="small" style={{ whiteSpace: 'nowrap' }}>
                    {FORMAT_LABELS[entry.format]}
                  </td>
                  <td className="small" style={{ whiteSpace: 'nowrap', minWidth: 110 }}>
                    <div className="row" style={{ gap: 6, alignItems: 'center' }}>
                      <span>👍</span>
                      <span>{entry.likes}</span>
                    </div>
                    <div className="row" style={{ gap: 6, alignItems: 'center' }}>
                      <span>👎</span>
                      <span>{entry.dislikes}</span>
                    </div>
                  </td>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    <button className="small" onClick={() => setEditing(entry)}>
                      Edit
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {items && prefs.paging === 'lazy' && (
        <>
          <Sentinel onMore={() => !loading && void fetchAt(items.length, true)} done={items.length >= total} />
          {items.length < total && <p className="hint">Scroll for more ({items.length} of {total})</p>}
        </>
      )}
      {items && prefs.paging === 'pages' && (
        <Pager
          page={page}
          perPage={prefs.perPage}
          total={total}
          loading={loading}
          go={(next) => {
            setPage(next);
            void fetchAt(next * prefs.perPage, false);
          }}
        />
      )}
      {details && (
        <EntryDetails
          entry={details}
          onChanged={load}
          onClose={() => setDetails(null)}
          onEdit={() => {
            setEditing(details);
            setDetails(null);
          }}
        />
      )}
      {editing && (
        <EntryEditor
          entry={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            load();
          }}
        />
      )}
    </div>
  );
}

function SupportOptionsField({ value, onChange }: { value: { type: string; value: string; label?: string }[]; onChange: (supports: { type: string; value: string; label?: string }[]) => void }) {
  const [text, setText] = useState(() => (value ?? []).map((sp) => [sp.type, sp.value, sp.label].filter(Boolean).join(' ')).join('\n'));
  // Parse on blur so typing is never interrupted by round-tripping through the model.
  const commit = () => {
    const supports = text
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        // Format: type:value or type value [label]
        const colonMatch = line.match(/^(bitcoin|lightning|eth|xmr|url):(.+)$/i);
        if (colonMatch) {
          return { type: colonMatch[1].toLowerCase(), value: colonMatch[2].trim() };
        }
        const parts = line.split(/\s+/);
        const type = parts[0] ?? '';
        const val = parts[1] ?? '';
        const label = parts.slice(2).join(' ') || undefined;
        return { type: type.toLowerCase(), value: val, ...(label ? { label } : {}) };
      })
      .filter((sp) => sp.type && sp.value);
    onChange(supports);
  };
  return (
    <label className="field">
      Support options <span className="hint">One per line: bitcoin:addr, lightning:addr, eth:addr, monero:addr, or url:https://… (or &quot;type value label&quot;)</span>
      <textarea
        rows={3}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        placeholder={'bitcoin:bc1q…\nlightning:user@domain\nurl:https://shop.example'}
      />
    </label>
  );
}

interface Creator {
  id: string;
  name: string;
  kind: CreatorKind;
  description?: string;
  keys?: string[];
  links?: string[];
  icon?: string;
  accounts?: { platform: string; handle: string; url?: string }[];
  supports?: { type: string; value: string; label?: string }[];
  status: 'listed' | 'blocked';
  addedAt?: string;
}

function Creators() {
  const [q, setQ] = useState('');
  const [creators, setCreators] = useState<Creator[] | null>(null);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [loading, setLoading] = useState(false);
  const [editing, setEditing] = useState<Partial<Creator> | null>(null);
  const [toast, show] = useToast();
  const { prefs, save: savePaging } = useConsoleList('creators');

  const fetchAt = useCallback(
    async (at: number, append: boolean) => {
      setLoading(true);
      try {
        const result = await admin<{ creators: Creator[]; total?: number }>(
          `/v1/admin/creators?q=${encodeURIComponent(q)}&limit=${prefs.perPage}&cursor=${at}`
        );
        setCreators((list) => (append ? [...(list ?? []), ...result.creators] : result.creators));
        setTotal(result.total ?? 0);
      } catch (e) {
        show(message(e));
      } finally {
        setLoading(false);
      }
    },
    [q, prefs.perPage, show]
  );
  useEffect(() => {
    setPage(0);
    void fetchAt(0, false);
  }, [fetchAt]);
  const load = useCallback(() => void fetchAt(0, false), [fetchAt]);

  return (
    <div className="form-stack">
      {toast && <div className="banner info small">{toast}</div>}
      <div className="row between">
        <p className="small muted">People, companies and groups. Creators with a key id (vk1…) are proven by signatures; blocking a creator hides all their content.</p>
        <div className="row">
          <ListControls prefs={prefs} save={savePaging} />
          <button className="primary" onClick={() => setEditing({ id: '', name: '', kind: 'person', status: 'listed' })}>
            Add creator
          </button>
        </div>
      </div>
      <div className="row">
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search names or ids" style={{ flex: 1 }} />
      </div>
      {creators && prefs.paging === 'pages' && (
        <Pager
          page={page}
          perPage={prefs.perPage}
          total={total}
          loading={loading}
          go={(next) => {
            setPage(next);
            void fetchAt(next * prefs.perPage, false);
          }}
        />
      )}
      {!creators ? (
        <Loading />
      ) : (
        <div className="card" style={{ padding: 0 }}>
          <table className="table">
            <tbody>
              {creators.map((c) => (
                <tr key={c.id} style={{ cursor: 'pointer' }} title="Open details" onClick={() => setEditing(c)}>
                  <td>
                    <strong>{c.name}</strong>
                    <div className="mono tiny faint">{c.id}</div>
                  </td>
                  <td className="small">{CREATOR_KIND_LABELS[c.kind]}</td>
                  <td>
                    <span className={`badge ${c.status === 'listed' ? 'ok' : 'danger'}`}>{c.status}</span>
                  </td>
                  <td>
                    <button className="small" onClick={() => setEditing(c)}>
                      Edit
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {creators && prefs.paging === 'lazy' && (
        <>
          <Sentinel onMore={() => !loading && void fetchAt(creators.length, true)} done={creators.length >= total} />
          {creators.length < total && <p className="hint">Scroll for more ({creators.length} of {total})</p>}
        </>
      )}
      {creators && prefs.paging === 'pages' && (
        <Pager
          page={page}
          perPage={prefs.perPage}
          total={total}
          loading={loading}
          go={(next) => {
            setPage(next);
            void fetchAt(next * prefs.perPage, false);
          }}
        />
      )}
      {editing && (
        <Modal
          title={editing.id ? 'Edit creator' : 'Add creator'}
          onClose={() => setEditing(null)}
          actions={
            <button
              className="primary"
              disabled={!editing.id || !editing.name}
              onClick={async () => {
                try {
                  await admin('/v1/admin/creators', { method: 'PUT', body: editing });
                  setEditing(null);
                  load();
                } catch (e) {
                  show(message(e));
                }
              }}
            >
              Save
            </button>
          }
        >
          <div className="form-stack">
            {editing.addedAt && <div className="hint">Added {new Date(editing.addedAt).toLocaleString()}</div>}
            <label className="field">
              Id <span className="hint">A key id (vk1…) or any name like name:my-studio</span>
              <input type="text" className="mono" value={editing.id ?? ''} onChange={(e) => setEditing({ ...editing, id: e.target.value })} />
            </label>
            <label className="field">
              Name
              <input type="text" value={editing.name ?? ''} onChange={(e) => setEditing({ ...editing, name: e.target.value })} />
            </label>
            <div className="form-grid">
              <label className="field">
                Status
                <select value={editing.status} onChange={(e) => setEditing({ ...editing, status: e.target.value as Creator['status'] })}>
                  <option value="listed">Listed</option>
                  <option value="blocked">Blocked</option>
                </select>
              </label>
            </div>
            <label className="field">
              Description
              <textarea value={editing.description ?? ''} onChange={(e) => setEditing({ ...editing, description: e.target.value })} rows={3} />
            </label>
            <label className="field">
              Keys <span className="hint">One per line: the key ids (vk1…) whose signatures prove this creator</span>
              <textarea
                className="mono"
                rows={2}
                value={(editing.keys ?? []).join('\n')}
                onChange={(e) => {
                  const keys = e.target.value.split('\n').map((line) => line.trim()).filter(Boolean);
                  setEditing({ ...editing, keys });
                }}
              />
            </label>
            <label className="field">
              Links <span className="hint">One per line: links to the creator's own pages</span>
              <textarea
                rows={2}
                value={(editing.links ?? []).join('\n')}
                onChange={(e) => {
                  const links = e.target.value.split('\n').map((line) => line.trim()).filter(Boolean);
                  setEditing({ ...editing, links });
                }}
              />
            </label>
            <label className="field">
              Icon <span className="hint">A small picture of the creator: a data: URL of an image up to 200 kB</span>
              <input type="text" className="mono" value={editing.icon ?? ''} onChange={(e) => setEditing({ ...editing, icon: e.target.value })} />
              {editing.icon && (
                <img src={editing.icon} alt="" style={{ width: 40, height: 40, objectFit: 'cover', borderRadius: 6, marginTop: 6 }} />
              )}
            </label>
            <label className="field">
              Linked accounts <span className="hint">One per line: platform handle [url] — e.g. yt @channel https://youtube.com/@channel</span>
              <textarea
                rows={3}
                value={(editing.accounts ?? []).map((a) => [a.platform, a.handle, a.url].filter(Boolean).join(' ')).join('\n')}
                onChange={(e) => {
                  const accounts = e.target.value
                    .split('\n')
                    .map((line) => line.trim())
                    .filter(Boolean)
                    .map((line) => {
                      const [platform, handle, url] = line.split(/\s+/);
                      return { platform, handle, ...(url ? { url } : {}) };
                    });
                  setEditing({ ...editing, accounts });
                }}
              />
            </label>
            <SupportOptionsField
              value={editing.supports ?? []}
              onChange={(supports) => setEditing({ ...editing, supports })}
            />
          </div>
        </Modal>
      )}
    </div>
  );
}

interface CrawlerStatus {
  enabled: boolean;
  userAgent: string;
  autoList: boolean;
  searchPlatforms: boolean;
  adapters: {
    id: string;
    label: string;
    description: string;
    enabled: boolean;
    blocked: boolean;
    targets: number;
    search: boolean;
    api?: { configured: boolean; optional?: boolean; pausedUntil?: string };
    stats: { runs: number; found: number; added: number; errors: number; blocked: number; lastRun?: string; lastError?: string };
  }[];
  queues: { frontier: number; identify: number; seen: number };
  queries: string[];
  recentSearches: { query: string; count: number; last: string }[];
  hosts: { host: string; requests: number; blocked: number; errors: number; lastError?: string }[];
}

function Crawler() {
  const [status, setStatus] = useState<CrawlerStatus | null>(null);
  const [config, setConfig] = useState<{ crawler: { seeds?: string[]; queries: string[]; defaultRating: Rating; adapters: { web: { seeds: string[] } } } } | null>(null);
  const [seed, setSeed] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, show] = useToast();

  const load = useCallback(() => {
    admin<CrawlerStatus>('/v1/admin/crawler').then(setStatus).catch((e) => show(message(e)));
    admin<NonNullable<typeof config>>('/v1/admin/config').then(setConfig).catch(() => undefined);
  }, [show]);
  useEffect(() => {
    load();
    const timer = setInterval(load, 5000);
    return () => clearInterval(timer);
  }, [load]);

  const set = async (patch: Record<string, unknown>) => {
    try {
      await admin('/v1/admin/config', { method: 'PUT', body: { crawler: patch } });
      load();
    } catch (e) {
      show(message(e));
    }
  };

  if (!status || !config) return <Loading />;
  return (
    <div className="form-stack">
      {toast && <div className="banner info small">{toast}</div>}
      <div className="card form-stack">
        <div className="row between">
          <div>
            <h3>Content discovery</h3>
            <p className="small muted" style={{ marginTop: 4 }}>
              The crawler looks for videos, shorts, images and music on other platforms and lists them here. It reads each site's robots.txt
              first and keeps away from what it disallows, waits between requests to the same site, and identifies itself as{' '}
              <code>{status.userAgent}</code>.
            </p>
          </div>
          <button className={status.enabled ? '' : 'primary'} onClick={() => set({ enabled: !status.enabled })}>
            {status.enabled ? 'Pause' : 'Start'}
          </button>
        </div>
        <div className="form-grid">
          <label className="field">
            New discoveries
            <select value={String(status.autoList)} onChange={(e) => set({ autoList: e.target.value === 'true' })}>
              <option value="true">List them right away</option>
              <option value="false">Wait for my review (Catalog → pending)</option>
            </select>
          </label>
          <label className="field">
            Age rating when the platform says nothing
            <select value={config.crawler.defaultRating} onChange={(e) => set({ defaultRating: e.target.value })}>
              {RATINGS.map((rating) => (
                <option key={rating} value={rating}>
                  {RATING_LABELS[rating]}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            When clients search
            <select value={String(status.searchPlatforms)} onChange={(e) => set({ searchPlatforms: e.target.value === 'true' })}>
              <option value="true">Also search the platforms</option>
              <option value="false">Only search what is listed here</option>
            </select>
          </label>
        </div>
        <div className="small muted">
          Queues: {status.queues.frontier} pages to visit · {status.queues.identify} platform links to identify · {status.queues.seen} URLs seen
        </div>
      </div>

      <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
        <table className="table">
          <thead>
            <tr>
              <th>Source</th>
              <th>Found</th>
              <th>New</th>
              <th>Robots / errors</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {status.adapters.map((adapter) => (
              <tr key={adapter.id}>
                <td>
                  <label className="row" style={{ gap: 8 }}>
                    <input
                      type="checkbox"
                      checked={adapter.enabled}
                      disabled={adapter.id === 'identify'}
                      onChange={(e) => set({ adapters: { [adapter.id]: { enabled: e.target.checked } } })}
                    />
                    <strong>{adapter.label}</strong>
                    {adapter.search && <span className="badge">search</span>}
                    {adapter.api && <span className="badge">API</span>}
                    {adapter.blocked && <span className="badge warn">blocked in Sources</span>}
                    {adapter.api && !adapter.api.configured && !adapter.api.optional && <span className="badge">needs a key (API keys tab)</span>}
                    {adapter.api?.pausedUntil && <span className="badge warn">rate limited</span>}
                  </label>
                  <div className="tiny faint">{adapter.description}</div>
                  {adapter.stats.lastError && (
                    <div className="tiny ellipsis" style={{ color: 'var(--warn)', maxWidth: 280 }} title={adapter.stats.lastError}>
                      {adapter.stats.lastError}
                    </div>
                  )}
                </td>
                <td className="small">{adapter.stats.found}</td>
                <td className="small">{adapter.stats.added}</td>
                <td className="small">
                  {adapter.stats.blocked} / {adapter.stats.errors}
                </td>
                <td>
                  <button
                    className="small"
                    disabled={
                      busy !== null ||
                      !adapter.enabled ||
                      adapter.blocked ||
                      Boolean(adapter.api && !adapter.api.configured && !adapter.api.optional) ||
                      (adapter.id !== 'web' && adapter.targets === 0)
                    }
                    onClick={async () => {
                      setBusy(adapter.id);
                      try {
                        const result = await admin<{ found: number; added: number; target?: string }>('/v1/admin/crawler/run', { body: { adapter: adapter.id } });
                        show(`${adapter.label}: ${result.found} found, ${result.added} new${result.target ? ` (${result.target})` : ''}`);
                      } catch (e) {
                        show(message(e));
                      } finally {
                        setBusy(null);
                        load();
                      }
                    }}
                  >
                    {busy === adapter.id ? 'Running…' : 'Run now'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="card form-stack">
        <h3>Seed sites</h3>
        <p className="small muted">Pages the web crawler starts from: it lists the video and photo pages it finds and identifies links to platforms.</p>
        {config.crawler.adapters.web.seeds.map((url) => (
          <div key={url} className="row between small">
            <code>{url}</code>
            <button
              className="small"
              onClick={() => set({ adapters: { web: { seeds: config.crawler.adapters.web.seeds.filter((s) => s !== url) } } })}
            >
              Remove
            </button>
          </div>
        ))}
        <div className="row">
          <input type="url" value={seed} onChange={(e) => setSeed(e.target.value)} placeholder="https://example.org/gallery" style={{ flex: 1 }} />
          <button
            disabled={!seed.trim()}
            onClick={async () => {
              try {
                await admin('/v1/admin/crawler/seeds', { body: { url: seed.trim() } });
                setSeed('');
                load();
              } catch (e) {
                show(message(e));
              }
            }}
          >
            Add seed
          </button>
        </div>
      </div>

      <div className="card form-stack">
        <h3>What to look for</h3>
        <label className="field">
          Discovery queries <span className="hint">Comma separated. Recent searches of your users are added automatically.</span>
          <input
            type="text"
            key={config.crawler.queries.join(',')}
            defaultValue={config.crawler.queries.join(', ')}
            onBlur={(e) => set({ queries: splitList(e.target.value) })}
          />
        </label>
        {status.recentSearches.length > 0 && (
          <div className="small muted">
            Recent searches: {status.recentSearches.map((search) => `${search.query} (${search.count})`).join(', ')}
          </div>
        )}
      </div>

      {status.hosts.length > 0 && (
        <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
          <table className="table">
            <thead>
              <tr>
                <th>Site</th>
                <th>Requests</th>
                <th>Kept out by robots.txt</th>
                <th>Errors</th>
              </tr>
            </thead>
            <tbody>
              {status.hosts.map((host) => (
                <tr key={host.host}>
                  <td className="small">
                    {host.host}
                    {host.lastError && <div className="tiny faint">{host.lastError}</div>}
                  </td>
                  <td className="small">{host.requests}</td>
                  <td className="small">{host.blocked}</td>
                  <td className="small">{host.errors}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

interface SubscriptionPlatformView {
  platform: string;
  label: string;
  status: 'pending' | 'error' | 'done';
  lastFetchedAt?: string;
  readyAt?: string;
  error?: string;
}

interface SubscriptionQueueItemView {
  id: string;
  name: string;
  kind: string;
  group: boolean;
  blocked: boolean;
  accounts: { platform: string; handle: string; url?: string }[];
  platforms: SubscriptionPlatformView[];
  done: number;
  total: number;
  status: 'pending' | 'error' | 'done' | 'no-platforms';
  working: boolean;
}

interface SubscriptionsQueueView {
  items: SubscriptionQueueItemView[];
  order: string[];
  running: boolean;
  working: string[];
  summary: { checked: number; added: number; pending: number };
  budgets: {
    maxCreatorsPerRun: number;
    maxCallsPerRun: number;
    maxRunSeconds: number;
    refreshHours: number;
    adapters: { id: string; label: string; dailyLimit: number; used: number; crawl: number; search: number; remaining: number; pausedUntil?: string }[];
  };
  enabled: boolean;
}

interface SubscriptionPickCreator {
  id: string;
  name: string;
  kind?: string;
}

interface SubscriptionPickGroup {
  id: string;
  name: string;
  members?: string[];
}

/** The Subscriptions queue under Catalog: order, add creators/groups, delete, live fetch status. */
function SubscriptionsQueue() {
  const [view, setView] = useState<SubscriptionsQueueView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [toast, show] = useToast();
  const [query, setQuery] = useState('');
  const [creators, setCreators] = useState<SubscriptionPickCreator[]>([]);
  const [groups, setGroups] = useState<SubscriptionPickGroup[]>([]);
  const [creatorPick, setCreatorPick] = useState('');
  const [groupPick, setGroupPick] = useState('');
  const [dragId, setDragId] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setView(await admin<SubscriptionsQueueView>('/v1/admin/subscriptions'));
      setError(null);
    } catch (e) {
      setError(message(e));
    }
  }, []);

  // Poll so the queue, per-platform progress and running state update while the job works.
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 2000);
    return () => clearInterval(timer);
  }, [refresh]);

  // Picker lists: creators and groups from the existing admin endpoints.
  useEffect(() => {
    let live = true;
    const timer = setTimeout(async () => {
      try {
        const [foundCreators, foundGroups] = await Promise.all([
          admin<{ creators: SubscriptionPickCreator[] }>(`/v1/admin/creators?limit=100&q=${encodeURIComponent(query)}`),
          admin<{ groups: SubscriptionPickGroup[] }>(`/v1/admin/groups?q=${encodeURIComponent(query)}`),
        ]);
        if (!live) return;
        setCreators(foundCreators.creators ?? []);
        setGroups(foundGroups.groups ?? []);
      } catch (e) {
        if (live) setError(message(e));
      }
    }, 150);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [query]);

  const reorder = async (ids: string[]) => {
    try {
      const next = await admin<SubscriptionsQueueView>('/v1/admin/subscriptions/order', { method: 'PUT', body: { ids } });
      setView(next);
    } catch (e) {
      show(message(e));
    }
  };

  const move = (index: number, delta: number) => {
    if (!view) return;
    const target = index + delta;
    if (target < 0 || target >= view.items.length) return;
    const ids = view.items.map((item) => item.id);
    const [moved] = ids.splice(index, 1);
    ids.splice(target, 0, moved);
    void reorder(ids);
  };

  const dropOn = (targetId: string) => {
    if (!view || !dragId || dragId === targetId) return;
    const ids = view.items.map((item) => item.id).filter((id) => id !== dragId);
    const at = ids.indexOf(targetId);
    ids.splice(at < 0 ? ids.length : at, 0, dragId);
    setDragId(null);
    void reorder(ids);
  };

  const add = async (ids: string[]) => {
    if (!ids.length) return;
    try {
      const next = await admin<SubscriptionsQueueView & { added: string[]; alreadyQueued: string[]; skipped: { id: string; reason: string }[] }>(
        '/v1/admin/subscriptions',
        { body: { ids } }
      );
      setView(next);
      setCreatorPick('');
      setGroupPick('');
      const skipped = next.skipped?.length ? `; skipped ${next.skipped.map((entry) => entry.reason).join(', ')}` : '';
      show(`${next.added.length} queued${next.alreadyQueued.length ? `, ${next.alreadyQueued.length} already queued` : ''}${skipped}`);
    } catch (e) {
      show(message(e));
    }
  };

  const remove = async (id: string) => {
    try {
      const next = await admin<SubscriptionsQueueView>('/v1/admin/subscriptions/' + encodeURIComponent(id), { method: 'DELETE' });
      setView(next);
    } catch (e) {
      show(message(e));
    }
  };

  if (!view) return error ? <div className="banner danger">{error}</div> : <Loading />;
  const budgets = view.budgets;
  const shownAdapters = budgets.adapters.filter((adapter) => adapter.dailyLimit > 0 || adapter.used > 0);

  return (
    <div className="form-stack">
      {error && <div className="banner warn small">{error}</div>}
      {toast && <div className="banner info small">{toast}</div>}
      <div className="card form-stack">
        <div className="row between">
          <div>
            <h3>Subscriptions queue</h3>
            <p className="small muted">
              Creators waiting for their latest-content lookups. A creator leaves the queue only when every one of its platforms has completed
              successfully; errors and budget/refresh-window waits stay queued for retry.
            </p>
          </div>
          <span className="small">{view.running ? 'Running' : 'Idle'}</span>
        </div>
        <div className="small">
          Run caps: {budgets.maxCreatorsPerRun} creators · {budgets.maxCallsPerRun} platform calls · {budgets.maxRunSeconds}s · refresh window{' '}
          {budgets.refreshHours}h · checked {view.summary.checked}, added {view.summary.added} last run
        </div>
        {shownAdapters.length > 0 && (
          <div className="small muted" style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
            {shownAdapters.map((adapter) => (
              <span key={adapter.id} title={`crawl ${adapter.crawl} · search ${adapter.search}`}>
                {adapter.label}: {adapter.remaining}/{adapter.dailyLimit} left
                {adapter.pausedUntil ? ' (paused)' : ''}
              </span>
            ))}
          </div>
        )}
        {!view.enabled && <div className="banner warn small">The crawler is turned off, so queued creators stay pending until it is enabled.</div>}
      </div>

      <div className="card form-stack">
        <h3>Add creators or groups</h3>
        <div className="row" style={{ flexWrap: 'wrap' }}>
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search creators, ids or groups"
            style={{ flex: 1, minWidth: 180 }}
          />
          <select value={creatorPick} onChange={(e) => setCreatorPick(e.target.value)} style={{ width: 'auto', minWidth: 180 }}>
            <option value="">Pick a creator…</option>
            {creators.map((creator) => (
              <option key={creator.id} value={creator.id}>
                {creator.name} ({creator.id.slice(0, 28)})
              </option>
            ))}
          </select>
          <button disabled={!creatorPick} onClick={() => void add([creatorPick])}>
            Add creator
          </button>
          <select value={groupPick} onChange={(e) => setGroupPick(e.target.value)} style={{ width: 'auto', minWidth: 160 }}>
            <option value="">Pick a group…</option>
            {groups.map((group) => (
              <option key={group.id} value={group.id}>
                {group.name} ({group.members?.length ?? 0})
              </option>
            ))}
          </select>
          <button disabled={!groupPick} onClick={() => void add([groupPick])}>
            Add group
          </button>
        </div>
        <p className="small muted">A group expands to its member creators; adding starts the job when it is idle.</p>
      </div>

      {view.items.length === 0 ? (
        <div className="card">
          <p className="small muted">Nothing queued. Add a creator or group above; client subscriptions feed visits also use this queue.</p>
        </div>
      ) : (
        <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
          <table className="table">
            <thead>
              <tr>
                <th style={{ width: 28 }} />
                <th style={{ width: 36 }}>#</th>
                <th>Creator</th>
                <th>Platforms and fetch status</th>
                <th style={{ width: 160 }}>Move / remove</th>
              </tr>
            </thead>
            <tbody>
              {view.items.map((item, index) => (
                <tr
                  key={item.id}
                  draggable
                  onDragStart={() => setDragId(item.id)}
                  onDragEnd={() => setDragId(null)}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={() => dropOn(item.id)}
                  style={{ opacity: dragId === item.id ? 0.5 : 1 }}
                >
                  <td className="small muted" title="Drag to reorder" style={{ cursor: 'grab' }}>
                    ≡
                  </td>
                  <td className="small">{index + 1}</td>
                  <td>
                    <strong>{item.name}</strong>
                    <div className="mono tiny">{item.id}</div>
                    <div className="small muted">
                      {item.group ? 'group' : item.kind}
                      {item.blocked ? ' · blocked' : ''}
                      {item.working ? ' · fetching now' : ''}
                    </div>
                    {item.accounts.length > 0 && (
                      <div className="small muted">
                        {item.accounts.map((account) => `${account.platform}:${account.handle}`).join(' · ')}
                      </div>
                    )}
                  </td>
                  <td>
                    {item.platforms.length === 0 ? (
                      <span className="small muted">No platform lookups — removed on the next run</span>
                    ) : (
                      item.platforms.map((platform) => (
                        <div key={platform.platform} className="small">
                          <span className="mono tiny">{platform.platform}</span>{' '}
                          <span
                            style={{
                              color: platform.status === 'error' ? 'var(--danger, #c0392b)' : platform.status === 'done' ? 'var(--ok, #2e7d32)' : undefined,
                            }}
                          >
                            {platform.status === 'done' ? 'done' : platform.status === 'error' ? 'error' : 'pending'}
                          </span>
                          {platform.status === 'pending' && platform.readyAt ? ` · due ${new Date(platform.readyAt).toLocaleTimeString()}` : ''}
                          {platform.lastFetchedAt ? ` · last ${new Date(platform.lastFetchedAt).toLocaleString()}` : ''}
                          {platform.error ? <span className="muted"> · {platform.error}</span> : null}
                        </div>
                      ))
                    )}
                  </td>
                  <td>
                    <div className="row" style={{ gap: 4, flexWrap: 'wrap' }}>
                      <button className="small" disabled={index === 0} onClick={() => move(index, -1)} title="Move up">
                        ↑
                      </button>
                      <button className="small" disabled={index === view.items.length - 1} onClick={() => move(index, 1)} title="Move down">
                        ↓
                      </button>
                      <button className="small" onClick={() => void remove(item.id)} title="Remove from queue">
                        Delete
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export function AlgorithmTabs({ tab }: { tab: string }) {
  if (tab === 'crawler') return <Crawler />;
  if (tab === 'apis') return <ApiKeys />;
  if (tab === 'sources') return <Sources />;
  if (tab === 'claims') return <Claims />;
  if (tab === 'peers') return <Peers />;
  if (tab === 'review') return <Review section="submissions" />;
  if (tab === 'review-suggestions') return <Review section="suggestions" />;
  if (tab === 'review-content') return <Review section="creators" />;
  if (tab === 'review-icons') return <Review section="icons" />;
  if (tab === 'review-links') return <Review section="links" />;
  if (tab === 'catalog') return <Catalog />;
  if (tab === 'creators') return <Creators />;
  if (tab === 'groups') return <Groups />;
  if (tab === 'groups-topics') return <Topics />;
  if (tab === 'subscriptions') return <SubscriptionsQueue />;
  if (tab === 'comments') return <CommentsTab />;
  return null;
}

interface CommentSectionSummary {
  content: string;
  blocks: number;
  hidden: number;
  shown: boolean;
}

interface AdminComment {
  id: string;
  text: string;
  key?: string;
  time: string;
  replyFrom: string;
  hidden: boolean;
  likes: number;
  dislikes: number;
}

interface AdminCommentsView {
  content: string;
  shown: boolean;
  blocks: number;
  comments: AdminComment[];
}

/**
 * The censored words card at the top of the comments page: the one set the operator
 * keeps — a comment carrying one of these words, or a close lookalike of one, is hidden.
 * Adding a word already on the list is a friendly no-op; the node keeps the lookalike
 * spellings itself (they are for matching and never shown here). Inline renaming,
 * deleting, and its own little pager live here too.
 */
function CensoredWordsCard() {
  const [page, setPage] = useState<CensoredWordsPage | null>(null);
  const [offset, setOffset] = useState(0);
  const [word, setWord] = useState('');
  const [edit, setEdit] = useState<{ from: string; to: string } | null>(null);
  const [, show] = useToast();
  const perPage = 10;

  const load = useCallback(
    (wanted: CensoredSet, at: number) => {
      admin<CensoredWordsPage>(`/v1/admin/censored/${wanted}?cursor=${at}&limit=${perPage}`)
        .then((result) => {
          // A word deleted off the last page steps the pager back instead of stranding it.
          if (!result.items.length && at > 0) return load(wanted, Math.max(0, at - perPage));
          setPage(result);
          setOffset(at);
        })
        .catch((e) => show(message(e)));
    },
    [show]
  );
  useEffect(() => {
    load('words', 0);
  }, [load]);

  // Every change goes through the same path: a friendly note when nothing changed, and
  // the note of a whole-list add ("Added 5 words.") over the plain one-word message.
  const change = async (call: Promise<CensoredWordsChange>, done: string) => {
    try {
      const result = await call;
      show(result.note ?? done);
      setEdit(null);
      load('words', offset);
    } catch (e) {
      show(message(e));
    }
  };

  const add = () => {
    // One word or a paste of many: the node splits on commas and new lines itself.
    const value = word.trim();
    if (!value) return;
    setWord('');
    void change(
      admin<CensoredWordsChange>(`/v1/admin/censored/words`, { body: { word: value } }),
      `"${value.split(/[,\n]/)[0]?.trim()}" is on the list.`
    );
  };

  const rename = (from: string, to: string) => {
    if (!to.trim()) return;
    void change(admin<CensoredWordsChange>(`/v1/admin/censored/words`, { method: 'PUT', body: { from, to: to.trim() } }), 'Saved.');
  };

  const total = page?.total ?? 0;

  return (
    <div className="card form-stack">
      <h3>Censored words</h3>
      <p className="small muted">
        A comment carrying one of these words is hidden (its block header stays) and a new one is refused. Evading with
        lookalikes or leet-speak does not help: the node keeps the lookalike spellings of every word and filters close
        variants of them too.
      </p>
      <div className="row" style={{ gap: 8, alignItems: 'flex-start' }}>
        <textarea
          value={word}
          placeholder="A word that hides a comment — or a whole list: commas or new lines both work"
          onChange={(e) => setWord(e.target.value)}
          rows={3}
          style={{ flex: 1 }}
        />
        <button className="primary" disabled={!word.trim()} onClick={add}>
          Add
        </button>
      </div>
      {!page ? (
        <Loading />
      ) : page.items.length === 0 ? (
        <p className="small muted">Nothing on this list yet.</p>
      ) : (
        <table className="table">
          <tbody>
            {page.items.map((entry) => (
              <tr key={entry}>
                <td style={{ width: '100%' }}>
                  {edit?.from === entry ? (
                    <input
                      type="text"
                      value={edit.to}
                      autoFocus={!isMobileViewport()}
                      onChange={(e) => setEdit({ from: entry, to: e.target.value })}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') rename(entry, edit.to);
                        if (e.key === 'Escape') setEdit(null);
                      }}
                      style={{ width: '100%' }}
                    />
                  ) : (
                    <span>{entry}</span>
                  )}
                </td>
                <td>
                  <div className="row" style={{ gap: 6 }}>
                    {edit?.from === entry ? (
                      <>
                        <button
                          className="small primary"
                          disabled={!edit.to.trim()}
                          onClick={() => rename(entry, edit.to)}
                        >
                          Save
                        </button>
                        <button className="small ghost" onClick={() => setEdit(null)}>
                          Cancel
                        </button>
                      </>
                    ) : (
                      <>
                        <button className="small" onClick={() => setEdit({ from: entry, to: entry })}>
                          Rename
                        </button>
                        <button
                          className="small"
                          onClick={() =>
                            void change(
                              admin<CensoredWordsChange>(`/v1/admin/censored/words/${encodeURIComponent(entry)}`, { method: 'DELETE' }),
                              `"${entry}" is gone.`
                            )
                          }
                        >
                          Delete
                        </button>
                      </>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="row between">
        <span className="tiny faint">{total === 0 ? 'Nothing yet' : `${offset + 1}–${Math.min(offset + perPage, total)} of ${total}`}</span>
        <div className="row" style={{ gap: 6 }}>
          <button className="small" disabled={offset === 0} onClick={() => load('words', Math.max(0, offset - perPage))}>
            Previous
          </button>
          <button className="small" disabled={offset + perPage >= total} onClick={() => load('words', offset + perPage)}>
            Next
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * The comment sections of content pages: the operator opens one by its content id (or
 * from the list), reads what was said, and decides whether the page shows its comments
 * at all. Hiding a section — or one comment — keeps the block headers but sends no data;
 * clients then show that the node operator removed something.
 */
function CommentsTab() {
  const [sections, setSections] = useState<CommentSectionSummary[] | null>(null);
  const [open, setOpen] = useState<AdminCommentsView | null>(null);
  const [pick, setPick] = useState('');
  const [page, setPage] = useState(0);
  const [count, setCount] = useState(50);
  const [toast, show] = useToast();
  const { prefs, save: savePaging } = useConsoleList('comments');

  const load = useCallback(() => {
    admin<{ sections: CommentSectionSummary[] }>('/v1/admin/comments')
      .then((result) => setSections(result.sections))
      .catch((e) => show(message(e)));
  }, [show]);
  useEffect(load, [load]);

  // The same pagination and lazy loading as the catalog and creators lists.
  const total = sections?.length ?? 0;
  const visible = sections
    ? prefs.paging === 'pages'
      ? sections.slice(page * prefs.perPage, (page + 1) * prefs.perPage)
      : sections.slice(0, count)
    : [];

  const openSection = async (id: string) => {
    try {
      setOpen(await admin<AdminCommentsView>(`/v1/admin/comments/${encodeURIComponent(id)}`));
    } catch (e) {
      show(message(e));
    }
  };

  return (
    <div className="form-stack">
      {toast && <div className="banner info small">{toast}</div>}
      <CensoredWordsCard />
      <p className="small muted">
        What people say on each content page, as one hash-chained log. Turning a page's comments off keeps the block headers but sends no
        comment data: clients see that something was removed here. Comments hidden one by one stay that way until shown again. Flushing a
        page removes everything this node keeps about it. Pages without comments hold nothing and are not listed.
      </p>
      <div className="row">
        <input
          type="text"
          value={pick}
          placeholder="Open a comment section by content id"
          onChange={(e) => setPick(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && pick.trim()) void openSection(pick.trim());
          }}
          style={{ flex: 1 }}
        />
        <button className="primary" disabled={!pick.trim()} onClick={() => void openSection(pick.trim())}>
          Open
        </button>
        <ListControls
          prefs={prefs}
          save={(patch) => {
            savePaging(patch);
            setPage(0);
            setCount(patch.perPage ?? prefs.perPage);
          }}
        />
      </div>
      {sections && prefs.paging === 'pages' && (
        <Pager page={page} perPage={prefs.perPage} total={total} loading={false} go={setPage} />
      )}
      {!sections ? (
        <Loading />
      ) : sections.length === 0 ? (
        <p className="small muted">No comment sections yet.</p>
      ) : (
        <div className="card" style={{ padding: 0 }}>
          <table className="table">
            <tbody>
              {visible.map((section) => (
                <tr key={section.content} style={{ cursor: 'pointer' }} title="Open details" onClick={() => void openSection(section.content)}>
                  <td className="mono small">
                    <div className="row" style={{ gap: 6, alignItems: 'center' }}>
                      <span className="ellipsis" title={section.content}>
                        {section.content}
                      </span>
                      <span onClick={(e) => e.stopPropagation()}>
                        <CopyButton text={section.content} label="Copy id" />
                      </span>
                    </div>
                  </td>
                  <td className="small">
                    {section.blocks} blocks · {section.hidden} hidden
                  </td>
                  <td>
                    <span className={`badge ${section.shown ? 'ok' : 'danger'}`}>{section.shown ? 'shown' : 'data kept back'}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {sections && prefs.paging === 'lazy' && (
        <>
          <Sentinel onMore={() => setCount((n) => n + prefs.perPage)} done={count >= total} />
          {count < total && (
            <p className="hint">
              Scroll for more ({Math.min(count, total)} of {total})
            </p>
          )}
        </>
      )}
      {sections && prefs.paging === 'pages' && (
        <Pager page={page} perPage={prefs.perPage} total={total} loading={false} go={setPage} />
      )}
      {open && (
        <Modal
          title={open.content}
          wide
          onClose={() => setOpen(null)}
          actions={
            <div className="row between" style={{ width: '100%' }}>
              <div className="row" style={{ gap: 8 }}>
                {open.blocks > 0 && (
                  <>
                    <button
                      className="small"
                      title="Remove every block, vote and hiding this node keeps for the page"
                      onClick={async () => {
                        try {
                          await admin(`/v1/admin/comments/${encodeURIComponent(open.content)}`, { method: 'DELETE' });
                          setOpen(null);
                          show('All comment data of this page is gone.');
                          load();
                        } catch (e) {
                          show(message(e));
                        }
                      }}
                    >
                      Flush all comment data
                    </button>
                    <button
                      className={open.shown ? '' : 'primary'}
                      onClick={async () => {
                        try {
                          setOpen(
                            await admin<AdminCommentsView>(`/v1/admin/comments/${encodeURIComponent(open.content)}`, {
                              method: 'PUT',
                              body: { shown: !open.shown },
                            })
                          );
                          load();
                        } catch (e) {
                          show(message(e));
                        }
                      }}
                    >
                      {open.shown ? 'Turn comments off (keep headers only)' : 'Turn comments on'}
                    </button>
                  </>
                )}
              </div>
              <button className="small ghost" onClick={() => setOpen(null)}>
                Close
              </button>
            </div>
          }
        >
          {open.blocks === 0 ? (
            <p className="small muted">No comments on this page.</p>
          ) : (
            <>
          <p className="small muted">
            {open.blocks} blocks in the chain. Clients verify every header; {open.comments.length} comments carry data here.
          </p>
          {open.comments.map((comment) => (
            <div key={comment.id} style={{ borderTop: '1px solid var(--border, #eee)', paddingTop: 10 }}>
              <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                <strong className="small">{comment.key ? `${comment.key.slice(0, 14)}…` : 'Anonymous'}</strong>
                {comment.time && <span className="tiny faint">{comment.time}</span>}
                <span className="tiny faint">
                  {comment.likes} likes · {comment.dislikes} dislikes
                  {comment.replyFrom !== '0' ? ' · a reply' : ''}
                </span>
                {comment.hidden && <span className="badge danger">hidden</span>}
              </div>
              <div style={{ margin: '6px 0' }}>{comment.text}</div>
              <button
                className="small"
                onClick={async () => {
                  try {
                    setOpen(
                      await admin<AdminCommentsView>(
                        `/v1/admin/comments/${encodeURIComponent(open.content)}/${encodeURIComponent(comment.id)}/${comment.hidden ? 'show' : 'hide'}`,
                        { method: 'POST', body: {} }
                      )
                    );
                    load();
                  } catch (e) {
                    show(message(e));
                  }
                }}
              >
                {comment.hidden ? 'Show again' : 'Hide (keep the header only)'}
              </button>
            </div>
          ))}
          {open.comments.length === 0 && <p className="small muted">No comment data here (every block may be hidden, or none were written).</p>}
            </>
          )}
        </Modal>
      )}
    </div>
  );
}
