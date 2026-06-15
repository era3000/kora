import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { logger } from './logger.js';
import type { IAsyncDatabase } from './async-database.js';
import type { StoredPasskey } from './two-factor.js';

const SCOPE = 'admin-auth';
const BCRYPT_ROUNDS = 12;

export class AdminAuth {
  constructor(private db: IAsyncDatabase) { }

  async initialize(): Promise<void> {
    await this.db.exec(`
      CREATE TABLE IF NOT EXISTS admin_credentials (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        username TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);
  }

  async hasCredentials(): Promise<boolean> {
    const row = await this.db.get('SELECT id FROM admin_credentials WHERE id = 1');
    return !!row;
  }

  async setCredentials(username: string, password: string): Promise<void> {
    const hash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    const now = new Date().toISOString();

    await this.db.run(`
      INSERT INTO admin_credentials (id, username, password_hash, created_at, updated_at)
      VALUES (1, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET username = excluded.username, password_hash = excluded.password_hash, updated_at = excluded.updated_at
    `, username, hash, now, now);

    logger.info(SCOPE, `Admin credentials set for user "${username}"`);
  }

  async verify(username: string, password: string): Promise<boolean> {
    const row = await this.db.get<{ username: string; password_hash: string }>(
      'SELECT username, password_hash FROM admin_credentials WHERE id = 1'
    );

    if (!row) return false;
    if (row.username !== username) return false;
    return bcrypt.compare(password, row.password_hash);
  }

  async getUsername(): Promise<string | null> {
    const row = await this.db.get<{ username: string }>(
      'SELECT username FROM admin_credentials WHERE id = 1'
    );
    return row?.username ?? null;
  }

  // ── 2FA ──

  async has2FA(): Promise<boolean> {
    return (await this.get2FAMethod()) !== null;
  }

  async get2FAMethod(): Promise<'totp' | 'passkey' | null> {
    const row = await this.db.get<{ method: string; totp_verified: number }>(
      'SELECT method, totp_verified FROM admin_2fa WHERE id = 1'
    );
    if (!row) return null;
    if (row.method === 'totp' && !row.totp_verified) return null;
    if (row.method === 'passkey') {
      const pkCount = await this.db.get<{ cnt: number }>(
        'SELECT COUNT(*) as cnt FROM admin_passkeys'
      );
      if (!pkCount!.cnt) return null;
    }
    return row.method as 'totp' | 'passkey';
  }

  async getTotpSecret(): Promise<string | null> {
    const row = await this.db.get<{ totp_secret: string }>(
      'SELECT totp_secret FROM admin_2fa WHERE id = 1 AND method = \'totp\' AND totp_verified = 1'
    );
    return row?.totp_secret ?? null;
  }

  async setupTotp(secret: string): Promise<void> {
    const now = new Date().toISOString();
    await this.db.run(`
      INSERT INTO admin_2fa (id, method, totp_secret, totp_verified, created_at, updated_at)
      VALUES (1, 'totp', ?, 0, ?, ?)
      ON CONFLICT(id) DO UPDATE SET method = 'totp', totp_secret = excluded.totp_secret, totp_verified = 0, updated_at = excluded.updated_at
    `, secret, now, now);
  }

  async verifyAndActivateTotp(): Promise<void> {
    await this.db.run(
      'UPDATE admin_2fa SET totp_verified = 1, updated_at = ? WHERE id = 1',
      new Date().toISOString()
    );
    logger.info(SCOPE, 'Admin TOTP 2FA activated');
  }

  async setupPasskeyMethod(): Promise<void> {
    const now = new Date().toISOString();
    await this.db.run(`
      INSERT INTO admin_2fa (id, method, totp_secret, totp_verified, created_at, updated_at)
      VALUES (1, 'passkey', NULL, 0, ?, ?)
      ON CONFLICT(id) DO UPDATE SET method = 'passkey', totp_secret = NULL, totp_verified = 0, updated_at = excluded.updated_at
    `, now, now);
    logger.info(SCOPE, 'Admin Passkey 2FA method set');
  }

  async savePasskey(passkey: StoredPasskey): Promise<void> {
    const id = crypto.randomUUID();
    await this.db.run(`
      INSERT INTO admin_passkeys (id, credential_id, public_key, counter, transports, device_name, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `,
      id, passkey.credentialId, passkey.publicKey, passkey.counter,
      passkey.transports ? JSON.stringify(passkey.transports) : null,
      passkey.deviceName ?? null, new Date().toISOString(),
    );
    logger.info(SCOPE, `Admin passkey saved: ${id}`);
  }

  async getPasskeys(): Promise<StoredPasskey[]> {
    const rows = await this.db.all<{ credential_id: string; public_key: Buffer; counter: number; transports: string | null; device_name: string | null }>(
      'SELECT credential_id, public_key, counter, transports, device_name FROM admin_passkeys'
    );
    return rows.map(r => ({
      credentialId: r.credential_id,
      publicKey: Buffer.from(r.public_key),
      counter: r.counter,
      transports: r.transports ? JSON.parse(r.transports) : undefined,
      deviceName: r.device_name ?? undefined,
    }));
  }

  async updatePasskeyCounter(credentialId: string, newCounter: number): Promise<void> {
    await this.db.run(
      'UPDATE admin_passkeys SET counter = ? WHERE credential_id = ?',
      newCounter, credentialId
    );
  }

  async clear2FA(): Promise<void> {
    await this.db.run('DELETE FROM admin_2fa WHERE id = 1');
    await this.db.run('DELETE FROM admin_passkeys');
    logger.info(SCOPE, 'Admin 2FA cleared');
  }
}
