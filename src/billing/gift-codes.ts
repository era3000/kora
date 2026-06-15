import type { IAsyncDatabase } from '../core/async-database.js';
import { v4 as uuidv4 } from 'uuid';
import { logger } from '../core/logger.js';

const SCOPE = 'gift-codes';

export interface GiftCode {
  id: string;
  code: string;
  durationDays: number;
  maxUses: number;
  usedCount: number;
  createdAt: Date;
  expiresAt: Date | null;
  note: string;
  active: boolean;
}

export interface Redemption {
  id: string;
  codeId: string;
  userId: string;
  redeemedAt: Date;
  activatedUntil: Date;
}

interface GiftCodeRow {
  id: string;
  code: string;
  duration_days: number;
  max_uses: number;
  used_count: number;
  created_at: string;
  expires_at: string | null;
  note: string;
  active: number;
}

interface RedemptionRow {
  id: string;
  code_id: string;
  user_id: string;
  redeemed_at: string;
  activated_until: string;
}

function rowToGiftCode(row: GiftCodeRow): GiftCode {
  return {
    id: row.id,
    code: row.code,
    durationDays: row.duration_days,
    maxUses: row.max_uses,
    usedCount: row.used_count,
    createdAt: new Date(row.created_at),
    expiresAt: row.expires_at ? new Date(row.expires_at) : null,
    note: row.note || '',
    active: row.active === 1,
  };
}

function rowToRedemption(row: RedemptionRow): Redemption {
  return {
    id: row.id,
    codeId: row.code_id,
    userId: row.user_id,
    redeemedAt: new Date(row.redeemed_at),
    activatedUntil: new Date(row.activated_until),
  };
}

export class GiftCodeStore {
  private db: IAsyncDatabase;

  constructor(db: IAsyncDatabase) {
    this.db = db;
  }

  async initialize(): Promise<void> {
    await this.db.exec(`
      CREATE TABLE IF NOT EXISTS gift_codes (
        id TEXT PRIMARY KEY,
        code TEXT UNIQUE NOT NULL,
        duration_days INTEGER NOT NULL,
        max_uses INTEGER NOT NULL DEFAULT 1,
        used_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        expires_at TEXT,
        note TEXT DEFAULT '',
        active INTEGER NOT NULL DEFAULT 1
      )
    `);
    await this.db.exec(`
      CREATE TABLE IF NOT EXISTS gift_redemptions (
        id TEXT PRIMARY KEY,
        code_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        redeemed_at TEXT NOT NULL,
        activated_until TEXT NOT NULL,
        FOREIGN KEY (code_id) REFERENCES gift_codes(id),
        FOREIGN KEY (user_id) REFERENCES users(id)
      )
    `);
    await this.db.exec(`CREATE INDEX IF NOT EXISTS idx_gift_code ON gift_codes(code)`);
    await this.db.exec(`CREATE INDEX IF NOT EXISTS idx_redemption_user ON gift_redemptions(user_id)`);
    logger.debug(SCOPE, 'Gift code store initialized');
  }

