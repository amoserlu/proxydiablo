import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { expect, it } from 'vitest';

const CANARY = 'CANARY_SECRET_123';

async function runBlindCli(data: unknown): Promise<{ code: unknown; stdout: string; stderr: string; body: Record<string, unknown> }> {
  const config = fs.mkdtempSync(path.join(os.tmpdir(), 'proxydiablo-cli-blind-'));
  let body: Record<string, unknown> = {};
  const server = http.createServer((request, response) => {
    let raw = '';
    request.on('data', chunk => { raw += chunk; });
    request.on('end', () => {
      if (request.url === '/pgsql/blind') body = JSON.parse(raw);
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify(request.url === '/health' ? { ok: true, app: 'proxydiablo' } : { ok: true, data }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = (server.address() as { port: number }).port;
    fs.mkdirSync(path.join(config, 'proxydiablo'));
    fs.writeFileSync(path.join(config, 'proxydiablo/bridge.json'), JSON.stringify({ port, token: 'fixture-only' }));
    const child = spawn(process.execPath, ['src/cli/proxydiablo.mjs', 'sql', 'blind', 'env:fixture', 'app', '--description', 'Hypothesis A', '--sql', 'select 1'], { env: { ...process.env, XDG_CONFIG_HOME: config }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const code = await new Promise((resolve, reject) => { child.on('close', resolve); child.on('error', reject); });
    return { code, stdout, stderr, body };
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    fs.rmSync(config, { recursive: true, force: true });
  }
}

it('sends the blind request and prints only the row count', async () => {
  const result = await runBlindCli({ status: 'blind_result', rowCount: 4 });
  expect(result.body).toEqual({ profile: 'env:fixture', database: 'app', sql: 'select 1', description: 'Hypothesis A' });
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ status: 'blind_result', rowCount: 4 });
});

it.each([
  [{ status: 'blind_result', rowCount: 4, rows: [{ email: CANARY }] }, { status: 'blind_result', rowCount: 4 }, 0],
  [{ status: 'blind_error', sqlState: '22P02', error: CANARY }, { status: 'blind_error', sqlState: '22P02' }, 1],
  [{ status: 'blind_error', sqlState: CANARY }, { status: 'blind_error', reason: 'internal_error' }, 1],
  [{ status: 'blind_rejected', reason: CANARY }, { status: 'blind_error', reason: 'internal_error' }, 1],
  [{ status: 'released', result: { rows: [CANARY] } }, { status: 'blind_error', reason: 'internal_error' }, 1],
  [{ status: 'blind_result', rowCount: CANARY }, { status: 'blind_error', reason: 'internal_error' }, 1],
])('re-filters %j even if the server misbehaves', async (data, expected, exitCode) => {
  const result = await runBlindCli(data);
  expect(result.code).toBe(exitCode);
  expect(JSON.parse(result.stdout)).toEqual(expected);
  expect(result.stdout + result.stderr).not.toContain(CANARY);
});
