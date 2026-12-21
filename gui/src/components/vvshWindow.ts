// One MediaSource stream's prefetch scheduler. A timeupdate can arrive while the previous
// window is still waiting for a chunk; only the newest window is remembered, and no second
// window starts until the current one has appended its chunks in timeline order. An
// explicit seek invalidates the active window and every queued one, so nothing from the
// old playhead can run after the seek.
export interface VvshWindowRequest {
  (at: number, id: string): Promise<void>;
  /** True while an ordered window is fetching; ordinary network waits are not MSE failures. */
  pending: () => boolean;
  /** Abandon the active window and drop queued ones (used when the viewer seeks). */
  invalidate: () => void;
}

/** What one ordered window run is told about its validity. */
export interface VvshWindowRunContext {
  /** False once a seek/source change invalidated the scheduler generation that started it. */
  isCurrent: () => boolean;
}

/** A waiting event means timeupdates (and their prefetch calls) may have stopped. */
export function requestVvshWindowOnWaiting(
  schedule: (at: number, id: string) => Promise<void>,
  at: number,
  id: string,
  onError: (error: unknown) => void
): void {
  void schedule(at, id).catch(onError);
}

export function createVvshWindowScheduler(
  run: (at: number, id: string, context: VvshWindowRunContext) => Promise<void>
): VvshWindowRequest {
  let pending: { at: number; id: string } | null = null;
  let active: Promise<void> | null = null;
  let generation = 0;

  const drain = async (): Promise<void> => {
    while (pending) {
      const next = pending;
      pending = null;
      const mine = generation;
      const isCurrent = () => mine === generation;
      await run(next.at, next.id, { isCurrent });
      if (!isCurrent()) return;
    }
  };

  const request: VvshWindowRequest = (at: number, id: string): Promise<void> => {
    // Coalesce frequent timeupdate events. The ordered fetch loop checks which chunks are
    // still missing when this request actually starts, so no intermediate window is lost.
    pending = { at, id };
    if (active) return active;
    const current = drain();
    active = current;
    const clear = () => {
      if (active === current) active = null;
    };
    // Register cleanup before callers attach their handlers, so a request arriving as the
    // final append resolves cannot observe a settled but non-null active promise.
    void current.then(clear, clear);
    return current;
  };
  request.pending = () => active !== null;
  request.invalidate = () => {
    // Old run calls see isCurrent() false on their next check. Dropping active lets a
    // new window start immediately for the new playhead instead of waiting for the old
    // chunk walk to finish; the old run stays alive only until its current fetch returns.
    generation++;
    pending = null;
    active = null;
  };
  return request;
}
