import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';

describe('App API', () => {
  let app: any;
  let authService: any;
  let tempDir: string;

  const rememberedDeviceId = `test-device-${Date.now()}`;

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-app-test-'));
    process.env.REMEMBERED_DEVICES_PATH = path.join(tempDir, 'remembered-devices.json');

    ({ app } = require('./app'));
    ({ authService } = require('./auth'));
  });

  afterAll(() => {
    delete process.env.REMEMBERED_DEVICES_PATH;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('should pair with correct PIN', async () => {
    const pin = authService.getPin();
    const res = await request(app).post('/api/pair').send({ pin });
    expect(res.status).toBe(200);
    expect(res.body.token).toBeDefined();
  });

  it('should reject incorrect PIN', async () => {
    const res = await request(app).post('/api/pair').send({ pin: '000000' });
    if (authService.getPin() !== '000000') {
      expect(res.status).toBe(401);
    }
  });

  it('should deny access without auth', async () => {
    const res = await request(app).get('/api/projects');
    expect(res.status).toBe(401);
  });

  it('should remember a device when authenticated', async () => {
    const pin = authService.getPin();
    const pairRes = await request(app).post('/api/pair').send({ pin });
    const token = pairRes.body.token as string;

    const rememberRes = await request(app)
      .post('/api/device/remember')
      .set('Authorization', `Bearer ${token}`)
      .send({ deviceId: rememberedDeviceId });

    expect(rememberRes.status).toBe(200);
    expect(rememberRes.body.success).toBe(true);
  });

  it('should allow remembered-device login without PIN', async () => {
    authService.rememberDevice(rememberedDeviceId);
    const rememberLoginRes = await request(app)
      .post('/api/pair/remembered')
      .send({ deviceId: rememberedDeviceId });

    expect(rememberLoginRes.status).toBe(200);
    expect(rememberLoginRes.body.token).toBeDefined();
  });

  it('should reject unknown remembered device', async () => {
    const res = await request(app).post('/api/pair/remembered').send({ deviceId: 'does-not-exist' });

    expect(res.status).toBe(401);
  });
});