  async create(opts: {
    code: string;
    durationDays: number;
    maxUses?: number;
    expiresAt?: Date;
    note?: string;
  }): Promise<GiftCode> {
    const id = uuidv4();
    const now = new Date().toISOString();
    await this.db.run(
      `INSERT INTO gift_codes (id, code, duration_days, max_uses, created_at, expires_at, note)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id, opts.code.toUpperCase(), opts.durationDays, opts.maxUses ?? 1,
      now, opts.expiresAt?.toISOString() ?? null, opts.note ?? '',
    );
    logger.info(SCOPE, `Created gift code "${opts.code}" (${opts.durationDays}d, max ${opts.maxUses ?? 1} uses)`);
    return (await this.getById(id))!;
  }

  async getById(id: string): Promise<GiftCode | null> {
    const row = await this.db.get('SELECT * FROM gift_codes WHERE id = ?', id) as GiftCodeRow | undefined;
    return row ? rowToGiftCode(row) : null;
  }

  async getByCode(code: string): Promise<GiftCode | null> {
    const row = await this.db.get('SELECT * FROM gift_codes WHERE code = ?', code.toUpperCase()) as GiftCodeRow | undefined;
    return row ? rowToGiftCode(row) : null;
  }

  async listAll(): Promise<GiftCode[]> {
    const rows = await this.db.all('SELECT * FROM gift_codes ORDER BY created_at DESC') as GiftCodeRow[];
    return rows.map(rowToGiftCode);
  }

  async delete(id: string): Promise<void> {
    await this.db.run('DELETE FROM gift_redemptions WHERE code_id = ?', id);
    await this.db.run('DELETE FROM gift_codes WHERE id = ?', id);
    logger.info(SCOPE, `Deleted gift code ${id}`);
  }

  async setActive(id: string, active: boolean): Promise<void> {
    await this.db.run('UPDATE gift_codes SET active = ? WHERE id = ?', active ? 1 : 0, id);
  }

  async redeem(code: string, userId: string): Promise<{ ok: true; redemption: Redemption } | { ok: false; error: string }> {
    const gc = await this.getByCode(code);
    if (!gc) return { ok: false, error: 'Invalid gift code' };
    if (!gc.active) return { ok: false, error: 'This gift code has been deactivated' };
    if (gc.expiresAt && new Date() > gc.expiresAt) return { ok: false, error: 'This gift code has expired' };
    if (gc.maxUses > 0 && gc.usedCount >= gc.maxUses) return { ok: false, error: 'This gift code has reached its maximum number of uses' };

    const existing = await this.db.get(
      'SELECT * FROM gift_redemptions WHERE code_id = ? AND user_id = ?',
      gc.id, userId,
    ) as RedemptionRow | undefined;
    if (existing) return { ok: false, error: 'You have already redeemed this code' };

    const now = new Date();
    const activatedUntil = new Date(now.getTime() + gc.durationDays * 24 * 60 * 60 * 1000);
    const redemptionId = uuidv4();

    await this.db.run(
      `INSERT INTO gift_redemptions (id, code_id, user_id, redeemed_at, activated_until)
       VALUES (?, ?, ?, ?, ?)`,
      redemptionId, gc.id, userId, now.toISOString(), activatedUntil.toISOString(),
    );
    await this.db.run(
      'UPDATE gift_codes SET used_count = used_count + 1 WHERE id = ?',
      gc.id,
    );

    logger.info(SCOPE, `User ${userId} redeemed code "${gc.code}" — active until ${activatedUntil.toISOString()}`);
    return {
      ok: true,
      redemption: {
        id: redemptionId,
        codeId: gc.id,
        userId,
        redeemedAt: now,
        activatedUntil,
      },
    };
  }

  async getActiveRedemption(userId: string): Promise<Redemption | null> {
    const row = await this.db.get(
      `SELECT * FROM gift_redemptions WHERE user_id = ? AND activated_until > ? ORDER BY activated_until DESC LIMIT 1`,
      userId, new Date().toISOString(),
    ) as RedemptionRow | undefined;
    return row ? rowToRedemption(row) : null;
  }

  async getRedemptionsForCode(codeId: string): Promise<Redemption[]> {
    const rows = await this.db.all(
      'SELECT * FROM gift_redemptions WHERE code_id = ? ORDER BY redeemed_at DESC',
      codeId,
    ) as RedemptionRow[];
    return rows.map(rowToRedemption);
  }

  async getRedemptionsForUser(userId: string): Promise<Redemption[]> {
    const rows = await this.db.all(
      'SELECT * FROM gift_redemptions WHERE user_id = ? ORDER BY redeemed_at DESC',
      userId,
    ) as RedemptionRow[];
    return rows.map(rowToRedemption);
  }

  async hasActiveRedemption(userId: string): Promise<boolean> {
    const r = await this.getActiveRedemption(userId);
    return r !== null;
  }

  async getExpiredRedemptionUserIds(): Promise<string[]> {
    const now = new Date().toISOString();
    const rows = await this.db.all(
      `SELECT DISTINCT r.user_id FROM gift_redemptions r
       WHERE r.activated_until < ?
       AND r.user_id NOT IN (
         SELECT user_id FROM gift_redemptions WHERE activated_until >= ?
       )`,
      now, now,
    ) as Array<{ user_id: string }>;
    return rows.map(r => r.user_id);
  }
}
