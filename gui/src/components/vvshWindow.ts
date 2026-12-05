// One MediaSource stream's prefetch scheduler. A timeupdate can arrive while the previous
// window is still waiting for a chunk; only the newest window is remembered, and no second
// window starts until the current one has appended its chunks in timeline order.
export interface VvshWindowRequest {
  (at: number, id: string): Promise<void>;
  /** True while an ordered window is fetching; ordinary network waits are not MSE failures. */
  pending: () => boolean;
}

/** A waiting event means timeupdates (and their prefetch calls) may have stopped. */
export function requestVvshWindowOnWaiting(schedule: (at: number, id: string) => Promise<void>, at: number, id: string, onError: (error: unknown) => void): void {
  void schedule(at, id).catch(onError);
}

export function createVvshWindowScheduler(run: (at: number, id: string) => Promise<void>): VvshWindowRequest {
  let pending: { at: number; id: string } | null = null;
  let active: Promise<void> | null = null;

  const drain = async (): Promise<void> => {
    while (pending) {
      const next = pending;
      pending = null;
      await run(next.at, next.id);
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
  return request;
}
