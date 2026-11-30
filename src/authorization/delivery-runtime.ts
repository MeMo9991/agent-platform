import type { z } from 'zod';
import type { InputHandler, InputSubmitter } from '../agent/kernel/input-inbox.js';
import type { WorkspaceManager } from '../agent/worker/model.js';
import type { CodeHost, repositoryConfig } from '../repository-ci/model.js';
import type { ResolvedReview } from './policy/config.js';
import { createDeliveryRequests, deliveryScheduleIntervalMs, type ScheduledDeliveryStore } from './scheduled-delivery.js';
import { createStage5OpenChange, type DeliveryGit, type DeliveryStore } from './stage5-open-change.js';

export function createDeliveryRuntime(options: {
  store: DeliveryStore & ScheduledDeliveryStore;
  kernel: { submitInput: InputSubmitter; registerInputGroup(handlers: readonly InputHandler[]): void };
  repositories: Readonly<Record<string, z.infer<typeof repositoryConfig>>>;
  hosts: Readonly<Record<string, CodeHost>>;
  workspace: WorkspaceManager;
  git: DeliveryGit;
  policyVersion: string;
  reviewPolicy?: ResolvedReview;
  writableRepos: ReadonlySet<string>;
  reposWithCredentials: () => readonly string[];
  scheduledDefectSources: ReadonlySet<string>;
}) {
  const { store, kernel, repositories, hosts, writableRepos } = options;
  const delivery = createStage5OpenChange(store, kernel.submitInput, repositories, hosts,
    options.workspace, options.policyVersion, options.git, writableRepos, options.reviewPolicy);
  function readableRepositories(): ReadonlySet<string> {
    try {
      return new Set(options.reposWithCredentials().filter(repoKey => hosts[repoKey]?.readRequiredChecks));
    } catch (error) {
      console.error('Could not check code-host read access', error);
      return new Set();
    }
  }
  let readableRepos = readableRepositories();
  const requests = createDeliveryRequests(store, kernel.submitInput, delivery,
    { writableRepos, readableRepos: () => readableRepos }, (repoKey, event) => {
      const repo = repositories[repoKey];
      if (repo?.scheduledApprovalSources !== undefined) return repo.scheduledApprovalSources.includes(event.sourceId);
      return repo?.provider === 'gitlab' && repo.autoPr?.enabled === true &&
        event.kind === 'bug' && options.scheduledDefectSources.has(event.sourceId);
    }, (taskId, error) => console.error(`Code-host preflight failed for Task ${taskId}`, error));
  kernel.registerInputGroup(requests.handlers);

  return {
    requestDelivery: requests.requestDelivery,
    scheduleIntervalMs: Object.keys(hosts).length > 0 ? deliveryScheduleIntervalMs : undefined,
    schedule(at: string) {
      readableRepos = readableRepositories();
      requests.schedule(at);
    },
    recover() {
      delivery.recoverOpenDispatches();
      requests.recover();
    },
    async tick() {
      await requests.processNext();
      if (writableRepos.size > 0) {
        await delivery.processNextApproval();
        await delivery.processNextOpen();
      }
    },
  };
}
