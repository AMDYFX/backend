/**
 * Config-bound keyrings for secrets encrypted at rest.
 *
 * Each secret family has one active write key plus optional legacy
 * decrypt-only keys so a key rotation never requires every row to change
 * atomically with a single environment update. See docs/secret-key-rotation.md.
 */
import { config } from "../config.js";
import { buildKeyring, parseKeyList, type SecretKeyring } from "../utils/crypto.js";

export interface KeyConfig {
  SIGNING_SECRET_KEY?: string;
  SIGNING_SECRET_LEGACY_KEYS?: string;
  WEBHOOK_ENCRYPTION_KEY?: string;
  WEBHOOK_ENCRYPTION_LEGACY_KEYS?: string;
}

function resolveKeyring(
  activeKey: string | undefined,
  legacyKeys: string | undefined,
): SecretKeyring | null {
  const normalizedActiveKey = activeKey?.trim();
  if (!normalizedActiveKey) {
    return null;
  }
  return buildKeyring(normalizedActiveKey, parseKeyList(legacyKeys));
}

/** Keyring for per-publisher signing secrets; null when SIGNING_SECRET_KEY is unset or blank. */
export function signingKeyring(cfg: KeyConfig = config): SecretKeyring | null {
  return resolveKeyring(cfg.SIGNING_SECRET_KEY, cfg.SIGNING_SECRET_LEGACY_KEYS);
}

/** Keyring for webhook secrets; null when WEBHOOK_ENCRYPTION_KEY is unset or blank. */
export function webhookKeyring(cfg: KeyConfig = config): SecretKeyring | null {
  return resolveKeyring(cfg.WEBHOOK_ENCRYPTION_KEY, cfg.WEBHOOK_ENCRYPTION_LEGACY_KEYS);
}