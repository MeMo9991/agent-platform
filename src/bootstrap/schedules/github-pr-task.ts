import type { EventIngress } from '../../event/model.js';
import { pollSource } from '../../event/poll.js';
import { createGithubPrSource } from '../../event/sources/github/pulls.js';
import type { PlatformConfig } from '../../configuration/config.js';
import type { TaskHandler } from '../../configuration/schedules.js';

export function createGithubPrTask(platform: PlatformConfig, ingress: EventIngress,
  hasOpenedChange: (repoKey: string, changeId: string) => boolean,
  request: typeof fetch = fetch): TaskHandler {
  return async task => {
    if (task.kind !== 'github-pr-poll') throw new Error('Expected GitHub PR scan');
    const group = platform.projectGroups.find(item => item.projectKey === task.projectKey);
    if (!group) throw new Error(`Unknown project group ${task.projectKey}`);
    for (const repo of group.repositories) {
      const counts = await pollSource(createGithubPrSource(task.id, repo, hasOpenedChange, request), ingress);
      console.info('Source scan', { sourceId: task.id, repoKey: repo.repoKey, ...counts });
    }
  };
}
