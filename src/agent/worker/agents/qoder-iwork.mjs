import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

const run = promisify(execFile);
const directory = process.argv[2];
const tools = [
  { name: 'fetch_defects', description: 'Read iWork defects, optionally by assignee.',
    inputSchema: { type: 'object', properties: { assignee: { type: 'string' } }, additionalProperties: false } },
  { name: 'fetch_logs', description: 'Read matching SIT/UAT service logs.',
    inputSchema: { type: 'object', properties: { environment: { enum: ['sit', 'uat'] }, service: { type: 'string' },
      keyword: { type: 'string' }, date: { type: 'string' } }, required: ['environment', 'service', 'keyword'], additionalProperties: false } },
];

async function call(name, args) {
  const cwd = await mkdtemp(join(process.env.TMPDIR, 'iwork-'));
  try {
    const text = value => typeof value === 'string' && value.length <= 500 && !/[\u0000\r\n]/.test(value);
    let command;
    if (name === 'fetch_defects' && (args.assignee === undefined || text(args.assignee)))
      command = ['fetch_defects.js', ...(args.assignee ? [args.assignee] : [])];
    else if (name === 'fetch_logs' && ['sit', 'uat'].includes(args.environment) &&
        /^[\w-]+$/.test(args.service) && text(args.keyword) && args.keyword.length && !args.keyword.startsWith('-') && !/["\x27\x24\x60\\]/.test(args.keyword) &&
        (args.date === undefined || /^\d{4}-\d{2}-\d{2}$/.test(args.date)))
      command = ['k8s-log-fetch.js', args.environment, args.service, args.keyword, ...(args.date ? [args.date] : [])];
    else throw new Error('Unsupported read-only iWork request');
    const { stdout } = await run(process.execPath, [join(directory, command[0]), ...command.slice(1)],
      { cwd, timeout: 90_000, maxBuffer: 2 * 1024 * 1024, env: { ...process.env, K8S_ALLOW_PROD: '' } });
    let output = stdout;
    if (name === 'fetch_logs') {
      const logs = join(cwd, 'logs-download');
      for (const file of await readdir(logs).catch(() => [])) {
        const { stdout: content } = await run('/usr/bin/tar', ['-xOf', join(logs, file)], { timeout: 15_000, maxBuffer: 32 * 1024 * 1024 });
        output += '\n' + content.split('\n').filter(line => line.includes(args.keyword)).slice(0, 100).join('\n');
      }
    }
    return { content: [{ type: 'text', text: output.slice(0, 32_000) }] };
  } finally { await rm(cwd, { recursive: true, force: true }); }
}

for await (const line of createInterface({ input: process.stdin })) {
  let message;
  try {
    message = JSON.parse(line);
    if (message.id === undefined) continue;
    let result;
    if (message.method === 'initialize') result = { protocolVersion: message.params.protocolVersion,
      capabilities: { tools: {} }, serverInfo: { name: 'iwork-read', version: '1.0.0' } };
    else if (message.method === 'tools/list') result = { tools };
    else if (message.method === 'tools/call') {
      try { result = await call(message.params.name, message.params.arguments ?? {}); }
      catch { result = { isError: true, content: [{ type: 'text', text: 'iWork read failed. Check environment, credentials and service name.' }] }; }
    } else if (message.method === 'ping') result = {};
    else throw new Error('Unsupported MCP method');
    console.log(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
  } catch { if (message?.id !== undefined) console.log(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'Invalid request' } })); }
}
