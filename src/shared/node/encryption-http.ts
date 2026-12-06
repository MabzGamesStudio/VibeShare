// The HTTP side of node encryption: opens an encrypted request before routing
// and installs the matching encrypted response. Shared by BaseNode and the
// developer's malicious test nodes, so both exercise the same wire behavior.
import {
  createServerCipher,
  encryptionScheme,
  requestAad,
  responseAad,
  type EncryptionConfig,
} from '../encryption.js';
import type { EncryptionInfo } from '../protocol.js';
import { HttpError, installResponseEncryption, readRawBody, setDecryptedBody, type Ctx } from './http.js';
import type { NodeEncryptionKeys } from './encryption-keys.js';

export interface EncryptionPrepareOptions {
  /** The node's current policy (read per request, so config changes apply at once). */
  config: () => EncryptionConfig;
  keys: NodeEncryptionKeys;
  /** Paths that stay public: node info, the operator console, public web surfaces. */
  isPublicPath(path: string): boolean;
}

/** What a node publishes in its signed /v1/info. */
export function encryptionInfo(config: EncryptionConfig, keys: NodeEncryptionKeys): EncryptionInfo {
  const keyIds = Object.keys(config.preSharedKeys);
  return {
    schemes: keys.availableSchemes(config.allowed, keyIds),
    required: true,
    keys: keys.publicKeys(config.allowed),
    keyIds,
  };
}

/**
 * Opens an encrypted request before routing and installs the matching response
 * encryption. A peer that picks a scheme this node does not allow is turned
 * away: nodes only communicate when they share an encryption scheme.
 */
export async function prepareEncryptedRequest(ctx: Ctx, options: EncryptionPrepareOptions): Promise<void> {
  const path = ctx.url.pathname;
  if (options.isPublicPath(path)) return;
  const config = options.config();
  const rawScheme = ctx.req.headers['x-vs-encryption'];
  const schemeId = (Array.isArray(rawScheme) ? rawScheme[0] : rawScheme)?.trim();
  if (!schemeId) {
    // There is no plaintext fallback: this build only speaks encrypted schemes.
    throw new HttpError(403, 'encryption_required', 'This node only accepts encrypted requests');
  }
  const scheme = encryptionScheme(schemeId);
  if (!scheme || !config.allowed.includes(schemeId)) {
    throw new HttpError(403, 'encryption_mismatch', `This node does not allow the encryption scheme ${schemeId}`);
  }
  const header = (name: string): string | undefined => {
    const value = ctx.req.headers[name];
    return Array.isArray(value) ? value[0] : value;
  };
  const declared = Number(ctx.req.headers['content-length'] ?? 0);
  const hasBody = declared > 0 || ctx.req.headers['transfer-encoding'] !== undefined;
  if (hasBody && header('x-vs-encrypted') !== '1') {
    throw new HttpError(403, 'encryption_required', 'The request body must be encrypted with the selected scheme');
  }
  const cipher = await createServerCipher({
    schemeId,
    getHeader: header,
    privateKey: async (component) => options.keys.privateKey(component),
    preSharedKeys: config.preSharedKeys,
  }).catch((error: unknown) => {
    throw new HttpError(403, 'encryption_error', (error as Error).message);
  });
  if (header('x-vs-encrypted') === '1') {
    const raw = await readRawBody(ctx.req, 4 * 1024 * 1024 * 1024);
    const plain = await cipher
      .openRequestBody(raw, requestAad(ctx.req.method ?? 'GET', path))
      .catch((error: unknown) => {
        throw new HttpError(403, 'encryption_error', (error as Error).message);
      });
    setDecryptedBody(ctx.req, Buffer.from(plain));
    const originalType = header('x-vs-encryption-type');
    if (originalType) ctx.req.headers['content-type'] = originalType;
    ctx.req.headers['content-length'] = String(plain.length);
  }
  if (cipher.encrypted) {
    installResponseEncryption(ctx.res, scheme.id, cipher.responseEncoder(responseAad(ctx.req.method ?? 'GET', path)));
  }
}