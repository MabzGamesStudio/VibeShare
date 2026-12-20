// Exercises VvshCompose with a small hook renderer (no browser DOM needed). A manual
// local publish sets job.status="working"; the component's resume effect sees that state
// on the next render. The effect must not start a second upload session/CID while the
// first run is still alive.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import type * as ReactTypes from '../../gui/node_modules/@types/react/index.d.ts';

// Use the same React installation as the component, while keeping the Node-only test
// compiler out of the browser TSX project (tsx executes those modules at runtime).
const React = createRequire(import.meta.url)('../../gui/node_modules/react/index.js') as typeof ReactTypes;

interface HookEffect {
  callback: () => void;
  deps?: unknown[];
}

type TestRequest = {
  result?: unknown;
  error?: unknown;
  onsuccess?: () => void;
  onerror?: () => void;
  onupgradeneeded?: () => void;
};

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
}

/** Enough asynchronous IndexedDB for the VVSH job workspace, kept in two maps. */
function memoryIndexedDb() {
  const stores = { jobs: new Map<string, unknown>(), blobs: new Map<string, unknown>() };
  const answer = (request: TestRequest, value: unknown) => {
    queueMicrotask(() => {
      request.result = value;
      request.onsuccess?.();
    });
    return request;
  };
  const db = {
    objectStoreNames: { contains: () => true },
    createObjectStore: () => undefined,
    close: () => undefined,
    transaction(store: 'jobs' | 'blobs') {
      return {
        objectStore() {
          const data = stores[store];
          return {
            get: (key: string) => answer({}, data.get(key)),
            put: (value: unknown, key: string) => {
              data.set(key, value);
              return answer({}, undefined);
            },
            delete: (key: string) => {
              data.delete(key);
              return answer({}, undefined);
            },
            clear: () => {
              data.clear();
              return answer({}, undefined);
            },
          };
        },
      };
    },
  };
  return {
    open() {
      const request: TestRequest = {};
      queueMicrotask(() => {
        request.result = db;
        request.onupgradeneeded?.();
        request.onsuccess?.();
      });
      return request;
    },
  };
}

function browserStubs() {
  const video = () => {
    let seeked: (() => void) | null = null;
    let current = 0;
    return {
      preload: '',
      muted: true,
      src: '',
      duration: 2,
      readyState: 2,
      seeking: false,
      videoWidth: 320,
      videoHeight: 180,
      onloadedmetadata: null as null | (() => void),
      onerror: null as null | (() => void),
      load() {
        queueMicrotask(() => this.onloadedmetadata?.());
      },
      play: () => Promise.reject(new Error('No media playback in this orchestration test')),
      pause: () => undefined,
      // Seek-with-events like a real <video>: the thumbnail picker waits for `seeked`.
      addEventListener(type: string, callback: () => void) {
        if (type === 'seeked') seeked = callback;
      },
      removeEventListener(type: string, callback: () => void) {
        if (type === 'seeked' && seeked === callback) seeked = null;
      },
      set onseeked(callback: (() => void) | null) {
        seeked = callback;
      },
      get onseeked() {
        return seeked;
      },
      get currentTime() {
        return current;
      },
      set currentTime(value: number) {
        current = value;
        queueMicrotask(() => seeked?.());
      },
      getVideoPlaybackQuality: () => ({ totalVideoFrames: 0 }),
    };
  };
  const canvas = () => ({
    width: 0,
    height: 0,
    getContext: () => ({ drawImage: () => undefined }),
    toDataURL: () => 'data:image/jpeg;base64,',
  });
  return {
    React,
    __VIBESHARE_WEB__: true,
    document: {
      querySelector: () => null,
      createElement: (name: string) => (name === 'video' ? video() : canvas()),
    },
    location: { search: '' },
    sessionStorage: { getItem: () => null, setItem: () => undefined },
    indexedDB: memoryIndexedDb(),
  };
}

async function settle(milliseconds = 0): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
  await Promise.resolve();
}

