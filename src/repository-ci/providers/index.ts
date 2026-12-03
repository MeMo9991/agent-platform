import type { z } from 'zod';
import type { repositoryConfig } from '../model.js';
import type { CodeHost } from '../model.js';
import { createGitHubCodeHost } from './github.js';
import { createGitLabCodeHost } from './gitlab.js';

const providers = new Map([
  ['github', { createHost: createGitHubCodeHost, pushUsername: 'x-access-token' }],
  ['gitlab', { createHost: createGitLabCodeHost, pushUsername: 'oauth2' }],
]);
export const codeHostControlPaths = ['.github/workflows/', '.gitlab-ci.yml'] as const;

export function codeHostPushUsername(provider: string): string {
  const registered = providers.get(provider);
  if (!registered) throw new Error('Git push credentials are not configured for this provider');
  return registered.pushUsername;
}

export function createCodeHosts(repositories: readonly z.infer<typeof repositoryConfig>[], fetcher: typeof fetch = fetch): Readonly<Record<string, CodeHost>> {
  const hosts: Record<string, CodeHost> = {};
  for (const repo of repositories) {
    if (hosts[repo.repoKey]) throw new Error(`Duplicate repository ${repo.repoKey}`);
    const provider = providers.get(repo.provider);
    if (!provider) throw new Error(`Unknown provider for ${repo.repoKey}`);
    hosts[repo.repoKey] = provider.createHost(repo, fetcher);
  }
  return hosts;
}
