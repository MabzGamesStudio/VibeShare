// Content download queue on a provider node: URLs waiting to be fetched and, when they
// are video, encoded into a .vvsh stream. The queue is operator-visible and persisted.
import type { VvshConvertQuote } from '../vvsh.js';
import type { AutoUploadDelegation } from './automation.js';

/** What happened to one URL in the queue. Completed is reserved for the newest finished row. */
export type ProviderDownloadStatus = 'queued' | 'downloading' | 'processing' | 'storing' | 'completed' | 'error';

/** What the URL turned out to be. `auto` until the response MIME/container is known. */
export type ProviderDownloadType = 'auto' | 'video' | 'audio' | 'image' | 'file';

/** Who put the URL in the queue: the operator, a client account, or an authorized auto-upload job. */
export type ProviderDownloadVia = 'operator' | 'client' | 'auto-upload';

export interface ProviderDownloadInitiator {
  via: ProviderDownloadVia;
  /** Provider account paying/owning the download (operator downloads have none). */
  account?: string;
  /** Algorithm search node that submitted the URL on behalf of a user. */
  algorithm?: string;
  /** The user's account id on that algorithm node. */
  user?: string;
}

/** The .vvsh stream derived from a video URL (or why none was built). */
export interface ProviderDownloadVvshRef {
  status: 'ready' | 'pending' | 'skipped' | 'error';
  id?: string;
  cid?: string;
  name?: string;
  quote?: VvshConvertQuote;
  error?: string;
}

export interface ProviderDownloadItem {
  id: string;
  url: string;
  /** Detected media type (`auto` while still downloading). */
  type: ProviderDownloadType;
  status: ProviderDownloadStatus;
  /** Overall 0–100 progress (download + .vvsh processing + storing). */
  progress: number;
  /** 0–100 HTTP body download progress, when the server declared a length. */
  downloadProgress?: number;
  /** 0–100 .vvsh encoding progress, while processing. */
  processProgress?: number;
  /** 1-based position in the queue, in processing order. */
  order: number;
  initiator: ProviderDownloadInitiator;
  name?: string;
  /** The preferred content id: the .vvsh cid when one was built, else the raw content id. */
  cid?: string;
  rawCid?: string;
  vvsh?: ProviderDownloadVvshRef;
  error?: string;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
}

export interface ProviderDownloadQueueView {
  /** Active rows plus the most recent completed row (only that one may say completed). */
  items: ProviderDownloadItem[];
  /** Number of rows currently in the queue (items.length). */
  total: number;
  running: boolean;
  latestCompletedId?: string;
}

export interface ProviderDownloadQueueRequest {
  urls: string[];
  /**
   * Signed auto-upload authorization. Sent in the body because a post-quantum
   * delegation is ~14 KB and does not fit safely in an HTTP header.
   */
  delegation?: AutoUploadDelegation;
}

export interface ProviderDownloadQueueAddResponse extends ProviderDownloadQueueView {
  added: string[];
  skipped: { url: string; reason: string }[];
}

export interface ProviderDownloadQueueOrderRequest {
  ids: string[];
}
