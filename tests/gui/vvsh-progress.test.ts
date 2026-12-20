// The publishing progress card: a finished run must be full and green even when an
// older unfinished local job is remembered, and provider processing must replace the
// upload percentage as soon as it starts.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, it } from 'node:test';

interface ProgressJob {
  status: string;
  pct: number;
  stage: string;
  encoded: unknown[];
  uploaded: unknown[];
}
interface ProgressView {
  completed: boolean;
  pct: number;
  title: string;
  hint: string;
}
const { vvshProgressView } = (await import(
  pathToFileURL(resolve(import.meta.dirname, '../../gui/src/components/vvshProgress.ts')).href
)) as {
  vvshProgressView: (input: { result: string | null; processPct: number | null; passPct: number | null; job: ProgressJob | null; rows: number }) => ProgressView;
};

const job = (patch: Partial<ProgressJob> = {}): ProgressJob => ({
  status: 'working',
  pct: 20,
  stage: 'Encoding 1080p',
  encoded: [],
  uploaded: [],
  ...patch,
});

describe('VVSH publish progress', () => {
  it('shows a finished run as full and green even with a remembered unfinished job', () => {
    for (const remembered of [null, job({ pct: 20, stage: 'Encoding 720p' })]) {
      assert.deepEqual(vvshProgressView({ result: 'vs1finished', processPct: 0, passPct: 100, job: remembered, rows: 3 }), {
        completed: true,
        pct: 100,
        title: 'Done',
        hint: 'Published',
      });
    }
  });

  it('shows provider processing instead of the upload percentage once it starts', () => {
    assert.deepEqual(vvshProgressView({ result: null, processPct: 0, passPct: 100, job: null, rows: 3 }), {
      completed: false,
      pct: 0,
      title: 'Processing on the provider',
      hint: '0% of the video processed',
    });
    assert.deepEqual(vvshProgressView({ result: null, processPct: 42, passPct: 100, job: job({ pct: 5 }), rows: 3 }), {
      completed: false,
      pct: 42,
      title: 'Processing on the provider',
      hint: '42% of the video processed',
    });
  });

  it('keeps upload and local-job states when no provider processing is running', () => {
    assert.deepEqual(vvshProgressView({ result: null, processPct: null, passPct: 37, job: null, rows: 3 }), {
      completed: false,
      pct: 37,
      title: 'Uploading to the provider',
      hint: '37%',
    });
    assert.deepEqual(vvshProgressView({ result: null, processPct: null, passPct: null, job: job({ pct: 20, encoded: ['720p'], uploaded: ['h1', 'h2'] }), rows: 3 }), {
      completed: false,
      pct: 20,
      title: 'Encoding 1080p',
      hint: '20% · 1/3 encodings · 2 objects uploaded',
    });
    assert.equal(vvshProgressView({ result: null, processPct: null, passPct: null, job: null, rows: 3 }).title, 'Progress');
  });
});
