import { ChildProcessByStdio, spawn } from 'child_process';
import { Readable } from 'stream';

type NgrokTunnelInfo = {
  publicUrl: string;
  inspectUrl?: string;
};

let ngrokProcess: ChildProcessByStdio<null, Readable, Readable> | null = null;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const fetchTunnelInfo = async (): Promise<NgrokTunnelInfo | null> => {
  try {
    const response = await fetch('http://127.0.0.1:4040/api/tunnels');
    if (!response.ok) {
      return null;
    }

    const payload = (await response.json()) as {
      tunnels?: Array<{
        public_url?: string;
        proto?: string;
      }>;
      uri?: string;
    };

    const httpsTunnel = payload.tunnels?.find((tunnel) => tunnel.public_url?.startsWith('https://'));
    if (!httpsTunnel?.public_url) {
      return null;
    }

    return {
      publicUrl: httpsTunnel.public_url,
      inspectUrl: payload.uri ? `http://127.0.0.1:4040${payload.uri}` : 'http://127.0.0.1:4040',
    };
  } catch {
    return null;
  }
};

export const startNgrokTunnel = async (port: number): Promise<NgrokTunnelInfo | null> => {
  if (ngrokProcess) {
    return fetchTunnelInfo();
  }

  const args = ['http', String(port)];
  const reservedUrl = process.env.NGROK_URL?.trim();
  if (reservedUrl) {
    args.push('--url', reservedUrl);
  }

  const processHandle = spawn('ngrok', args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  ngrokProcess = processHandle;

  processHandle.stdout.on('data', (chunk) => {
    const message = chunk.toString().trim();
    if (message) {
      console.log(`[NGROK] ${message}`);
    }
  });

  processHandle.stderr.on('data', (chunk) => {
    const message = chunk.toString().trim();
    if (message) {
      console.error(`[NGROK] ${message}`);
    }
  });

  processHandle.on('exit', (code, signal) => {
    console.log(`[NGROK] exited code=${code ?? 'null'} signal=${signal ?? 'null'}`);
    ngrokProcess = null;
  });

  for (let attempt = 0; attempt < 20; attempt += 1) {
    const info = await fetchTunnelInfo();
    if (info) {
      return info;
    }
    await sleep(500);
  }

  return null;
};

export const stopNgrokTunnel = () => {
  if (!ngrokProcess) {
    return;
  }

  try {
    ngrokProcess.kill();
  } catch {
    // ignore shutdown errors
  } finally {
    ngrokProcess = null;
  }
};
