import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AuthController } from '../../src/controller/auth.controller';
import { AdminAuthMiddleware } from '../../src/middleware/admin-auth.middleware';
import {
  ADMIN_SESSION_COOKIE,
  createAdminSessionToken,
  isAdminPasswordConfigured,
  saveAdminPassword,
  verifyAdminPassword,
  verifyAdminSessionToken,
} from '../../src/utils/admin-security';

describe('Lightweight single-admin-password auth', () => {
  let stateDir: string;
  const origEnv = { ...process.env };

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-oss-auth-'));
    process.env.SECURITY_STATE_DIR = stateDir;
    process.env.ADMIN_AUTH_ENABLED = 'true';
    delete process.env.ADMIN_PASSWORD;
    delete process.env.ADMIN_SESSION_SECRET;
  });

  afterEach(() => {
    process.env = { ...origEnv };
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it('requires setup initially, hashes with scrypt, and validates signed cookies', () => {
    expect(isAdminPasswordConfigured()).toBe(false);
    expect(() => saveAdminPassword('12345')).toThrow();

    saveAdminPassword('secret123');
    expect(isAdminPasswordConfigured()).toBe(true);
    expect(verifyAdminPassword('secret123')).toBe(true);
    expect(verifyAdminPassword('wrong-pass')).toBe(false);

    const token = createAdminSessionToken();
    expect(verifyAdminSessionToken(token)).toBe(true);
    expect(verifyAdminSessionToken(`${token}tampered`)).toBe(false);

    // Changing password invalidates previously issued tokens
    const oldToken = createAdminSessionToken(Date.now() - 5000);
    saveAdminPassword('newpass456');
    expect(verifyAdminSessionToken(oldToken)).toBe(false);
    expect(verifyAdminSessionToken(createAdminSessionToken())).toBe(true);
  });

  it('blocks unauthenticated /api/* with 401 and redirects /ui to /login', async () => {
    const middleware = new AdminAuthMiddleware().resolve();

    const apiCtx: any = {
      path: '/api/jobs',
      originalUrl: '/api/jobs',
      cookies: { get: jest.fn(() => undefined) },
      redirect: jest.fn(),
    };
    const next = jest.fn();
    await middleware(apiCtx, next);
    expect(next).not.toHaveBeenCalled();
    expect(apiCtx.status).toBe(401);
    expect(apiCtx.body).toEqual({ error: 'Unauthorized', setupRequired: true });

    const uiCtx: any = {
      path: '/ui',
      originalUrl: '/ui/queue/poller',
      cookies: { get: jest.fn(() => undefined) },
      redirect: jest.fn(),
    };
    await middleware(uiCtx, next);
    expect(uiCtx.redirect).toHaveBeenCalledWith(
      '/login?next=%2Fui%2Fqueue%2Fpoller'
    );

    // Public endpoints pass through
    const healthCtx: any = {
      path: '/api/system/health',
      cookies: { get: jest.fn(() => undefined) },
    };
    await middleware(healthCtx, next);
    expect(next).toHaveBeenCalledTimes(1);

    // Authenticated requests pass through
    saveAdminPassword('mypass999');
    const validCookie = createAdminSessionToken();
    const authedCtx: any = {
      path: '/api/jobs',
      cookies: {
        get: jest.fn((name: string) =>
          name === ADMIN_SESSION_COOKIE ? validCookie : undefined
        ),
      },
    };
    await middleware(authedCtx, next);
    expect(next).toHaveBeenCalledTimes(2);
  });

  it('supports full setup -> login -> change-password -> logout lifecycle', async () => {
    const cookieJar = new Map<string, string>();
    const createController = () => {
      const ctrl = new AuthController();
      ctrl.ctx = {
        status: 200,
        secure: false,
        set: jest.fn(),
        get: jest.fn(() => ''),
        cookies: {
          get: jest.fn((k: string) => cookieJar.get(k)),
          set: jest.fn((k: string, v: string) => {
            if (!v) cookieJar.delete(k);
            else cookieJar.set(k, v);
          }),
        },
      } as any;
      return ctrl;
    };

    const ctrl = createController();
    expect(await ctrl.me()).toEqual({
      authenticated: false,
      authRequired: true,
      setupRequired: true,
    });

    const setupRes = await ctrl.setup({ password: 'password123' });
    expect(setupRes).toEqual(
      expect.objectContaining({ authenticated: true, setupRequired: false })
    );
    expect(await ctrl.me()).toEqual({
      authenticated: true,
      authRequired: true,
      setupRequired: false,
    });

    await ctrl.logout();
    expect(await ctrl.me()).toEqual({
      authenticated: false,
      authRequired: true,
      setupRequired: false,
    });

    const badLogin = await ctrl.login({ password: 'wrong' });
    expect(ctrl.ctx.status).toBe(401);
    expect(badLogin).toHaveProperty('error');

    ctrl.ctx.status = 200;
    const goodLogin = await ctrl.login({ password: 'password123' });
    expect(goodLogin).toEqual(expect.objectContaining({ authenticated: true }));

    const changed = await ctrl.changePassword({
      currentPassword: 'password123',
      newPassword: 'password456',
    });
    expect(changed).toEqual({ success: true });
    expect(verifyAdminPassword('password456')).toBe(true);
  });
});
