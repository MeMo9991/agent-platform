import type { EventIngress } from '../../event/model.js';
import { pollSource } from '../../event/poll.js';
import { createDefectApiReaders } from '../../event/sources/devops/client.js';
import { createDefectSource } from '../../event/sources/devops/defects.js';
import type { TaskHandler } from '../../configuration/schedules.js';
import type { PlatformConfig } from '../../configuration/config.js';
import { createRepositorySelector } from '../../configuration/repository-selection.js';

export function createDevopsDefectTask(platform: PlatformConfig, ingress: EventIngress,
  authorizationHeaders: () => Promise<HeadersInit>,
  request: typeof fetch = fetch): TaskHandler {
  const selectors = Object.fromEntries(platform.projectGroups.map(group =>
    [group.projectKey, createRepositorySelector(group, platform.repositories)]));
  return async task => {
    if (task.kind !== 'devops-defect-poll') throw new Error('Expected DevOps defect scan');
    const config = { sourceId: task.id, businessProjectId: task.businessProjectId, pageSize: task.pageSize };
    const readers = createDefectApiReaders(config, authorizationHeaders, request);
    const counts = await pollSource(createDefectSource(config, readers.readPage, readers.readDetail, selectors[task.projectKey], readers.readComments), ingress);
    console.info('Source scan', { sourceId: task.id, ...counts });
  };
}
