import { spawn, type ChildProcess } from 'node:child_process';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export async function isCloudflaredInstalled(): Promise<boolean> {
  try {
    await execFileAsync('which', ['cloudflared']);
    return true;
  } catch {
    return false;
  }
}

export interface TunnelHandle {
  url: string;
  stop: () => void;
}

/**
 * Starts a Cloudflare Quick Tunnel (zero-domain) pointing at the local Rein daemon.
 * For production daily usage, users can also run a Named Tunnel (`cloudflared tunnel run`)
 * and configure `remoteUrl` in `~/.rein/config.json`.
 */
export async function startQuickCloudflareTunnel(
  localPort: number,
  timeoutMs = 20_000,
): Promise<TunnelHandle> {
  const installed = await isCloudflaredInstalled();
  if (!installed) {
    throw new Error(
      'cloudflared is not installed. Run `brew install cloudflared` on your Mac first.',
    );
  }

  return new Promise<TunnelHandle>((resolve, reject) => {
    const proc: ChildProcess = spawn(
      'cloudflared',
      ['tunnel', '--url', `http://127.0.0.1:${localPort}`, '--no-autoupdate'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    let settled = false;
    const urlRegex = /https:\/\/(?!api\.|www\.)([a-zA-Z0-9-]+)\.trycloudflare\.com/g;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        proc.kill('SIGTERM');
        reject(new Error('Timed out waiting for Cloudflare Quick Tunnel URL'));
      }
    }, timeoutMs);

    const handleChunk = (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      for (const match of text.matchAll(urlRegex)) {
        const found = match[0];
        if (found && !settled) {
          settled = true;
          clearTimeout(timer);
          resolve({
            url: found,
            stop: () => {
              proc.kill('SIGTERM');
            },
          });
          return;
        }
      }
    };

    proc.stdout?.on('data', handleChunk);
    proc.stderr?.on('data', handleChunk);
    proc.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    proc.on('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`cloudflared exited early with code ${code}`));
      }
    });
  });
}
