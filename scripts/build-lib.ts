// Shared plumbing for the build scripts.
//
// `npm run build`, `npm run build:node` and `npm run build:web` run the same stages
// through this module so their commands, caches and failure handling cannot drift
// apart. Stages are spawned as `node <entry> ...args` rather than through npm or a
// shell: that avoids shell quoting differences (Windows included) and one npm startup
// per stage, and a stage's exit status maps directly to the result.
//
// `npm run build` compiles the server alongside the GUI type-check, then bundles the
// GUI and the web client in parallel once both have passed. The bundles wait for the
// server compile and the GUI type-check so a failed compile or type error never
// publishes a fresh GUI or web bundle (the old sequential chain also stopped before
// bundling when either one failed). Stages that write the same files declare a
// dependency and wait. Set VIBESHARE_BUILD_JOBS to override the worker count (1-8).
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join, resolve } from 'node:path';

export const ROOT = resolve(import.meta.dirname, '..');
export const GUI_ROOT = join(ROOT, 'gui');

const NODE_TSC = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
const GUI_TSC = join(GUI_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
const GUI_VITE = join(GUI_ROOT, 'node_modules', 'vite', 'bin', 'vite.js');

// Incremental TypeScript caches. `npm run clean` removes both directories; the build
// never writes them into dist/ or gui/dist/, so build outputs stay byte-for-byte
// independent of cache state. gui/tsconfig.json names its own cache file so that
// `npm --prefix gui run typecheck` shares it with the build.
const CACHE_DIR = join(ROOT, 'node_modules', '.cache', 'vibeshare');
const NODE_BUILD_INFO = join(CACHE_DIR, 'tsconfig.build.tsbuildinfo');

const MAX_JOBS = 8;
const DEFAULT_MAX_JOBS = 4;

export interface Stage {
  /** Unique name, also used in `dependsOn`. */
  name: string;
  /** Human-readable command, for the build log only. */
  command: string;
  /** JavaScript entry point, run with the current Node executable (works on Windows too). */
  entry: string;
  /** Arguments passed after the entry point. */
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  /** Names of stages that must finish successfully before this one starts. */
  dependsOn?: string[];
  /** Let this stage run to completion when another stage fails (default: cancel it). */
  killOnFailure?: boolean;
}

/**
 * Compiles src/ to dist/ for the server, CLI and binaries.
 *
 * Incremental emit trusts the files listed in the build info. `npm run clean` removes
 * both dist/ and the cache, but if dist/ disappears any other way (manual rm, an
 * external clean, a partial checkout) the cache is discarded so that this compile
 * emits everything again. Without the guard a release archive could be built from an
 * empty or partial dist/ that tsc considered up to date.
 */
export function nodeBuildStage(): Stage {
  if (!existsSync(join(ROOT, 'dist', 'cli.js'))) rmSync(NODE_BUILD_INFO, { force: true });
  return {
    name: 'build:node',
    command: 'tsc -p tsconfig.json',
    cwd: ROOT,
    entry: NODE_TSC,
    args: ['-p', 'tsconfig.json', '--incremental', '--tsBuildInfoFile', NODE_BUILD_INFO],
    // The bundles wait for this stage, so if the GUI type-check fails while this
    // compile is still running, let it finish: the old chain also ran build:node to
    // completion before the GUI type-check, and a half-written dist/ is worse than a
    // fresh one. Other running stages still fail fast.
    killOnFailure: false,
  };
}

/** Type-checks the GUI. gui/tsconfig.json is incremental and noEmit. */
export function guiTypecheckStage(): Stage {
  return {
    name: 'build:gui (typecheck)',
    command: 'tsc -p tsconfig.json',
    cwd: GUI_ROOT,
    entry: GUI_TSC,
    args: ['-p', 'tsconfig.json'],
  };
}

/**
 * Bundles the GUI into gui/dist. Vite does not type-check, so this waits for
 * guiTypecheckStage: the old `tsc --noEmit && vite build` never replaced gui/dist
 * when the type-check failed, and neither does this. Callers that also run
 * nodeBuildStage must pass it in extraDependsOn so a failed server compile cannot
 * replace gui/dist either; `npm run build` does.
 */
export function guiBundleStage(extraDependsOn: string[] = []): Stage {
  return {
    name: 'build:gui (vite)',
    command: 'vite build',
    cwd: GUI_ROOT,
    entry: GUI_VITE,
    args: ['build'],
    dependsOn: ['build:gui (typecheck)', ...extraDependsOn],
  };
}

/** Default web output directory: VIBESHARE_WEB_OUT (relative to the repo root) or distribution/web. */
export function webOutDir(): string {
  const configured = process.env.VIBESHARE_WEB_OUT?.trim();
  return configured ? resolve(ROOT, configured) : join(ROOT, 'distribution', 'web');
}

/**
 * Builds the static web client into `out`.
 *
 * The page build waits for the GUI type-check for the same reason as the GUI bundle,
 * and because it clears its output directory (`emptyOutDir: true`). `out` is the only
 * destination: a failed build cannot leave a half-updated distribution/web behind
 * from this stage alone. Callers must include guiTypecheckStage; callers that also
 * run nodeBuildStage must pass it in extraDependsOn so a failed server compile
 * cannot replace distribution/web either (`npm run build` does).
 *
 * The service worker is a separate Vite build because the web page build clears that
 * directory; it must run after the page build or sw.js gets deleted. The two builds
 * share one destination, so they never run in parallel.
 */
export function webStages(out = webOutDir(), extraDependsOn: string[] = []): Stage[] {
  const env = { VIBESHARE_WEB_OUT: out };
  return [
    {
      name: 'build:web (main)',
      command: 'vite build -c vite.web.config.ts',
      cwd: GUI_ROOT,
      entry: GUI_VITE,
      args: ['build', '-c', 'vite.web.config.ts'],
      env,
      dependsOn: ['build:gui (typecheck)', ...extraDependsOn],
    },
    {
      name: 'build:web (service worker)',
      command: 'vite build -c vite.sw.config.ts',
      cwd: GUI_ROOT,
      entry: GUI_VITE,
      args: ['build', '-c', 'vite.sw.config.ts'],
      env,
      dependsOn: ['build:web (main)'],
    },
  ];
}

interface StageResult {
  stage: Stage;
  ok: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
  durationMs: number;
  stdout: string;
  stderr: string;
  spawnError?: string;
  /** Stopped because another stage failed; its partial output is not worth showing. */
  cancelled: boolean;
}

interface RunningStage {
  stage: Stage;
  child: ChildProcess;
  cancelled: boolean;
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

function printResult(result: StageResult): void {
  const { stage } = result;
  if (result.cancelled) {
    console.log(`\n[${stage.name}] cancelled after another stage failed`);
    return;
  }
  let status: string;
  if (result.ok) status = 'done';
  else if (result.spawnError) status = `failed to start (${result.spawnError})`;
  else if (result.signal) status = `failed (signal ${result.signal})`;
  else status = `failed (exit ${result.code ?? 'unknown'})`;
  console.log(`\n[${stage.name}] ${stage.command} — ${status} in ${seconds(result.durationMs)}`);
  const output = `${result.stdout}${result.stderr}`;
  if (output.trim() !== '') console.log(output.trimEnd());
}

function workerCount(stageCount: number): number {
  const fromEnv = Number.parseInt(process.env.VIBESHARE_BUILD_JOBS ?? '', 10);
  if (Number.isFinite(fromEnv) && fromEnv > 0) return Math.min(fromEnv, MAX_JOBS, stageCount);
  return Math.max(1, Math.min(DEFAULT_MAX_JOBS, availableParallelism(), stageCount));
}

/**
 * Runs `stages` with dependency ordering and at most `concurrency` at a time.
 * Stops at the first failure: running stages are killed (unless they set
 * `killOnFailure: false`) and waiting stages are skipped. Returns true when every
 * stage succeeded.
 *
 * Each stage's output is buffered and printed with its status when it exits, so
 * parallel stages do not interleave their logs.
 */
export function runStages(stages: Stage[], options: { concurrency?: number } = {}): Promise<boolean> {
  const names = new Set<string>();
  for (const stage of stages) {
    if (names.has(stage.name)) throw new Error(`Duplicate build stage name: ${stage.name}`);
    names.add(stage.name);
  }
  for (const stage of stages) {
    for (const dependency of stage.dependsOn ?? []) {
      if (!names.has(dependency)) throw new Error(`Stage ${stage.name} depends on unknown stage ${dependency}`);
    }
  }

  const missing = stages.find((stage) => !existsSync(stage.entry));
  if (missing) {
    console.error(`Cannot run ${missing.name}: ${missing.entry} is missing.`);
    console.error('Install dependencies first: npm ci && npm --prefix gui ci');
    return Promise.resolve(false);
  }

  const startedAt = performance.now();
  const concurrency = options.concurrency ?? workerCount(stages.length);

  return new Promise<boolean>((resolve) => {
    const pending = [...stages];
    const running = new Map<string, RunningStage>();
    const okByName = new Map<string, boolean>();
    const results: StageResult[] = [];
    let firstFailure: StageResult | undefined;
    let resolved = false;

    const finish = (result: StageResult): void => {
      const { stage } = result;
      results.push(result);
      printResult(result);
      okByName.set(stage.name, result.ok);

      if (!result.ok && !result.cancelled && !firstFailure) {
        firstFailure = result;
        // Fail fast: nothing else can turn this build green. Stages marked
        // killOnFailure: false drain instead (see nodeBuildStage).
        for (const other of running.values()) {
          if (other.stage.killOnFailure === false) continue;
          other.cancelled = true;
          try {
            other.child.kill();
          } catch {
            // The process already exited; its exit handler will run the bookkeeping.
          }
        }
      }

      startMore();
    };

    const startStage = (stage: Stage): void => {
      console.log(`[${stage.name}] starting ${stage.command}`);
      const stageStartedAt = performance.now();
      let child: ChildProcess;
      try {
        child = spawn(process.execPath, [stage.entry, ...stage.args], {
          cwd: stage.cwd,
          env: { ...process.env, ...stage.env },
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (error) {
        finish({
          stage,
          ok: false,
          code: null,
          signal: null,
          durationMs: performance.now() - stageStartedAt,
          stdout: '',
          stderr: '',
          spawnError: error instanceof Error ? error.message : String(error),
          cancelled: false,
        });
        return;
      }

      const record: RunningStage = { stage, child, cancelled: false };
      running.set(stage.name, record);

      let stdout = '';
      let stderr = '';
      let spawnError: string | undefined;
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr?.on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.on('error', (error) => {
        spawnError = error.message;
      });
      child.on('close', (code, signal) => {
        running.delete(stage.name);
        finish({
          stage,
          ok: code === 0 && !spawnError,
          code,
          signal,
          durationMs: performance.now() - stageStartedAt,
          stdout,
          stderr,
          spawnError,
          cancelled: record.cancelled,
        });
      });
    };

    const startMore = (): void => {
      if (!firstFailure) {
        let launched = true;
        while (launched && running.size < concurrency) {
          launched = false;
          for (let index = 0; index < pending.length; index += 1) {
            const stage = pending[index];
            const ready = (stage.dependsOn ?? []).every((dependency) => okByName.get(dependency) === true);
            if (!ready) continue;
            pending.splice(index, 1);
            startStage(stage);
            launched = true;
            break;
          }
        }
      }

      if (running.size === 0) {
        if (pending.length > 0) {
          const reason = firstFailure ? 'an earlier stage failed' : 'a dependency failed';
          for (const stage of pending.splice(0)) console.log(`[${stage.name}] skipped (${reason})`);
        }
        if (resolved) return;
        resolved = true;
        const total = (performance.now() - startedAt) / 1000;
        if (firstFailure) {
          console.error(`\nBuild failed in ${total.toFixed(1)}s: ${firstFailure.stage.name} did not succeed.`);
        } else {
          const timings = results.map((result) => `${result.stage.name} ${seconds(result.durationMs)}`);
          console.log(`\nBuild finished in ${total.toFixed(1)}s (${timings.join(', ')})`);
        }
        resolve(!firstFailure);
      }
    };

    startMore();
  });
}
