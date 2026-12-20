// The progress card's state rules, kept pure so they can be tested without a browser:
// a finished result always wins over any live counter or an older unfinished job that
// is still remembered in this browser, and the bar becomes full and green only then.
export interface ProgressJob {
  status: string;
  pct: number;
  stage: string;
  encoded: unknown[];
  uploaded: unknown[];
}

export interface ProgressView {
  /** The current run has a result: the bar is full, green and named Done. */
  completed: boolean;
  pct: number;
  title: string;
  hint: string;
}

export function vvshProgressView(input: {
  result: string | null;
  processPct: number | null;
  passPct: number | null;
  job: ProgressJob | null;
  rows: number;
}): ProgressView {
  const { result, processPct, passPct, job, rows } = input;
  if (result) return { completed: true, pct: 100, title: 'Done', hint: 'Published' };
  const pct = Math.max(0, Math.min(100, Math.round(processPct ?? passPct ?? (job && job.status !== 'done' ? job.pct : 0))));
  if (processPct !== null) return { completed: false, pct, title: 'Processing on the provider', hint: `${pct}% of the video processed` };
  if (passPct !== null) return { completed: false, pct, title: 'Uploading to the provider', hint: `${pct}%` };
  if (job && job.status !== 'done') {
    return {
      completed: false,
      pct,
      title: job.stage,
      hint: `${pct}% · ${job.encoded.length}/${rows} encodings · ${job.uploaded.length} objects uploaded`,
    };
  }
  return {
    completed: false,
    pct,
    title: 'Progress',
    hint: 'Nothing running yet — encoding, uploading and provider processing all show right here.',
  };
}
