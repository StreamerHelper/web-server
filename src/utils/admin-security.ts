import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { getConfig, getConfigPath } from '../config/loader';

export const ADMIN_SESSION_COOKIE = 'sh_oss_session';
export const MIN_ADMIN_PASSWORD_LENGTH = 6;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 天

interface StoredAdminAuth {
  version: 1;
  salt: string;
  hash: string;
  updatedAt: number;
}

export function resolveSecurityStateDir(): string {
  const envDir = process.env.SECURITY_STATE_DIR?.trim();
  if (envDir) {
    return envDir;
  }
  const configDir = getConfig().security?.stateDir?.trim();
  if (configDir) {
    return configDir;
  }
  return path.join(path.dirname(getConfigPath()), 'state');
}

function getAdminAuthFilePath(): string {
  return path.join(resolveSecurityStateDir(), 'admin-auth.json');
}

function getSessionSecretFilePath(): string {
  return path.join(resolveSecurityStateDir(), 'session-secret.txt');
}

function ensureStateDir(): void {
  const dir = resolveSecurityStateDir();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

export function isAdminAuthEnabled(): boolean {
  const raw = process.env.ADMIN_AUTH_ENABLED?.trim().toLowerCase();
  if (raw === 'false' || raw === '0') {
    return false;
  }
  if (raw === 'true' || raw === '1') {
    return true;
  }
  if (process.env.NODE_ENV === 'test') {
    return false;
  }
  return getConfig().security?.authEnabled !== false;
}

export function isTrustProxyEnabled(): boolean {
  if (process.env.TRUST_PROXY !== undefined) {
    return process.env.TRUST_PROXY === 'true';
  }
  return Boolean(getConfig().security?.trustProxy);
}

function hashPassword(password: string, saltHex: string): string {
  return crypto
    .scryptSync(password, Buffer.from(saltHex, 'hex'), 64)
    .toString('hex');
}

function readStoredAuth(): StoredAdminAuth | null {
  const filePath = getAdminAuthFilePath();
  if (!fs.existsSync(filePath)) {
    const envPassword = process.env.ADMIN_PASSWORD?.trim();
    if (envPassword && envPassword.length >= MIN_ADMIN_PASSWORD_LENGTH) {
      saveAdminPassword(envPassword);
      return readStoredAuthFromDisk(filePath);
    }
    return null;
  }
  return readStoredAuthFromDisk(filePath);
}

function readStoredAuthFromDisk(filePath: string): StoredAdminAuth | null {
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<StoredAdminAuth>;
    if (
      parsed &&
      typeof parsed.salt === 'string' &&
      typeof parsed.hash === 'string' &&
      typeof parsed.updatedAt === 'number'
    ) {
      return {
        version: 1,
        salt: parsed.salt,
        hash: parsed.hash,
        updatedAt: parsed.updatedAt,
      };
    }
  } catch {
    return null;
  }
  return null;
}

export function isAdminPasswordConfigured(): boolean {
  return readStoredAuth() !== null;
}

export function saveAdminPassword(password: string): void {
  if (
    typeof password !== 'string' ||
    password.length < MIN_ADMIN_PASSWORD_LENGTH
  ) {
    throw new Error(
      `管理员密码长度至少为 ${MIN_ADMIN_PASSWORD_LENGTH} 位`
    );
  }
  ensureStateDir();
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = hashPassword(password, salt);
  const record: StoredAdminAuth = {
    version: 1,
    salt,
    hash,
    updatedAt: Date.now(),
  };
  const filePath = getAdminAuthFilePath();
  fs.writeFileSync(filePath, `${JSON.stringify(record, null, 2)}\n`, {
    encoding: 'utf-8',
    mode: 0o600,
  });
}

export function verifyAdminPassword(password: string): boolean {
  if (typeof password !== 'string' || !password) {
    return false;
  }
  const stored = readStoredAuth();
  if (!stored) {
    return false;
  }
  const candidate = Buffer.from(hashPassword(password, stored.salt), 'hex');
  const expected = Buffer.from(stored.hash, 'hex');
  if (candidate.length !== expected.length) {
    return false;
  }
  return crypto.timingSafeEqual(candidate, expected);
}

function getSessionSecret(): string {
  const fromEnv = process.env.ADMIN_SESSION_SECRET?.trim();
  if (fromEnv && fromEnv.length >= 16) {
    return fromEnv;
  }
  const fromConfig = getConfig().security?.sessionSecret?.trim();
  if (fromConfig && fromConfig.length >= 16) {
    return fromConfig;
  }
  const secretPath = getSessionSecretFilePath();
  if (fs.existsSync(secretPath)) {
    const existing = fs.readFileSync(secretPath, 'utf-8').trim();
    if (existing.length >= 16) {
      return existing;
    }
  }
  ensureStateDir();
  const generated = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(secretPath, `${generated}\n`, {
    encoding: 'utf-8',
    mode: 0o600,
  });
  return generated;
}

function signPayload(payload: string): string {
  return crypto
    .createHmac('sha256', getSessionSecret())
    .update(payload)
    .digest('hex');
}

export function createAdminSessionToken(now = Date.now()): string {
  const nonce = crypto.randomBytes(12).toString('hex');
  const payload = `${now}.${nonce}`;
  const sig = signPayload(payload);
  return `${payload}.${sig}`;
}

export function verifyAdminSessionToken(
  token: string | undefined | null,
  now = Date.now()
): boolean {
  if (!token || typeof token !== 'string') {
    return false;
  }
  const stored = readStoredAuth();
  if (!stored) {
    return false;
  }
  const parts = token.split('.');
  if (parts.length !== 3) {
    return false;
  }
  const [issuedAtRaw, nonce, providedSig] = parts;
  const issuedAt = Number(issuedAtRaw);
  if (
    !Number.isFinite(issuedAt) ||
    issuedAt <= 0 ||
    !nonce ||
    !/^[a-f0-9]{64}$/i.test(providedSig)
  ) {
    return false;
  }
  if (now - issuedAt > SESSION_TTL_MS || issuedAt > now + 5 * 60 * 1000) {
    return false;
  }
  // 密码重置/修改后自动令旧会话失效
  if (issuedAt < stored.updatedAt - 1000) {
    return false;
  }
  const expectedSig = signPayload(`${issuedAtRaw}.${nonce}`);
  const a = Buffer.from(providedSig, 'hex');
  const b = Buffer.from(expectedSig, 'hex');
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

export function shouldUseSecureCookie(ctx: {
  secure?: boolean;
  get?: (field: string) => string;
}): boolean {
  if (ctx.secure) {
    return true;
  }
  if (isTrustProxyEnabled() && typeof ctx.get === 'function') {
    const proto = (ctx.get('x-forwarded-proto') || '').split(',')[0].trim();
    return proto.toLowerCase() === 'https';
  }
  return false;
}

export const ADMIN_SESSION_TTL_MS = SESSION_TTL_MS;
