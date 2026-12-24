import { ensureBotConnected } from './discordBot.ts';

export const KEEPALIVE_INTERVAL_MS = 5 * 60 * 1000;

interface KeepAliveGlobalState {
  __keepAliveTimer?: ReturnType<typeof setInterval> | null;
  __keepAliveBootTimer?: ReturnType<typeof setTimeout> | null;
  __keepAlivePort?: number;
  __keepAliveLastPulseAt?: string | null;
  __keepAlivePulseCount?: number;
  __keepAliveLastOk?: boolean;
}

const g = globalThis as unknown as KeepAliveGlobalState;

function resolveExternalPulseUrl(): string | null {
  const candidates = [
    process.env['PUBLIC_KEEPALIVE_URL'],
    process.env['RENDER_EXTERNAL_URL'],
  ];
  for (const raw of candidates) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') continue;
      const base = `${parsed.protocol}//${parsed.host}`;
      return `${base}/api/health`;
    } catch {
      continue;
    }
  }
  return null;
}

async function runSinglePulse(port: number): Promise<void> {
  ensureBotConnected();

  const localUrl = `http://127.0.0.1:${port}/api/health`;
  const externalUrl = resolveExternalPulseUrl();

  let ok = false;
  if (externalUrl) {
    try {
      const res = await fetch(externalUrl, {
        method: 'GET',
        headers: { 'User-Agent': 'velor-keepalive-pulse/1.0' },
        signal: AbortSignal.timeout(8000),
      });
      ok = res.ok;
    } catch {
      ok = false;
    }
  }

  if (!ok) {
    try {
      const res = await fetch(localUrl, {
        method: 'HEAD',
        signal: AbortSignal.timeout(5000),
      });
      ok = res.ok;
    } catch {
      ok = false;
    }
  }

  g.__keepAliveLastPulseAt = new Date().toISOString();
  g.__keepAlivePulseCount = (g.__keepAlivePulseCount ?? 0) + 1;
  g.__keepAliveLastOk = ok;
}

export function startKeepAlivePulse(port: number): void {
  g.__keepAlivePort = port;
  if (g.__keepAliveTimer) return;

  g.__keepAliveBootTimer = setTimeout(() => {
    void runSinglePulse(g.__keepAlivePort ?? port);
  }, 15_000);
  g.__keepAliveBootTimer.unref?.();

  g.__keepAliveTimer = setInterval(() => {
    void runSinglePulse(g.__keepAlivePort ?? port);
  }, KEEPALIVE_INTERVAL_MS);
  g.__keepAliveTimer.unref?.();
}

export function getKeepAliveStatus() {
  return {
    intervalMinutes: 5,
    lastPulseAt: g.__keepAliveLastPulseAt ?? null,
    pulseCount: g.__keepAlivePulseCount ?? 0,
    lastOk: g.__keepAliveLastOk ?? true,
    hasExternalUrl: Boolean(resolveExternalPulseUrl()),
  };
}
