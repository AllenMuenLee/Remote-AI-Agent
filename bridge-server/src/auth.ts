import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Request, Response, NextFunction } from 'express';

interface AuthServiceOptions {
  pin?: string;
  rememberedDevicesPath?: string;
  logPin?: boolean;
}

export class AuthService {
  private pin: string;
  private validTokens: Set<string> = new Set();
  private rememberedDevices: Set<string> = new Set();
  private rememberedDevicesPath: string;

  constructor(options: AuthServiceOptions = {}) {
    // Generate a random 6-digit PIN
    this.pin = options.pin ?? Math.floor(100000 + Math.random() * 900000).toString();
    this.rememberedDevicesPath =
      options.rememberedDevicesPath ??
      process.env.REMEMBERED_DEVICES_PATH ??
      path.join(process.cwd(), 'remembered-devices.json');
    this.loadRememberedDevices();

    if (options.logPin ?? true) {
      console.log('=========================================');
      console.log(`[AUTH] Bridge Server pairing PIN: ${this.pin}`);
      console.log('=========================================');
    }
  }

  private issueToken(): string {
    const token = crypto.randomUUID();
    this.validTokens.add(token);
    return token;
  }

  private normalizeDeviceId(deviceId: string): string {
    return deviceId.trim();
  }

  private loadRememberedDevices() {
    if (!fs.existsSync(this.rememberedDevicesPath)) {
      return;
    }

    try {
      const raw = fs.readFileSync(this.rememberedDevicesPath, 'utf8');
      const parsed = JSON.parse(raw) as { deviceIds?: string[] };
      const deviceIds = Array.isArray(parsed.deviceIds) ? parsed.deviceIds : [];
      this.rememberedDevices = new Set(
        deviceIds.map((id) => this.normalizeDeviceId(id)).filter((id) => id.length > 0)
      );
    } catch (err) {
      console.error('[AUTH] Failed to load remembered devices file:', err);
      this.rememberedDevices = new Set();
    }
  }

  private saveRememberedDevices() {
    const payload = { deviceIds: Array.from(this.rememberedDevices).sort() };
    try {
      fs.writeFileSync(this.rememberedDevicesPath, JSON.stringify(payload, null, 2), 'utf8');
    } catch (err) {
      console.error('[AUTH] Failed to save remembered devices file:', err);
    }
  }

  public getPin(): string {
    return this.pin;
  }

  public verifyPin(inputPin: string): string | null {
    if (inputPin === this.pin) {
      return this.issueToken();
    }
    return null;
  }

  public rememberDevice(deviceId: string): boolean {
    const normalized = this.normalizeDeviceId(deviceId);
    if (!normalized) {
      return false;
    }
    this.rememberedDevices.add(normalized);
    this.saveRememberedDevices();
    return true;
  }

  public verifyRememberedDevice(deviceId: string): string | null {
    const normalized = this.normalizeDeviceId(deviceId);
    if (!normalized || !this.rememberedDevices.has(normalized)) {
      return null;
    }
    return this.issueToken();
  }

  public isRememberedDevice(deviceId: string): boolean {
    const normalized = this.normalizeDeviceId(deviceId);
    return normalized.length > 0 && this.rememberedDevices.has(normalized);
  }

  public isValidToken(token: string): boolean {
    return this.validTokens.has(token);
  }
}

export const authService = new AuthService();

export const requireAuth = (req: Request, res: Response, next: NextFunction) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing or invalid Authorization header' });
  }

  const token = authHeader.split(' ')[1];
  if (!authService.isValidToken(token)) {
    return res.status(401).json({ error: 'Invalid token' });
  }

  next();
};
