import * as pty from 'node-pty';
import crypto from 'crypto';
import { loadProjects } from './config';
import { WebSocket } from 'ws';

interface Session {
  id: string;
  projectId: string;
  agent: string;
  ptyProcess: pty.IPty;
  wsClients: Set<WebSocket>;
}

class PtyManager {
  private sessions: Map<string, Session> = new Map();
  private hostLineBuffers: Map<string, string> = new Map();
  private readonly WINDOWS_SUBMIT_DELAY_MS = 150;
  private readonly STATUS_CONTROL_C_EXIT = -1073741510;

  private sessionLabel(session: Session): string {
    return `${session.agent}:${session.id.slice(0, 8)}`;
  }

  private mirrorOutputToHostTerminal(session: Session, data: string) {
    const pending = this.hostLineBuffers.get(session.id) ?? '';
    const normalizedChunk = data.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const lines = (pending + normalizedChunk).split('\n');
    const nextPending = lines.pop() ?? '';
    this.hostLineBuffers.set(session.id, nextPending);

    const prefix = `[SESSION ${this.sessionLabel(session)}] `;
    for (const line of lines) {
      console.log(`${prefix}${line}`);
    }
  }

  private flushPendingOutput(session: Session) {
    const pending = this.hostLineBuffers.get(session.id) ?? '';
    if (pending.length > 0) {
      const prefix = `[SESSION ${this.sessionLabel(session)}] `;
      console.log(`${prefix}${pending}`);
    }
    this.hostLineBuffers.delete(session.id);
  }

  private normalizeInputForPty(raw: string): string {
    // Keep standard whitespace including \r and \n. 
    // Stripping ALL controls might break some terminal interactions.
    // We only strip the most dangerous ones.
    const cleaned = raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, (match) => {
      return (match === '\u0003' || match === '\r' || match === '\n' || match === '\t') ? match : '';
    });

    // On Windows, Gemini CLI in a PTY usually expects \r (Carriage Return) as the submit key.
    if (process.platform === 'win32') {
      // If we got \r\n, treat it as a single submit action.
      // Otherwise, convert any lone \n to \r.
      return cleaned.replace(/\r\n/g, '\r').replace(/\n/g, '\r');
    }

    return cleaned;
  }

  private writeInputToPty(session: Session, input: string) {
    if (process.platform !== 'win32' || !input.includes('\r')) {
      session.ptyProcess.write(input);
      return;
    }

    // Gemini's Windows TUI treats text+\r in one PTY write like pasted input.
    // Type the text first, then press Enter after a short keyboard-like pause.
    const pieces = input.split('\r');
    pieces.forEach((piece, index) => {
      if (piece.length > 0) {
        session.ptyProcess.write(piece);
      }

      if (index < pieces.length - 1) {
        setTimeout(() => {
          if (this.sessions.get(session.id) === session) {
            session.ptyProcess.write('\r');
          }
        }, this.WINDOWS_SUBMIT_DELAY_MS);
      }
    });
  }

  public createSession(projectId: string, agent: string): string {
    const projects = loadProjects();
    const project = projects.find(p => p.id === projectId);
    
    if (!project) {
      throw new Error(`Project ${projectId} not found.`);
    }

    if (agent !== 'gemini' && agent !== 'codex') {
      throw new Error(`Agent ${agent} is not allowed.`);
    }

    // Determine the command and arguments. For Windows, we use powershell/cmd to spawn the agent.
    // Assuming 'gemini' or 'codex' are available in PATH.
    // Using powershell or cmd might be necessary to resolve the global npm binaries.
    const command = process.platform === 'win32' ? 'cmd.exe' : agent;
    const args = process.platform === 'win32' ? ['/c', agent] : [];

    const ptyProcess = pty.spawn(command, args, {
      name: 'vt100',
      cols: 80,
      rows: 24,
      cwd: project.path,
      env: process.env
    });

    const sessionId = crypto.randomUUID();
    const session: Session = {
      id: sessionId,
      projectId,
      agent,
      ptyProcess,
      wsClients: new Set()
    };
    console.log(
      `[SESSION ${this.sessionLabel(session)}] started projectId=${projectId} cwd="${project.path}"`
    );

    ptyProcess.onData((data) => {
      this.mirrorOutputToHostTerminal(session, data);
      for (const client of session.wsClients) {
        if (client.readyState === WebSocket.OPEN) {
          client.send(data);
        }
      }
    });

    ptyProcess.onExit(({ exitCode, signal }) => {
      this.flushPendingOutput(session);
      if (exitCode === this.STATUS_CONTROL_C_EXIT) {
        console.log(
          `[SESSION ${this.sessionLabel(session)}] note: 0xC000013A (CTRL+C/forced console termination)`
        );
      }
      console.log(
        `[SESSION ${this.sessionLabel(session)}] exited exitCode=${exitCode}${signal !== undefined ? ` signal=${signal}` : ''}`
      );
      this.closeSession(sessionId);
    });

    this.sessions.set(sessionId, session);
    return sessionId;
  }

  public getSession(sessionId: string): Session | undefined {
    return this.sessions.get(sessionId);
  }

  public addClientToSession(sessionId: string, ws: WebSocket) {
    const session = this.getSession(sessionId);
    if (session) {
      session.wsClients.add(ws);
      console.log(`[SESSION ${this.sessionLabel(session)}] client connected`);
      ws.on('message', (msg) => {
        const text = typeof msg === 'string' ? msg : msg.toString();
        const normalizedInput = this.normalizeInputForPty(text);
        console.log(
          `[SESSION ${this.sessionLabel(session)}] input raw=${JSON.stringify(text)} normalized=${JSON.stringify(normalizedInput)}`
        );
        if (normalizedInput.length === 0) {
          return;
        }
        this.writeInputToPty(session, normalizedInput);
      });
      ws.on('close', () => {
        console.log(`[SESSION ${this.sessionLabel(session)}] client disconnected`);
        session.wsClients.delete(ws);
      });
    }
  }

  public closeSession(sessionId: string) {
    const session = this.sessions.get(sessionId);
    if (session) {
      this.flushPendingOutput(session);
      try {
        session.ptyProcess.kill();
      } catch (e) {
        // ignore
      }
      for (const client of session.wsClients) {
        client.close();
      }
      this.sessions.delete(sessionId);
    }
  }

  public listSessions() {
    return Array.from(this.sessions.values()).map(s => ({
      id: s.id,
      projectId: s.projectId,
      agent: s.agent
    }));
  }
}

export const ptyManager = new PtyManager();
