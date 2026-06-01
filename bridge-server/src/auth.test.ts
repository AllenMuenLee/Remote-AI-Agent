import fs from 'fs';
import os from 'os';
import path from 'path';
import { AuthService } from './auth';

describe('AuthService', () => {
  let tempDir: string;
  let rememberedPath: string;
  let authService: AuthService;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-auth-test-'));
    rememberedPath = path.join(tempDir, 'remembered-devices.json');
    authService = new AuthService({
      pin: '123456',
      rememberedDevicesPath: rememberedPath,
      logPin: false,
    });
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('should generate a 6-digit PIN', () => {
    const generated = new AuthService({ rememberedDevicesPath: rememberedPath, logPin: false });
    const pin = generated.getPin();
    expect(pin).toMatch(/^\d{6}$/);
  });

  it('should verify the correct PIN and return a token', () => {
    const token = authService.verifyPin('123456');
    expect(token).toBeDefined();
    expect(typeof token).toBe('string');
  });

  it('should return null for an incorrect PIN', () => {
    const token = authService.verifyPin('000000');
    expect(token).toBeNull();
  });

  it('should validate an existing token', () => {
    const token = authService.verifyPin('123456');
    expect(authService.isValidToken(token!)).toBe(true);
  });

  it('should invalidate an unknown token', () => {
    expect(authService.isValidToken('invalid-token')).toBe(false);
  });

  it('should remember a device and allow token login without PIN', () => {
    const remembered = authService.rememberDevice('device-1');
    expect(remembered).toBe(true);

    const token = authService.verifyRememberedDevice('device-1');
    expect(token).toBeDefined();
    expect(authService.isValidToken(token!)).toBe(true);
  });

  it('should reject empty remembered device id', () => {
    expect(authService.rememberDevice('   ')).toBe(false);
    expect(authService.verifyRememberedDevice('   ')).toBeNull();
  });

  it('should persist remembered devices to disk', () => {
    const remembered = authService.rememberDevice('device-persisted');
    expect(remembered).toBe(true);

    const reloaded = new AuthService({
      pin: '123456',
      rememberedDevicesPath: rememberedPath,
      logPin: false,
    });
    expect(reloaded.isRememberedDevice('device-persisted')).toBe(true);
  });
});