describe('local VVSH publish orchestration', async () => {
  const stubs = browserStubs();
  const originals = new Map<string, unknown>();
  for (const [key, value] of Object.entries(stubs)) {
    originals.set(key, (globalThis as Record<string, unknown>)[key]);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const componentUrl = pathToFileURL(resolve(import.meta.dirname, '../../gui/src/components/VvshCompose.tsx')).href;
  const apiUrl = pathToFileURL(resolve(import.meta.dirname, '../../gui/src/api.ts')).href;
  const { VvshCompose } = (await import(componentUrl)) as { VvshCompose: () => ReactTypes.ReactNode };
  const { setLocalHandler } = (await import(apiUrl)) as {
    setLocalHandler: (handler: ((request: Request) => Promise<Response>) | null) => void;
  };
  after(() => {
    setLocalHandler(null);
    for (const [key, value] of originals) {
      if (value === undefined) delete (globalThis as Record<string, unknown>)[key];
      else Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    }
  });

  it('creates one upload session/CID when working state triggers the resume effect', async () => {
    let sessions = 0;
    let finishes = 0;
    const releaseFinishes: (() => void)[] = [];
    setLocalHandler(async (request) => {
      const path = new URL(request.url).pathname;
      const body = request.method === 'GET' ? undefined : ((await request.json()) as Record<string, unknown>);
      if (path.endsWith('/api/vvsh/encoder')) return json({ backend: 'ffmpeg' });
      if (path.endsWith('/api/vvsh/session')) {
        sessions++;
        return json({ jobId: `local-${sessions}` });
      }
      if (path.includes('/piece')) return json({ bytes: 1 });
      if (path.includes('/finish')) {
        finishes++;
        const cid = `vs1-local-${sessions}-${String(body?.createdAt ?? finishes)}`;
        return new Promise<Response>((resolve) => releaseFinishes.push(() => resolve(json({ status: 'done', cid }))));
      }
      throw new Error(`Unexpected API request: ${request.method} ${path}`);
    });

    const provider = {
      id: 'provider-1',
      type: 'provider',
      enabled: true,
      info: { pricing: { upload: { mode: 'open' } } },
    };
    const algorithm = { id: 'algorithm-1', type: 'algorithm', enabled: true };
    const context = { providers: [provider], algorithms: [algorithm], toast: () => undefined };
    const values: unknown[] = [];
    const effects = new Map<number, HookEffect>();
    let cursor = 0;
    let pending: HookEffect[] = [];
    const changed = (deps: unknown[] | undefined, previous: unknown[] | undefined) =>
      !previous || !deps || deps.length !== previous.length || deps.some((value, index) => !Object.is(value, previous[index]));
    const dispatcher = {
      useState(initial: unknown) {
        const index = cursor++;
        if (!(index in values)) values[index] = typeof initial === 'function' ? initial() : initial;
        const set = (next: unknown) => {
          values[index] = typeof next === 'function' ? next(values[index]) : next;
        };
        return [values[index], set];
      },
      useRef(initial: unknown) {
        const index = cursor++;
        if (!(index in values)) values[index] = { current: initial };
        return values[index];
      },
      useMemo(factory: () => unknown) {
        cursor++;
        return factory();
      },
      useCallback(callback: unknown) {
        cursor++;
        return callback;
      },
      useContext() {
        cursor++;
        return context;
      },
      useEffect(callback: () => void, deps?: unknown[]) {
        const index = cursor++;
        const previous = effects.get(index);
        if (!previous || changed(deps, previous.deps)) {
          const effect = { callback, deps };
          effects.set(index, effect);
          pending.push(effect);
        }
      },
    };
    const internals = (React as unknown as { __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown } })
      .__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
    const previousDispatcher = internals.H;
    internals.H = dispatcher;

    const render = () => {
      cursor = 0;
      pending = [];
      const tree = VvshCompose() as ReactTypes.ReactNode;
      const runEffects = () => {
        const current = pending;
        pending = [];
        for (const effect of current) effect.callback();
      };
      return { tree, runEffects };
    };
    const visit = (node: ReactTypes.ReactNode, predicate: (props: Record<string, unknown>) => boolean): Record<string, unknown> | undefined => {
      if (Array.isArray(node)) {
        for (const child of node) {
          const found = visit(child, predicate);
          if (found) return found;
        }
        return undefined;
      }
      if (!React.isValidElement(node)) return undefined;
      const props = node.props as Record<string, unknown>;
      if (predicate(props)) return props;
      return visit(props.children as ReactTypes.ReactNode, predicate);
    };

    try {
      let frame = render();
      frame.runEffects();
      await settle();
      frame = render();
      frame.runEffects();
      const fileInput = visit(frame.tree, (props) => props.type === 'file');
      assert.ok(fileInput, 'the video picker is rendered');
      (fileInput.onChange as (event: unknown) => void)({ target: { files: [new File(['video'], 'clip.webm', { type: 'video/webm' })] } });
      await settle(5);
      frame = render();
      frame.runEffects();

      // Avoid generating preview images; this test is about publish orchestration.
      const previewInput = visit(frame.tree, (props) => props.type === 'number' && props.value === 10);
      if (previewInput) {
        (previewInput.onChange as (event: unknown) => void)({ target: { value: '0' } });
        frame = render();
        frame.runEffects();
      }
      const publish = visit(frame.tree, (props) => props.children === 'Process & publish');
      assert.ok(publish, 'the local Process & publish button is rendered');
      (publish.onClick as () => void)();

      // Hold the first finish response so the job is observably working when the resume
      // effect runs. Before the guard, this render started local-2 while local-1 was open.
      for (let attempt = 0; attempt < 50 && finishes === 0; attempt++) await settle(1);
      assert.equal(finishes, 1, 'the first local upload reached its finish request');
      frame = render();
      frame.runEffects();
      await settle(10);
      assert.equal(sessions, 1, 'working state must not start a second local upload/CID');

      for (const release of releaseFinishes.splice(0)) release();
      await settle(5);
      assert.equal(sessions, 1, 'completion does not trigger a resumed duplicate either');
    } finally {
      for (const release of releaseFinishes.splice(0)) release();
      internals.H = previousDispatcher;
      setLocalHandler(null);
    }
  });
});
