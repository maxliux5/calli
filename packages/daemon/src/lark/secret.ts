import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';

/**
 * Local AES-256-GCM sealing for third-party bot credentials (such as Feishu App Secret).
 * The 32-byte master key lives in `<dataDir>/secret.key` with mode 0600 and is never logged
 * or returned over HTTP.
 */
const SEAL_PREFIX = 'gcm:v1:';

export class SecretBox {
  private cachedKey: Buffer | null = null;
  private readonly keyPath: string;

  constructor(dataDir: string) {
    this.keyPath = join(dataDir, 'secret.key');
  }

  private key(): Buffer {
    if (this.cachedKey) return this.cachedKey;
    if (existsSync(this.keyPath)) {
      const raw = readFileSync(this.keyPath, 'utf8').trim();
      const buf = Buffer.from(raw, 'hex');
      if (buf.length === 32) {
        this.cachedKey = buf;
        return buf;
      }
    }
    mkdirSync(dirname(this.keyPath), { recursive: true });
    const fresh = randomBytes(32);
    writeFileSync(this.keyPath, fresh.toString('hex') + '\n', { mode: 0o600 });
    try { chmodSync(this.keyPath, 0o600); } catch { /* Windows / restricted fs */ }
    this.cachedKey = fresh;
    return fresh;
  }

  seal(plaintext: string): string {
    if (!plaintext) return '';
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key(), iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${SEAL_PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
  }

  unseal(sealed: string): string {
    if (!sealed) return '';
    if (!sealed.startsWith(SEAL_PREFIX)) return '';
    const parts = sealed.slice(SEAL_PREFIX.length).split(':');
    if (parts.length !== 3) return '';
    try {
      const iv = Buffer.from(parts[0], 'base64');
      const tag = Buffer.from(parts[1], 'base64');
      const data = Buffer.from(parts[2], 'base64');
      const decipher = createDecipheriv('aes-256-gcm', this.key(), iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    } catch {
      return '';
    }
  }
}
