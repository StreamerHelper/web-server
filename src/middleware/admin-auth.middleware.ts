import { IMiddleware, Middleware } from '@midwayjs/core';
import { Context, NextFunction } from '@midwayjs/koa';
import {
  ADMIN_SESSION_COOKIE,
  isAdminAuthEnabled,
  isAdminPasswordConfigured,
  verifyAdminSessionToken,
} from '../utils/admin-security';

const PUBLIC_API_PATHS = new Set<string>([
  '/health',
  '/api/system/health',
  '/api/auth/me',
  '/api/auth/setup',
  '/api/auth/login',
  '/api/auth/logout',
]);

@Middleware()
export class AdminAuthMiddleware
  implements IMiddleware<Context, NextFunction>
{
  resolve() {
    return async (ctx: Context, next: NextFunction) => {
      if (!isAdminAuthEnabled()) {
        return await next();
      }

      const reqPath = ctx.path || '/';
      if (PUBLIC_API_PATHS.has(reqPath)) {
        return await next();
      }

      const isApi = reqPath === '/api' || reqPath.startsWith('/api/');
      const isBullBoard = reqPath === '/ui' || reqPath.startsWith('/ui/');
      if (!isApi && !isBullBoard) {
        return await next();
      }

      const token = ctx.cookies.get(ADMIN_SESSION_COOKIE);
      if (verifyAdminSessionToken(token)) {
        return await next();
      }

      if (isBullBoard) {
        const nextUrl = encodeURIComponent(ctx.originalUrl || '/ui');
        ctx.redirect(`/login?next=${nextUrl}`);
        return;
      }

      ctx.status = 401;
      ctx.body = {
        error: 'Unauthorized',
        setupRequired: !isAdminPasswordConfigured(),
      };
    };
  }

  static getName(): string {
    return 'adminAuth';
  }
}
