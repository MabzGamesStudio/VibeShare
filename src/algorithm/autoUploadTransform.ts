// URL transformers for automatic subscriber-content uploads. User code is untrusted:
// it runs in a fresh V8 context with no Node globals, no host objects passed in, and
// string code generation disabled, under a short timeout.
import { createContext, Script } from 'node:vm';
import type {
  AutoUploadTransformInput,
  AutoUploadTransformRequest,
  AutoUploadTransformResult,
} from '../shared/protocol.js';

export const TRANSFORMER_TIMEOUT_MS = 250;
export const TRANSFORMER_MAX_CODE_LENGTH = 64 * 1024;
const TRANSFORMER_MAX_URL_LENGTH = 4096;

export interface CompiledAutoUploadTransformer {
  readonly code: string;
  /** Runs the user function; may throw a sandbox error or return any value. */
  apply(input: AutoUploadTransformInput): unknown;
}

export type AutoUploadCompileResult =
  | { ok: true; transformer?: CompiledAutoUploadTransformer }
  | { ok: false; error: string };

function describeError(error: unknown): string {
  if (error && typeof error === 'object') {
    const candidate = error as { code?: unknown; name?: unknown; message?: unknown };
    if (candidate.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return `The transformer timed out after ${TRANSFORMER_TIMEOUT_MS} ms`;
    // Errors thrown inside the vm context are from another realm, so `instanceof Error`
    // is false; their message is still the useful text.
    if (typeof candidate.message === 'string' && candidate.message.trim()) return candidate.message;
  }
  const text = String(error ?? '').trim();
  return text || 'The transformer failed';
}

/** A plain http(s) URL string, trimmed; undefined for anything else. */
export function httpUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text || text.length > TRANSFORMER_MAX_URL_LENGTH) return undefined;
  try {
    const url = new URL(text);
    return url.protocol === 'http:' || url.protocol === 'https:' ? text : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Compiles the user's function and checks that `transform` exists. Blank code is the
 * pass-through case and has no compiled transformer. Top-level statements are executed
 * inside the sandbox (under the same timeout); nothing here can reach Node globals.
 */
export function compileAutoUploadTransformer(code: string | undefined): AutoUploadCompileResult {
  if (code !== undefined && typeof code !== 'string') return { ok: false, error: 'The transformer must be JavaScript source text.' };
  const source = code ?? '';
  if (!source.trim()) return { ok: true };
  if (source.length > TRANSFORMER_MAX_CODE_LENGTH) {
    return { ok: false, error: `The transformer is too long (at most ${TRANSFORMER_MAX_CODE_LENGTH} characters).` };
  }
  const context = createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
  try {
    new Script(
      `${source}\n;if (typeof transform !== 'function') throw new Error('The transformer must define function transform(input)');`,
      { filename: 'auto-upload-transformer.js' }
    ).runInContext(context, { timeout: TRANSFORMER_TIMEOUT_MS });
  } catch (error) {
    return { ok: false, error: describeError(error) };
  }
  return {
    ok: true,
    transformer: {
      code: source,
      apply(input) {
        // The input is embedded as a JSON literal so no host object ever enters the
        // sandbox; JSON.stringify neutralises quotes/newlines in user-controlled values.
        return new Script(`transform(${JSON.stringify(input)})`, { filename: 'auto-upload-transformer-call.js' }).runInContext(context, {
          timeout: TRANSFORMER_TIMEOUT_MS,
        });
      },
    },
  };
}

/**
 * Applies a compiled transformer (or the pass-through when there is none) and validates
 * the result as an http(s) URL. Used by both the validate endpoint and each run.
 */
export function applyAutoUploadTransformer(
  transformer: CompiledAutoUploadTransformer | undefined,
  input: AutoUploadTransformInput
): AutoUploadTransformResult {
  let value: unknown;
  if (!transformer) {
    value = input.url;
  } else {
    try {
      value = transformer.apply(input);
    } catch (error) {
      return { ok: false, error: describeError(error) };
    }
  }
  if (typeof value !== 'string') return { ok: false, error: 'The transformer must return an http(s) URL string.' };
  const output = httpUrl(value);
  if (!output) return { ok: false, error: 'The transformer must return an http(s) URL string.' };
  return { ok: true, output };
}

function textField(value: unknown, max: number): string | undefined {
  return typeof value === 'string' ? value.slice(0, max) : undefined;
}

/**
 * Validation for POST /v1/auto-upload/validate: always resolves to a result (compile or
 * test errors are reported as ok:false) and only executes the function when input is
 * supplied.
 */
export function validateAutoUploadTransformer(request: AutoUploadTransformRequest): AutoUploadTransformResult {
  if (!request || typeof request !== 'object') return { ok: false, error: 'A transformer request is required.' };
  const compiled = compileAutoUploadTransformer(request.code);
  if (!compiled.ok) return { ok: false, error: compiled.error };
  if (request.input === undefined) return { ok: true };
  if (!request.input || typeof request.input !== 'object') return { ok: false, error: 'The test input must be an object.' };
  const raw = request.input;
  const input: AutoUploadTransformInput = {
    url: textField(raw.url, TRANSFORMER_MAX_URL_LENGTH) ?? '',
    platform: textField(raw.platform, 64),
    creatorId: textField(raw.creatorId, 512),
    creatorName: textField(raw.creatorName, 512),
    title: textField(raw.title, 1024),
    contentId: textField(raw.contentId, 512),
    contentKey: textField(raw.contentKey, 512),
  };
  if (!input.url.trim()) return { ok: false, error: 'A test URL is required.' };
  return applyAutoUploadTransformer(compiled.transformer, input);
}
