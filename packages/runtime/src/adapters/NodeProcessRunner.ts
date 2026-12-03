import { spawn } from 'node:child_process';
import type { CancellationToken } from '../../../core/src/common/CancellationToken.js';
import type { ProcessRunner } from '../../../core/src/processes/ProcessRunner.js';
import { LiveOutputGate, safeSlice } from './LiveOutputGate.js';

const HARD_STOP_MS = 3000;

export class NodeProcessRunner implements ProcessRunner {
  constructor(private readonly root: string) {}
  run(
    request: Parameters<ProcessRunner['run']>[0],
    cancellation: CancellationToken,
  ): ReturnType<ProcessRunner['run']> {
    cancellation.throwIfCancellationRequested();
    const useShell = request.shell === true;
    const args = request.args ? [...request.args] : [];
    if (!useShell && process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(request.command)) {
      return Promise.reject(
        new Error(
          'Batch/CMD scripts cannot be executed directly via argv without explicit shell mode',
        ),
      );
    }
    const max = Math.max(0, Math.min(request.maxOutputCharacters, 30000));
    return new Promise((resolve, reject) => {
      const child = spawn(request.command, args, {
        cwd: request.workingDirectory ?? this.root,
        shell: useShell,
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const live = new LiveOutputGate(request.onOutput, max);
      let stdout = '',
        stderr = '',
        omittedCharacters = 0,
        cancelled = false,
        timedOut = false,
        terminationFailed = false,
        finished = false,
        stopping = false;
      let grace: ReturnType<typeof setTimeout> | undefined;
      let hardStop: ReturnType<typeof setTimeout> | undefined;

      const append = (text: string, stream: 'stdout' | 'stderr') => {
        if (!text || finished) return;
        live.push(text);
        const room = Math.max(0, max - stdout.length - stderr.length);
        const kept = safeSlice(text, room);
        if (stream === 'stdout') stdout += kept;
        else stderr += kept;
        omittedCharacters += Math.max(0, text.length - kept.length);
      };
      const kill = (signal: NodeJS.Signals) => {
        if (!child.pid) return;
        if (process.platform === 'win32') {
          const terminator = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          });
          terminator.on('error', () => {
            try {
              child.kill(signal);
            } catch {
              /* ignore */
            }
          });
        } else {
          try {
            process.kill(-child.pid, signal);
          } catch {
            try {
              child.kill(signal);
            } catch {
              /* ignore */
            }
          }
        }
      };

      const cleanup = () => {
        clearTimeout(timer);
        if (grace) clearTimeout(grace);
        if (hardStop) clearTimeout(hardStop);
        subscription.dispose();
      };

      const settle = (exitCode: number | null) => {
        if (finished) return;
        finished = true;
        cleanup();
        live.finish();
        resolve({
          exitCode,
          stdout,
          stderr,
          omittedCharacters,
          cancelled,
          timedOut,
          ...(terminationFailed ? { terminationFailed: true } : {}),
        });
      };

      const stop = () => {
        if (stopping || finished) return;
        stopping = true;
        kill('SIGTERM');
        grace = setTimeout(() => kill('SIGKILL'), 500);
        grace.unref();
        hardStop = setTimeout(() => {
          terminationFailed = true;
          child.stdout.destroy();
          child.stderr.destroy();
          settle(null);
        }, HARD_STOP_MS);
        hardStop.unref();
      };
      const timer = setTimeout(
        () => {
          timedOut = true;
          stop();
        },
        Math.max(1, Math.min(request.timeoutMs, 600000)),
      );
      timer.unref();
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => append(chunk, 'stdout'));
      child.stderr.on('data', (chunk: string) => append(chunk, 'stderr'));
      child.on('error', (error) => {
        if (finished) return;
        finished = true;
        cleanup();
        live.finish();
        reject(error);
      });

      child.on('close', (exitCode) => settle(exitCode));

      const subscription = cancellation.onCancellationRequested(() => {
        cancelled = true;
        stop();
      });
      child.stdin.on('error', () => {
        /* process may exit before input is consumed */
      });
      child.stdin.end(request.stdin ?? '');
    });
  }
}
