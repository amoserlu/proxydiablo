import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { afterAll, beforeAll, expect, it } from 'vitest';

const calls: { method?: string; url?: string; body: string }[] = [];
const listing = { variables: [{ name: 'teacher_email', hasValue: true }] };
let config: string;
let server: http.Server;

beforeAll(async () => {
  config = fs.mkdtempSync(path.join(os.tmpdir(), 'proxydiablo-cli-vars-'));
  server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      calls.push({ method: request.method, url: request.url, body });
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify(request.url === '/health' ? { ok: true, app: 'proxydiablo' } : { ok: true, data: listing }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  fs.mkdirSync(path.join(config, 'proxydiablo'));
  fs.writeFileSync(path.join(config, 'proxydiablo/bridge.json'), JSON.stringify({ port: (server.address() as { port: number }).port, token: 'fixture-only' }));
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  fs.rmSync(config, { recursive: true, force: true });
});

async function cli(...args: string[]) {
  const child = spawn(process.execPath, ['src/cli/proxydiablo.mjs', ...args], { env: { ...process.env, XDG_CONFIG_HOME: config }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', (data) => { stdout += data; });
  child.stderr.on('data', (data) => { stderr += data; });
  const code = await new Promise((resolve, reject) => { child.on('close', resolve); child.on('error', reject); });
  return { code, stdout, stderr };
}

it('lists variables and clears one or all of them', async () => {
  expect(await cli('vars', 'list')).toMatchObject({ code: 0, stdout: `${JSON.stringify(listing, null, 2)}\n` });
  await cli('vars', 'clear', 'teacher_email');
  await cli('vars', 'clear');
  expect(calls.filter((call) => call.url !== '/health')).toEqual([
    { method: 'GET', url: '/vars', body: '' },
    { method: 'POST', url: '/vars/clear', body: '{"name":"teacher_email"}' },
    { method: 'POST', url: '/vars/clear', body: '{}' },
  ]);
});

it('has no way to set a value', async () => {
  const result = await cli('vars', 'set', 'teacher_email', 'someone@example.com');
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('Usage');
});
