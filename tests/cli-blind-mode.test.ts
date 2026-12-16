import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { expect, it } from 'vitest';

interface Call { method?: string; url?: string; body?: unknown }

async function runCli(args: string[], data: unknown): Promise<{ code: unknown; stdout: string; stderr: string; calls: Call[] }> {
  const config = fs.mkdtempSync(path.join(os.tmpdir(), 'proxydiablo-cli-blind-mode-'));
  const calls: Call[] = [];
  const server = http.createServer((request, response) => {
    let raw = '';
    request.on('data', chunk => { raw += chunk; });
    request.on('end', () => {
      if (request.url !== '/health') calls.push({ method: request.method, url: request.url, body: raw ? JSON.parse(raw) : undefined });
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify(request.url === '/health' ? { ok: true, app: 'proxydiablo' } : { ok: true, data }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = (server.address() as { port: number }).port;
    fs.mkdirSync(path.join(config, 'proxydiablo'));
    fs.writeFileSync(path.join(config, 'proxydiablo/bridge.json'), JSON.stringify({ port, token: 'fixture-only' }));
    const child = spawn(process.execPath, ['src/cli/proxydiablo.mjs', 'blind', ...args], { env: { ...process.env, XDG_CONFIG_HOME: config }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const code = await new Promise((resolve, reject) => { child.on('close', resolve); child.on('error', reject); });
    return { code, stdout, stderr, calls };
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    fs.rmSync(config, { recursive: true, force: true });
  }
}

const session = { enabledAt: '2026-12-08T10:00:00.000Z', expiresAt: '2026-12-08T10:30:00.000Z', enabledBy: 'cli' };

it('asks for blind mode with the server default duration and prints the window a human confirmed', async () => {
  const result = await runCli(['on'], { request: 'confirmed', blindSession: session, lastOff: null });
  expect(result.code).toBe(0);
  expect(result.calls).toEqual([{ method: 'POST', url: '/blind/enable', body: {} }]);
  expect(JSON.parse(result.stdout)).toEqual({ blind: 'on', enabledBy: 'cli', expiresAt: session.expiresAt, request: 'confirmed' });
});

it('exits 1 when a human declines while an earlier window is still open, and says so', async () => {
  const result = await runCli(['on'], { request: 'declined', blindSession: session, lastOff: null });
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout)).toEqual({ blind: 'on', enabledBy: 'cli', expiresAt: session.expiresAt, request: 'declined' });
});

it.each(['declined', 'cancelled'])('exits 1 when the request is %s', async (outcome) => {
  const result = await runCli(['on'], { request: outcome, blindSession: null, lastOff: null });
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout)).toEqual({ blind: 'off', request: outcome });
});

it('passes --minutes through', async () => {
  const result = await runCli(['enable', '--minutes', '60'], { request: 'confirmed', blindSession: session });
  expect(result.calls).toEqual([{ method: 'POST', url: '/blind/enable', body: { minutes: 60 } }]);
});

it.each([
  [['off'], 'POST', '/blind/disable', null, { blind: 'off' }],
  [['status'], 'GET', '/blind/status', null, { blind: 'off' }],
  [['status'], 'GET', '/blind/status', null, { blind: 'off', lastOff: 'ui' }, 'ui'],
  [['status'], 'GET', '/blind/status', session, { blind: 'on', enabledBy: 'cli', expiresAt: session.expiresAt }],
])('blind %j', async (args, method, url, blindSession, expected, lastOff?: string) => {
  const result = await runCli(args as string[], { blindSession, lastOff });
  expect(result.code).toBe(0);
  expect(result.calls.map(call => [call.method, call.url])).toEqual([[method, url]]);
  expect(JSON.parse(result.stdout)).toEqual(expected);
});

it.each([[['maybe']], [['on', 'env:fixture']], [['off', 'now']]])('rejects %j', async (args) => {
  const result = await runCli(args, {});
  expect(result.code).toBe(1);
  expect(result.calls).toEqual([]);
  expect(result.stderr).toContain('Usage: proxydiablo blind on');
});
