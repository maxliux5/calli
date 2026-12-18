import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Non-secret identity fields only. appSecret is deliberately never read into the result. */
export interface LarkCliProfile {
  name: string;
  appId: string;
  brand: string;
  hasSecret: boolean;
  isDefault: boolean;
  userOpenId?: string;
}

export interface LarkCliProfiles {
  profiles: LarkCliProfile[];
  defaultProfile: string | null;
}

export const LARK_CLI_CONFIG_ENV = 'CALLI_LARK_CLI_CONFIG';

function configPath(override?: string): string {
  return override?.trim()
    || process.env[LARK_CLI_CONFIG_ENV]?.trim()
    || process.env.CALLI_LARK_CONFIG?.trim()
    || process.env.LARK_CLI_CONFIG?.trim()
    || join(homedir(), '.lark-cli', 'config.json');
}

function safeToken(value: unknown, max = 128): string {
  return typeof value === 'string' && value.length <= max && !/[\r\n\0]/.test(value) ? value.trim() : '';
}

function profileFrom(value: unknown, fallbackName: string, isDefault: boolean): LarkCliProfile | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const appId = safeToken(row.appId);
  if (!appId) return null;
  const name = safeToken(row.name) || fallbackName;
  const brand = safeToken(row.brand, 32) || 'unknown';
  const users = Array.isArray(row.users) ? row.users : [];
  const firstUser = users.find((user) => user && typeof user === 'object' && !Array.isArray(user)) as Record<string, unknown> | undefined;
  const userOpenId = safeToken(firstUser?.userOpenId, 128);
  return {
    name,
    appId,
    brand,
    hasSecret: Boolean(row.appSecret),
    isDefault: isDefault || row.default === true || row.isDefault === true,
    ...(userOpenId ? { userOpenId } : {}),
  };
}

/**
 * Reads the lark-cli config for profile discovery. Only a fixed allowlist of non-secret fields
 * crosses this function; malformed or unreadable configs yield an empty list, never file contents.
 */
export function readLarkCliProfiles(pathOverride?: string): LarkCliProfiles {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(configPath(pathOverride), 'utf8'));
  } catch {
    return { profiles: [], defaultProfile: null };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { profiles: [], defaultProfile: null };
  const root = parsed as Record<string, unknown>;
  const defaultName = safeToken(root.defaultProfile) || null;
  const profiles: LarkCliProfile[] = [];

  if (Array.isArray(root.apps)) {
    root.apps.forEach((app, index) => {
      // The unnamed entry is the ambient/default profile; named entries are selected with --profile.
      const name = app && typeof app === 'object' && !Array.isArray(app) ? safeToken((app as Record<string, unknown>).name) : '';
      const profile = profileFrom(app, 'default', !name || name === 'default' || name === defaultName || (!defaultName && index === 0 && !name));
      if (profile) profiles.push(profile);
    });
  } else if (root.profiles && typeof root.profiles === 'object' && !Array.isArray(root.profiles)) {
    for (const [name, value] of Object.entries(root.profiles as Record<string, unknown>)) {
      const profile = profileFrom(value, name, name === 'default' || name === defaultName);
      if (profile) profiles.push(profile);
    }
  }

  return { profiles, defaultProfile: profiles.find((p) => p.isDefault)?.name ?? defaultName };
}

export function larkCliProfile(name: string, pathOverride?: string): LarkCliProfile | null {
  const wanted = name.trim() || 'default';
  return readLarkCliProfiles(pathOverride).profiles.find((p) => p.name === wanted || (wanted === 'default' && p.isDefault)) ?? null;
}
