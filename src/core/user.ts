import crypto from 'node:crypto';
import { v4 as uuidv4 } from 'uuid';
import bcrypt from 'bcryptjs';
import { logger } from './logger.js';
import type { IAsyncDatabase } from './async-database.js';
import type { User, UserRole, UserStatus, SubscriptionStatus, RegistrationCode } from './types.js';
import type { StoredPasskey } from './two-factor.js';

const SCOPE = 'user';
const BCRYPT_ROUNDS = 12;
const REG_CODE_TTL_MS = 10 * 60 * 1000;
const VERIFICATION_CODE_TTL_MS = 15 * 60 * 1000;

interface UserRow {
  id: string;
  email: string | null;
  password_hash: string;
  display_name: string | null;
  role: string;
  status: string;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  subscription_status: string;
  subscription_start_date: string | null;
  plan_id: string | null;
  created_at: string;
  last_login_at: string | null;
}

interface RegCodeRow {
  code: string;
  telegram_chat_id: string;
  telegram_username: string | null;
  email: string | null;
  created_at: string;
  expires_at: string;
  used_by_user_id: string | null;
}

function rowToUser(row: UserRow): User {
  return {
    id: row.id,
    email: row.email,
    passwordHash: row.password_hash,
    displayName: row.display_name,
    role: row.role as UserRole,
    status: row.status as UserStatus,
    stripeCustomerId: row.stripe_customer_id,
    stripeSubscriptionId: row.stripe_subscription_id,
    subscriptionStatus: row.subscription_status as SubscriptionStatus,
    subscriptionStartDate: row.subscription_start_date ? new Date(row.subscription_start_date) : null,
    planId: row.plan_id,
    createdAt: new Date(row.created_at),
    lastLoginAt: row.last_login_at ? new Date(row.last_login_at) : null,
  };
}

function rowToRegCode(row: RegCodeRow): RegistrationCode {
  return {
    code: row.code,
    telegramChatId: row.telegram_chat_id,
    telegramUsername: row.telegram_username,
    email: row.email,
    createdAt: new Date(row.created_at),
    expiresAt: new Date(row.expires_at),
    usedByUserId: row.used_by_user_id,
  };
}

export class UserManager {
  private db: IAsyncDatabase;

  constructor(db: IAsyncDatabase) {
    this.db = db;
  }

  async create(email: string, password: string, displayName?: string, role: UserRole = 'user'): Promise<User> {
    const id = uuidv4();
    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    const createdAt = new Date().toISOString();

    await this.db.run(`
      INSERT INTO users (id, email, password_hash, display_name, role, status, subscription_status, created_at)
      VALUES (?, ?, ?, ?, ?, 'active', 'none', ?)
    `, id, email.toLowerCase(), passwordHash, displayName ?? null, role, createdAt);

    logger.info(SCOPE, `Created user ${id} (${email}), role=${role}`);

    return {
      id, email: email.toLowerCase(), passwordHash, displayName: displayName ?? null,
      role, status: 'active', stripeCustomerId: null, stripeSubscriptionId: null,
      subscriptionStatus: 'none', subscriptionStartDate: null, planId: null, createdAt: new Date(createdAt), lastLoginAt: null,
    };
  }

  async authenticate(email: string, password: string): Promise<{ user: User | null; reason?: string }> {
    const row = await this.db.get<UserRow>('SELECT * FROM users WHERE email = ?', email.toLowerCase());

    if (!row) return { user: null, reason: 'invalid_credentials' };

    const valid = await bcrypt.compare(password, row.password_hash);
    if (!valid) return { user: null, reason: 'invalid_credentials' };

    if (row.status === 'suspended') return { user: null, reason: 'suspended' };
    if (row.status === 'pending_verification') return { user: null, reason: 'pending_verification' };

    await this.db.run('UPDATE users SET last_login_at = ? WHERE id = ?', new Date().toISOString(), row.id);

    return { user: rowToUser(row) };
  }

  async getById(id: string): Promise<User | null> {
    const row = await this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', id);
    return row ? rowToUser(row) : null;
  }

  async getByEmail(email: string): Promise<User | null> {
    const row = await this.db.get<UserRow>('SELECT * FROM users WHERE email = ?', email.toLowerCase());
    return row ? rowToUser(row) : null;
  }

