import http from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import { app } from './app';
import { authService } from './auth';
import { ptyManager } from './pty';
import { startNgrokTunnel, stopNgrokTunnel } from './ngrok';

const PORT = process.env.PORT || 8080;

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

wss.on('connection', (ws: WebSocket, req: http.IncomingMessage) => {
  if (!req.url) {
    ws.close(4000, 'Invalid URL');
    return;
  }

  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const token = url.searchParams.get('token');

    if (!token || !authService.isValidToken(token)) {
      ws.close(4001, 'Unauthorized');
      return;
    }

    const match = url.pathname.match(/^\/ws\/sessions\/([^/]+)$/);
    if (!match) {
      ws.close(4004, 'Session ID not found in path');
      return;
    }

    const sessionId = match[1];
    const session = ptyManager.getSession(sessionId);

    if (!session) {
      ws.close(4004, 'Session not found');
      return;
    }

    ptyManager.addClientToSession(sessionId, ws);
  } catch (e) {
    ws.close(4000, 'Bad Request');
  }
});

server.listen(PORT, async () => {
  console.log(`[SERVER] Bridge Server listening on port ${PORT}`);

  if (process.env.ENABLE_NGROK !== '1') {
    return;
  }

  const ngrokInfo = await startNgrokTunnel(Number(PORT));
  if (!ngrokInfo) {
    console.warn('[NGROK] Tunnel did not become ready. Check your ngrok installation and auth.');
    return;
  }

  console.log(`[NGROK] Public URL: ${ngrokInfo.publicUrl}`);
  if (ngrokInfo.inspectUrl) {
    console.log(`[NGROK] Inspector: ${ngrokInfo.inspectUrl}`);
  }
});

const shutdown = () => {
  stopNgrokTunnel();
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
