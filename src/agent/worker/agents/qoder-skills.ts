import { execFile } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify, parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';
import { selectedSkills as skillNames } from '../../../event/model.js';
export type QoderSkill = { name: string; description: string; available: boolean };
const iwork = 'iwork-api';
const cloudbom = 'cloudbom-db-assistant:cloudbom-sql-assistant';
const broker = fileURLToPath(new URL('../../../../src/agent/worker/agents/qoder-iwork.mjs', import.meta.url));

export async function discoverQoderSkills(cli: string): Promise<QoderSkill[]> {
  const { stdout } = await promisify(execFile)(cli, ['skills', 'list'], { timeout: 15_000, maxBuffer: 1024 * 1024 });
  return [...stdout.matchAll(/^([^\r\n]+) \[(Enabled|Disabled)\]\r?\n(?:  Description: ([^\r\n]+))?/gm)]
    .filter(match => skillNames.element.safeParse(match[1]).success)
    .map(([, name, status, description]) => ({
      name: name!, description: description ?? '', available: status === 'Enabled' && [iwork, cloudbom].includes(name!),
    })).sort((left, right) => Number(right.available) - Number(left.available));
}

export function selectedQoderSkills(names: readonly string[], home = homedir()) {
  const selected = [...new Set(skillNames.parse(names))];
  const pluginRoot = join(home, '.qoder-cn');
  const paths: string[] = [];
  const pluginDirs: string[] = [];
  const servers: Record<string, { command: string; args: string[] }> = {};
  const env: Record<string, string> = {};
  for (const name of selected) {
    if (name === iwork) {
      const directory = realpathSync(join(pluginRoot, 'skills', iwork));
      if (!existsSync(join(directory, 'SKILL.md'))) throw new Error('iwork-api is unavailable');
      const sourceEnv = resolve(directory, '..', '..', '.env');
      const configured = existsSync(sourceEnv) ? parseEnv(readFileSync(sourceEnv, 'utf8')) : {};
      for (const key of ['IWORK_BUSINESS_PROJECT_ID', 'IWORK_JWT_TOKEN', 'IWORK_QFCSID', 'IWORK_QFCTID',
        'K8S_CONSOLE_COOKIE', 'K8S_CONSOLE_COOKIE_SIT', 'K8S_CONSOLE_COOKIE_UAT']) {
        const value = process.env[key] ?? configured[key];
        if (value) env[key] = value;
      }
      const cookieFile = [process.env.K8S_COOKIE_FILE, resolve(directory, '..', '..', 'k8s-cookies.json'),
        resolve(directory, '..', '..', 'auto-development', 'k8s-cookies.json')].find(path => path && existsSync(path));
      if (cookieFile) {
        const cookies = JSON.parse(readFileSync(cookieFile, 'utf8'));
        for (const environment of ['sit', 'uat']) {
          const key = `K8S_CONSOLE_COOKIE_${environment.toUpperCase()}`;
          if (!env[key] && typeof cookies[environment]?.cookie === 'string') env[key] = cookies[environment].cookie;
        }
      }
      paths.push(directory, broker);
      servers.iwork_read = { command: process.execPath, args: [broker, directory] };
    } else if (name === cloudbom) {
      const installed = JSON.parse(readFileSync(join(pluginRoot, 'plugins', 'installed_plugins_v2.json'), 'utf8'));
      const entry = installed.plugins?.['cloudbom-db-assistant@local']?.find((item: { scope: string }) => item.scope === 'user');
      if (!entry?.installPath) throw new Error('cloudbom-db-assistant is unavailable');
      const directory = realpathSync(entry.installPath);
      const cache = realpathSync(join(pluginRoot, 'plugins', 'cache', 'local', 'cloudbom-db-assistant'));
      if (!directory.startsWith(cache + '/') || !existsSync(join(directory, 'skills', 'cloudbom-sql-assistant', 'SKILL.md')))
        throw new Error('CloudBOM plugin installation is invalid');
      const server = realpathSync(join(directory, 'scripts', 'cloudbom_db_mcp.py'));
      if (!server.startsWith(directory + '/')) throw new Error('CloudBOM MCP entry escapes its installation');
      pluginDirs.push(directory);
      servers.cloudbom_db = { command: 'python3', args: [server] };
    } else throw new Error(`Unsupported Qoder Skill: ${name}`);
  }
  return { selected, paths, pluginDirs, servers, env };
}
