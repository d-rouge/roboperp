import { describe, expect, it } from 'vitest';
import { readAuthSettings } from './auth-config.js';

const strongPassword = 'correct horse battery staple';

describe('readAuthSettings', () => {
  it('requires login by default in production', () => {
    const settings = readAuthSettings({ NODE_ENV: 'production', CONTROLLER_ADMIN_PASSWORD: strongPassword });
    expect(settings.enabled).toBe(true);
    expect(settings.adminUsername).toBe('admin');
    expect(settings.cookieSecure).toBe(true);
    expect(settings.sessionTtlMs).toBe(12 * 60 * 60 * 1000);
  });

  it('stays open outside production unless login is requested', () => {
    expect(readAuthSettings({}).enabled).toBe(false);
    expect(readAuthSettings({ CONTROLLER_AUTH: 'disabled', NODE_ENV: 'production' }).enabled).toBe(false);
    expect(readAuthSettings({ CONTROLLER_AUTH: 'required', CONTROLLER_ADMIN_PASSWORD: strongPassword }).enabled).toBe(true);
  });

  it('rejects an unknown mode and unsafe credentials', () => {
    expect(() => readAuthSettings({ CONTROLLER_AUTH: 'optional' })).toThrow(/CONTROLLER_AUTH/);
    expect(() => readAuthSettings({ CONTROLLER_AUTH: 'required' })).toThrow(/CONTROLLER_ADMIN_PASSWORD/);
    expect(() => readAuthSettings({ CONTROLLER_AUTH: 'required', CONTROLLER_ADMIN_PASSWORD: 'short' }))
      .toThrow(/CONTROLLER_ADMIN_PASSWORD/);
    expect(() => readAuthSettings({
      CONTROLLER_AUTH: 'required', CONTROLLER_ADMIN_PASSWORD: strongPassword,
      CONTROLLER_ADMIN_USERNAME: 'a',
    })).toThrow(/CONTROLLER_ADMIN_USERNAME/);
    expect(() => readAuthSettings({ CONTROLLER_SESSION_HOURS: '0', CONTROLLER_ADMIN_PASSWORD: strongPassword }))
      .toThrow(/CONTROLLER_SESSION_HOURS/);
    expect(() => readAuthSettings({ COOKIE_SECURE: 'maybe' })).toThrow(/COOKIE_SECURE/);
  });

  it('honours explicit transport and lifetime overrides', () => {
    const settings = readAuthSettings({
      CONTROLLER_AUTH: 'required',
      CONTROLLER_ADMIN_USERNAME: 'operator',
      CONTROLLER_ADMIN_PASSWORD: strongPassword,
      CONTROLLER_SESSION_HOURS: '4',
      COOKIE_SECURE: 'false',
    });
    expect(settings).toMatchObject({
      adminUsername: 'operator', sessionTtlMs: 4 * 60 * 60 * 1000, cookieSecure: false,
    });
  });

  it('lower-cases the configured username like the sign-in path does', () => {
    expect(readAuthSettings({
      CONTROLLER_AUTH: 'required', CONTROLLER_ADMIN_USERNAME: ' Operator ', CONTROLLER_ADMIN_PASSWORD: strongPassword,
    }).adminUsername).toBe('operator');
  });

  it('rejects secrets with invisible characters', () => {
    for (const password of [`${strongPassword} `, ` ${strongPassword}`, `${strongPassword}\r`]) {
      expect(() => readAuthSettings({ CONTROLLER_AUTH: 'required', CONTROLLER_ADMIN_PASSWORD: password }))
        .toThrow(/whitespace/);
    }
  });
});