  async listAll(): Promise<User[]> {
    const rows = await this.db.all<UserRow>('SELECT * FROM users ORDER BY created_at ASC');
    return rows.map(rowToUser);
  }

  async suspend(userId: string): Promise<void> {
    await this.db.run('UPDATE users SET status = ? WHERE id = ?', 'suspended', userId);
    logger.info(SCOPE, `Suspended user ${userId}`);
  }

  async activate(userId: string): Promise<void> {
    await this.db.run('UPDATE users SET status = ? WHERE id = ?', 'active', userId);
    logger.info(SCOPE, `Activated user ${userId}`);
  }

  async createAnonymousUser(displayName: string): Promise<User> {
    const id = uuidv4();
    const now = new Date().toISOString();
    await this.db.run(
      `INSERT INTO users (id, email, password_hash, display_name, role, status, subscription_status, created_at)
       VALUES (?, NULL, '', ?, 'user', 'active', 'none', ?)`,
      id, displayName, now,
    );
    logger.info(SCOPE, `Created anonymous user ${id} (${displayName})`);
    return (await this.getById(id))!;
  }

  async updatePassword(userId: string, newPassword: string): Promise<void> {
    const passwordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
    await this.db.run('UPDATE users SET password_hash = ? WHERE id = ?', passwordHash, userId);
    logger.info(SCOPE, `Password updated for user ${userId}`);
  }

  async deleteUser(userId: string): Promise<boolean> {
    const user = await this.getById(userId);
    if (!user) return false;

    const workspaces = await this.db.all<{ id: string }>('SELECT id FROM workspaces WHERE owner_user_id = ?', userId);
    const wsIds = workspaces.map(w => w.id);

    await this.db.run('DELETE FROM user_passkeys WHERE user_id = ?', userId);
    await this.db.run('DELETE FROM user_2fa WHERE user_id = ?', userId);
    await this.db.run('DELETE FROM user_sessions WHERE user_id = ?', userId);
    await this.db.run('DELETE FROM verification_codes WHERE user_id = ?', userId);
    await this.db.run('DELETE FROM usage_logs WHERE user_id = ?', userId);
    for (const wsId of wsIds) {
      await this.db.run('DELETE FROM scheduled_tasks WHERE workspace_id = ?', wsId);
      await this.db.run('DELETE FROM sub_agents WHERE workspace_id = ?', wsId);
      await this.db.run('DELETE FROM messages WHERE workspace_id = ?', wsId);
      await this.db.run('DELETE FROM permission_decisions WHERE workspace_id = ?', wsId);
      await this.db.run('DELETE FROM tool_approvals WHERE workspace_id = ?', wsId);
      await this.db.run('DELETE FROM mail_delegations WHERE workspace_id = ?', wsId);
      await this.db.run('DELETE FROM api_chat_sessions WHERE workspace_id = ?', wsId);
      await this.db.run('DELETE FROM workspaces WHERE id = ?', wsId);
    }
    await this.db.run('DELETE FROM identities WHERE user_id = ?', userId);
    await this.db.run('DELETE FROM users WHERE id = ?', userId);

    logger.info(SCOPE, `Deleted user ${userId} (email: ${user.email}, workspaces: ${wsIds.length})`);
    return true;
  }

  async setRole(userId: string, role: UserRole): Promise<void> {
    await this.db.run('UPDATE users SET role = ? WHERE id = ?', role, userId);
    logger.info(SCOPE, `Set role for user ${userId} to ${role}`);
  }

