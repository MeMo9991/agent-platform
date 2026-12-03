import { z } from 'zod';
import { stage5PreflightRepositories } from '../configuration/config.js';
import { readConfigDocuments, type ConfigPaths } from '../configuration/documents.js';
import { devopsCredentials, readCredentials, writeCredentials } from '../infrastructure/credentials/devops-credentials.js';
import { readCodeHostGroupToken, writeCodeHostGroupToken } from '../infrastructure/credentials/code-host-credentials.js';
import { readAgentPat, writeAgentPat } from '../infrastructure/credentials/qoder-credentials.js';

export const settingsGroup = z.enum(['projectGroupToken', 'agentPat', 'devopsCredentials']);
export type SettingsGroup = z.infer<typeof settingsGroup>;
export type SettingsPaths = ConfigPaths;
export type SettingsSnapshot = Pick<ReturnType<typeof readConfigDocuments>, 'platform' | 'revision'>;
type SettingsContext = { active?: SettingsSnapshot; externalDevopsAuth?: boolean };

export function readSettings(paths: SettingsPaths, { active, externalDevopsAuth }: SettingsContext = {}) {
  const { platform, revision } = active ?? readConfigDocuments(paths);
  const configuredRepositories = new Set(stage5PreflightRepositories(platform).map(repo => repo.repoKey));
  let configured = false;
  let error: string | undefined;
  if (!externalDevopsAuth) {
    try { configured = Boolean(readCredentials()); }
    catch { error = 'Cannot read the local DevOps credentials'; }
  }
  return { revision,
    projectGroups: platform.projectGroups.map(group => ({ projectKey: group.projectKey,
      tokenConfigured: Boolean(readCodeHostGroupToken(group.projectKey)) ||
        (group.repositories.length > 0 && group.repositories.every(repo => configuredRepositories.has(repo.repoKey))) })),
    agents: platform.agents.map(agent => ({ kind: agent.kind, patConfigured: Boolean(readAgentPat(agent.kind)) })),
    devopsCredentials: { source: externalDevopsAuth ? 'external' : 'local', configured, error },
  };
}

export function saveSettings(paths: SettingsPaths, group: SettingsGroup, expectedRevision: string, value: unknown,
  { active, externalDevopsAuth }: SettingsContext = {}) {
  const { revision, platform } = active ?? readConfigDocuments(paths);
  if (revision !== expectedRevision) throw new Error('Configuration version changed; reopen settings before saving');
  if (group === 'agentPat') {
    const { agentKind, token } = z.object({ agentKind: z.string().min(1), token: z.string().trim() }).strict().parse(value);
    if (!platform.agents.some(agent => agent.kind === agentKind)) throw new Error('Agent is not configured');
    writeAgentPat(agentKind, token);
    return { revision, restartRequired: false };
  }
  if (group === 'projectGroupToken') {
    const input = z.object({ projectKey: z.string().min(1), token: z.string().min(1).max(4096)
      .regex(/^[\x21-\x7e]+$/) }).strict().parse(value);
    const target = platform.projectGroups.find(item => item.projectKey === input.projectKey);
    if (!target) throw new Error('Project group is not configured');
    if (new Set(target.repositories.map(repo => repo.provider)).size > 1)
      throw new Error('Project group repositories must use one code host provider');
    writeCodeHostGroupToken(input.projectKey, input.token);
    return { revision, restartRequired: true };
  }
  if (externalDevopsAuth) throw new Error('DevOps credentials are managed by the external authorization provider');
  const input = devopsCredentials.partial().parse(value);
  if (!input.authorization && !input.cookie) throw new Error('Provide at least one DevOps credential');
  const existing = input.authorization && input.cookie ? undefined : readCredentials();
  const authorization = input.authorization ?? existing?.authorization;
  const cookie = input.cookie ?? existing?.cookie;
  if (!authorization || !cookie) throw new Error('DevOps credentials require both authorization and cookie');
  writeCredentials({ authorization, cookie });
  return { revision, restartRequired: false };
}
