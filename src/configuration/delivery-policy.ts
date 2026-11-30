import type { PlatformConfig } from './config.js';
import type { ScheduleConfig } from './schedules.js';

// Resolve the old provider/source default once, before delivery orchestration sees configuration.
export function resolveDeliveryPolicy(platform: PlatformConfig, schedules: ScheduleConfig): PlatformConfig {
  const sources = schedules.tasks.filter(task => task.enabled && task.kind === 'devops-defect-poll').map(task => task.id);
  const repositories = platform.repositories.map(repo => repo.scheduledApprovalSources !== undefined ? repo : {
    ...repo, scheduledApprovalSources: repo.provider === 'gitlab' && repo.autoPr?.enabled ? sources : [],
    scheduledApprovalEventKinds: repo.scheduledApprovalEventKinds ?? ['bug'],
  });
  const byKey = new Map(repositories.map(repo => [repo.repoKey, repo]));
  return { ...platform, repositories, projectGroups: platform.projectGroups.map(group => ({ ...group,
    repositories: group.repositories.map(repo => ({ ...repo, ...byKey.get(repo.repoKey) })) })) };
}
