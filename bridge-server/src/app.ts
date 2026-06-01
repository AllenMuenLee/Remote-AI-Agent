import express from 'express';
import cors from 'cors';
import { authService, requireAuth } from './auth';
import { loadProjects } from './config';
import { ptyManager } from './pty';

export const app = express();

app.use(cors());
app.use(express.json());

// Auth
app.post('/api/pair', (req, res) => {
  const pin = typeof req.body?.pin === 'string' ? req.body.pin : '';
  const token = authService.verifyPin(pin);
  if (token) {
    res.json({ token });
  } else {
    res.status(401).json({ error: 'Invalid PIN' });
  }
});

app.post('/api/pair/remembered', (req, res) => {
  const deviceId = typeof req.body?.deviceId === 'string' ? req.body.deviceId : '';
  const token = authService.verifyRememberedDevice(deviceId);
  if (token) {
    res.json({ token });
  } else {
    res.status(401).json({ error: 'Device not remembered' });
  }
});

app.post('/api/device/remember', requireAuth, (req, res) => {
  const deviceId = typeof req.body?.deviceId === 'string' ? req.body.deviceId : '';
  const remembered = authService.rememberDevice(deviceId);
  if (!remembered) {
    return res.status(400).json({ error: 'Missing deviceId' });
  }

  res.json({ success: true });
});

// Projects
app.get('/api/projects', requireAuth, (req, res) => {
  const projects = loadProjects();
  res.json({ projects });
});

// Sessions
app.post('/api/sessions', requireAuth, (req, res) => {
  const { projectId, agent } = req.body;
  if (!projectId || !agent) {
    return res.status(400).json({ error: 'Missing projectId or agent' });
  }
  
  try {
    const sessionId = ptyManager.createSession(projectId, agent);
    res.json({ sessionId });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/sessions', requireAuth, (req, res) => {
  res.json({ sessions: ptyManager.listSessions() });
});

app.post('/api/sessions/:id/stop', requireAuth, (req, res) => {
  const id = req.params.id as string;
  ptyManager.closeSession(id);
  res.json({ success: true });
});