  async updateSubscription(userId: string, data: {
    stripeCustomerId?: string;
    stripeSubscriptionId?: string;
    subscriptionStatus?: SubscriptionStatus;
    subscriptionStartDate?: Date;
    planId?: string;
  }): Promise<void> {
    const sets: string[] = [];
    const params: unknown[] = [];
    if (data.stripeCustomerId !== undefined) { sets.push('stripe_customer_id = ?'); params.push(data.stripeCustomerId); }
    if (data.stripeSubscriptionId !== undefined) { sets.push('stripe_subscription_id = ?'); params.push(data.stripeSubscriptionId); }
    if (data.subscriptionStatus !== undefined) { sets.push('subscription_status = ?'); params.push(data.subscriptionStatus); }
    if (data.subscriptionStartDate !== undefined) { sets.push('subscription_start_date = ?'); params.push(data.subscriptionStartDate.toISOString()); }
    if (data.planId !== undefined) { sets.push('plan_id = ?'); params.push(data.planId); }
    if (sets.length === 0) return;

    params.push(userId);
    await this.db.run(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`, ...params);
    logger.info(SCOPE, `Updated subscription for user ${userId}`);
  }

  async generateRegistrationCode(telegramChatId: string, telegramUsername?: string, email?: string): Promise<string> {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let code = '';
    for (let i = 0; i < 6; i++) {
      code += chars.charAt(Math.floor(Math.random() * chars.length));
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + REG_CODE_TTL_MS);

    const regSql = this.db.dialect === 'postgres'
      ? `INSERT INTO registration_codes (code, telegram_chat_id, telegram_username, email, created_at, expires_at, used_by_user_id)
         VALUES (?, ?, ?, ?, ?, ?, NULL)
         ON CONFLICT (code) DO UPDATE SET telegram_chat_id = EXCLUDED.telegram_chat_id, telegram_username = EXCLUDED.telegram_username,
           email = EXCLUDED.email, created_at = EXCLUDED.created_at, expires_at = EXCLUDED.expires_at, used_by_user_id = NULL`
      : `INSERT OR REPLACE INTO registration_codes (code, telegram_chat_id, telegram_username, email, created_at, expires_at, used_by_user_id)
         VALUES (?, ?, ?, ?, ?, ?, NULL)`;
    await this.db.run(regSql, code, String(telegramChatId), telegramUsername ?? null, email?.toLowerCase() ?? null, now.toISOString(), expiresAt.toISOString());

    logger.info(SCOPE, `Generated registration code ${code} for chat ${telegramChatId}${email ? ` (email: ${email})` : ''}`);
    return code;
  }

  async validateRegistrationCode(code: string): Promise<RegistrationCode | null> {
    const row = await this.db.get<RegCodeRow>('SELECT * FROM registration_codes WHERE code = ?', code.toUpperCase());

    if (!row) return null;

    const regCode = rowToRegCode(row);
    if (regCode.usedByUserId) return null;
    if (new Date() > regCode.expiresAt) return null;

    return regCode;
  }

  async markRegistrationCodeUsed(code: string, userId: string): Promise<void> {
    await this.db.run('UPDATE registration_codes SET used_by_user_id = ? WHERE code = ?', userId, code.toUpperCase());
  }

  async cleanExpiredCodes(): Promise<void> {
    const now = new Date().toISOString();
    await this.db.run('DELETE FROM registration_codes WHERE expires_at < ? AND used_by_user_id IS NULL', now);
  }

  async createPendingVerification(
    email: string, password: string, displayName?: string, role: UserRole = 'user',
  ): Promise<User> {
    const id = uuidv4();
    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    const createdAt = new Date().toISOString();

    await this.db.run(`
      INSERT INTO users (id, email, password_hash, display_name, role, status, subscription_status, created_at)
      VALUES (?, ?, ?, ?, ?, 'pending_verification', 'none', ?)
    `, id, email.toLowerCase(), passwordHash, displayName ?? null, role, createdAt);

    logger.info(SCOPE, `Created pending user ${id} (${email}), awaiting email verification`);

    return {
      id, email: email.toLowerCase(), passwordHash, displayName: displayName ?? null,
      role, status: 'pending_verification', stripeCustomerId: null, stripeSubscriptionId: null,
      subscriptionStatus: 'none', subscriptionStartDate: null, planId: null, createdAt: new Date(createdAt), lastLoginAt: null,
    };
  }

  async activateUser(userId: string): Promise<void> {
    await this.db.run('UPDATE users SET status = ? WHERE id = ?', 'active', userId);
    logger.info(SCOPE, `Activated user ${userId} (email verified)`);
  }

  private generateCode(length = 6): string {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let code = '';
    for (let i = 0; i < length; i++) code += chars.charAt(Math.floor(Math.random() * chars.length));
    return code;
  }

  async generateEmailVerificationCode(userId: string, email: string): Promise<string> {
    const code = this.generateCode();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + VERIFICATION_CODE_TTL_MS);
    const verifSql = this.db.dialect === 'postgres'
      ? `INSERT INTO verification_codes (code, user_id, type, email, created_at, expires_at, used)
         VALUES (?, ?, 'email_verification', ?, ?, ?, 0)
         ON CONFLICT (code) DO UPDATE SET user_id = EXCLUDED.user_id, email = EXCLUDED.email,
           created_at = EXCLUDED.created_at, expires_at = EXCLUDED.expires_at, used = 0`
      : `INSERT OR REPLACE INTO verification_codes (code, user_id, type, email, created_at, expires_at, used)
         VALUES (?, ?, 'email_verification', ?, ?, ?, 0)`;
    await this.db.run(verifSql, code, userId, email.toLowerCase(), now.toISOString(), expiresAt.toISOString());
    logger.info(SCOPE, `Generated email verification code for user ${userId}`);
    return code;
  }

  async validateEmailVerificationCode(code: string): Promise<{ userId: string; email: string } | null> {
    const row = await this.db.get<{ user_id: string; email: string; expires_at: string; used: number }>(
      `SELECT * FROM verification_codes WHERE code = ? AND type = 'email_verification'`,
      code.toUpperCase(),
    );
    if (!row || row.used) return null;
    if (new Date() > new Date(row.expires_at)) return null;
    return { userId: row.user_id, email: row.email };
  }

  async markVerificationCodeUsed(code: string): Promise<void> {
    await this.db.run(
      `UPDATE verification_codes SET used = 1 WHERE code = ?`,
      code.toUpperCase(),
    );
  }

  async generatePasswordResetCode(userId: string, email: string, telegramChatId?: string): Promise<string> {
    const code = this.generateCode();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + VERIFICATION_CODE_TTL_MS);
    const resetSql = this.db.dialect === 'postgres'
      ? `INSERT INTO verification_codes (code, user_id, type, email, telegram_chat_id, created_at, expires_at, used)
         VALUES (?, ?, 'password_reset', ?, ?, ?, ?, 0)
         ON CONFLICT (code) DO UPDATE SET user_id = EXCLUDED.user_id, email = EXCLUDED.email,
           telegram_chat_id = EXCLUDED.telegram_chat_id, created_at = EXCLUDED.created_at,
           expires_at = EXCLUDED.expires_at, used = 0`
      : `INSERT OR REPLACE INTO verification_codes (code, user_id, type, email, telegram_chat_id, created_at, expires_at, used)
         VALUES (?, ?, 'password_reset', ?, ?, ?, ?, 0)`;
    await this.db.run(resetSql, code, userId, email, telegramChatId ?? null, now.toISOString(), expiresAt.toISOString());
    logger.info(SCOPE, `Generated password reset code for user ${userId}`);
    return code;
  }

  async validatePasswordResetCode(code: string): Promise<{ userId: string; email: string } | null> {
    const row = await this.db.get<{ user_id: string; email: string; expires_at: string; used: number }>(
      `SELECT * FROM verification_codes WHERE code = ? AND type = 'password_reset'`,
      code.toUpperCase(),
    );
    if (!row || row.used) return null;
    if (new Date() > new Date(row.expires_at)) return null;
    return { userId: row.user_id, email: row.email };
  }

  async resetPassword(code: string, newPassword: string): Promise<boolean> {
    const valid = await this.validatePasswordResetCode(code);
    if (!valid) return false;

    if (String(newPassword).length < 8) return false;

    const passwordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
    await this.db.run('UPDATE users SET password_hash = ? WHERE id = ?', passwordHash, valid.userId);
    await this.markVerificationCodeUsed(code);
    await this.clear2FA(valid.userId);
    logger.info(SCOPE, `Password reset for user ${valid.userId} (2FA cleared)`);
    return true;
  }

  async getUserByTelegramChatId(chatId: string): Promise<User | null> {
    const identity = await this.db.get<{ user_id: string }>(
      `SELECT user_id FROM identities WHERE channel = 'telegram' AND channel_user_id = ? AND user_id IS NOT NULL`,
      `telegram:${chatId}`,
    );

    if (!identity?.user_id) {
      const identity2 = await this.db.get<{ user_id: string }>(
        `SELECT user_id FROM identities WHERE channel = 'telegram' AND channel_user_id = ? AND user_id IS NOT NULL`,
        chatId,
      );
      if (!identity2?.user_id) return null;
      return this.getById(identity2.user_id);
    }
    return this.getById(identity.user_id);
  }

  async cleanExpiredVerificationCodes(): Promise<void> {
    const now = new Date().toISOString();
    await this.db.run('DELETE FROM verification_codes WHERE expires_at < ? AND used = 0', now);
  }

  // ── 2FA ──

  async has2FA(userId: string): Promise<boolean> {
    return (await this.get2FAMethod(userId)) !== null;
  }

  async get2FAMethod(userId: string): Promise<'totp' | 'passkey' | null> {
    const row = await this.db.get<{ method: string; totp_verified: number }>(
      'SELECT method, totp_verified FROM user_2fa WHERE user_id = ?',
      userId,
    );
    if (!row) return null;
    if (row.method === 'totp' && !row.totp_verified) return null;
    if (row.method === 'passkey') {
      const pkCount = await this.db.get<{ cnt: number }>(
        'SELECT COUNT(*) as cnt FROM user_passkeys WHERE user_id = ?',
        userId,
      );
      if (!pkCount?.cnt) return null;
    }
    return row.method as 'totp' | 'passkey';
  }

  async getTotpSecret(userId: string): Promise<string | null> {
    const row = await this.db.get<{ totp_secret: string }>(
      "SELECT totp_secret FROM user_2fa WHERE user_id = ? AND method = 'totp' AND totp_verified = 1",
      userId,
    );
    return row?.totp_secret ?? null;
  }

  async getPendingTotpSecret(userId: string): Promise<string | null> {
    const row = await this.db.get<{ totp_secret: string }>(
      "SELECT totp_secret FROM user_2fa WHERE user_id = ? AND method = 'totp'",
      userId,
    );
    return row?.totp_secret ?? null;
  }

  async setupTotp(userId: string, secret: string): Promise<void> {
    const now = new Date().toISOString();
    await this.db.run(`
      INSERT INTO user_2fa (user_id, method, totp_secret, totp_verified, created_at, updated_at)
      VALUES (?, 'totp', ?, 0, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET method = 'totp', totp_secret = excluded.totp_secret, totp_verified = 0, updated_at = excluded.updated_at
    `, userId, secret, now, now);
  }

  async verifyAndActivateTotp(userId: string): Promise<void> {
    await this.db.run(
      'UPDATE user_2fa SET totp_verified = 1, updated_at = ? WHERE user_id = ?',
      new Date().toISOString(), userId,
    );
    logger.info(SCOPE, `User ${userId} TOTP 2FA activated`);
  }

  async setupPasskeyMethod(userId: string): Promise<void> {
    const now = new Date().toISOString();
    await this.db.run(`
      INSERT INTO user_2fa (user_id, method, totp_secret, totp_verified, created_at, updated_at)
      VALUES (?, 'passkey', NULL, 0, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET method = 'passkey', totp_secret = NULL, totp_verified = 0, updated_at = excluded.updated_at
    `, userId, now, now);
  }

  async savePasskey(userId: string, passkey: StoredPasskey): Promise<void> {
    const id = crypto.randomUUID();
    await this.db.run(`
      INSERT INTO user_passkeys (id, user_id, credential_id, public_key, counter, transports, device_name, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `,
      id, userId, passkey.credentialId, passkey.publicKey, passkey.counter,
      passkey.transports ? JSON.stringify(passkey.transports) : null,
      passkey.deviceName ?? null, new Date().toISOString(),
    );
  }

  async getPasskeys(userId: string): Promise<StoredPasskey[]> {
    const rows = await this.db.all<{ credential_id: string; public_key: Buffer; counter: number; transports: string | null; device_name: string | null }>(
      'SELECT credential_id, public_key, counter, transports, device_name FROM user_passkeys WHERE user_id = ?',
      userId,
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
      'UPDATE user_passkeys SET counter = ? WHERE credential_id = ?',
      newCounter, credentialId,
    );
  }

  async clear2FA(userId: string): Promise<void> {
    await this.db.run('DELETE FROM user_2fa WHERE user_id = ?', userId);
    await this.db.run('DELETE FROM user_passkeys WHERE user_id = ?', userId);
    logger.info(SCOPE, `User ${userId} 2FA cleared`);
  }
}
