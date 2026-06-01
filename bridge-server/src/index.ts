import http from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import { app } from './app';
import { authService } from './auth';
import { ptyManager } from './pty';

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

server.listen(PORT, () => {
  console.log(`[SERVER] Bridge Server listening on port ${PORT}`);
});
