import { Body, Controller, Get, Inject, Post } from '@midwayjs/core';
import { Context } from '@midwayjs/koa';
import {
  ADMIN_SESSION_COOKIE,
  ADMIN_SESSION_TTL_MS,
  createAdminSessionToken,
  isAdminAuthEnabled,
  isAdminPasswordConfigured,
  MIN_ADMIN_PASSWORD_LENGTH,
  saveAdminPassword,
  shouldUseSecureCookie,
  verifyAdminPassword,
  verifyAdminSessionToken,
} from '../utils/admin-security';

@Controller('/api/auth')
export class AuthController {
  @Inject()
  ctx: Context;

  private setSessionCookie(): void {
    const token = createAdminSessionToken();
    const secure = shouldUseSecureCookie(this.ctx);
    this.ctx.cookies.set(ADMIN_SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure,
      path: '/',
      maxAge: ADMIN_SESSION_TTL_MS,
      overwrite: true,
    });
  }

  private clearSessionCookie(): void {
    const secure = shouldUseSecureCookie(this.ctx);
    this.ctx.cookies.set(ADMIN_SESSION_COOKIE, '', {
      httpOnly: true,
      sameSite: 'lax',
      secure,
      path: '/',
      maxAge: 0,
      overwrite: true,
    });
  }

  @Get('/me')
  async me() {
    this.ctx.set('Cache-Control', 'no-store');
    const authRequired = isAdminAuthEnabled();
    if (!authRequired) {
      return {
        authenticated: true,
        authRequired: false,
        setupRequired: false,
      };
    }

    const configured = isAdminPasswordConfigured();
    const token = this.ctx.cookies.get(ADMIN_SESSION_COOKIE);
    const authenticated = configured && verifyAdminSessionToken(token);

    return {
      authenticated,
      authRequired: true,
      setupRequired: !configured,
    };
  }

  @Post('/setup')
  async setup(@Body() body: { password?: string }) {
    this.ctx.set('Cache-Control', 'no-store');
    if (isAdminPasswordConfigured()) {
      this.ctx.status = 409;
      return { error: '管理员密码已初始化，请直接登录' };
    }

    const password = typeof body?.password === 'string' ? body.password : '';
    if (password.length < MIN_ADMIN_PASSWORD_LENGTH) {
      this.ctx.status = 400;
      return {
        error: `管理员密码长度至少为 ${MIN_ADMIN_PASSWORD_LENGTH} 位`,
      };
    }

    saveAdminPassword(password);
    this.setSessionCookie();
    return {
      authenticated: true,
      authRequired: isAdminAuthEnabled(),
      setupRequired: false,
    };
  }

  @Post('/login')
  async login(@Body() body: { password?: string }) {
    this.ctx.set('Cache-Control', 'no-store');
    if (!isAdminPasswordConfigured()) {
      this.ctx.status = 409;
      return {
        error: '尚未设置管理员密码，请先完成初始化',
        setupRequired: true,
      };
    }

    const password = typeof body?.password === 'string' ? body.password : '';
    if (!verifyAdminPassword(password)) {
      this.ctx.status = 401;
      return { error: '密码错误，请重试' };
    }

    this.setSessionCookie();
    return {
      authenticated: true,
      authRequired: isAdminAuthEnabled(),
      setupRequired: false,
    };
  }

  @Post('/logout')
  async logout() {
    this.ctx.set('Cache-Control', 'no-store');
    this.clearSessionCookie();
    return { authenticated: false };
  }

  @Post('/change-password')
  async changePassword(
    @Body() body: { currentPassword?: string; newPassword?: string }
  ) {
    this.ctx.set('Cache-Control', 'no-store');
    if (!isAdminPasswordConfigured()) {
      this.ctx.status = 409;
      return { error: '尚未初始化管理员密码' };
    }

    const currentPassword =
      typeof body?.currentPassword === 'string' ? body.currentPassword : '';
    const newPassword =
      typeof body?.newPassword === 'string' ? body.newPassword : '';

    if (!verifyAdminPassword(currentPassword)) {
      this.ctx.status = 400;
      return { error: '当前密码不正确' };
    }
    if (newPassword.length < MIN_ADMIN_PASSWORD_LENGTH) {
      this.ctx.status = 400;
      return {
        error: `新密码长度至少为 ${MIN_ADMIN_PASSWORD_LENGTH} 位`,
      };
    }

    saveAdminPassword(newPassword);
    this.setSessionCookie();
    return { success: true };
  }
}
