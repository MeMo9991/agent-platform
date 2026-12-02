import type { Task } from '../agent/task/model.js';
import type { PlatformConfig } from '../configuration/config.js';
import { autoPrRuleRef } from './auto-pr.js';

export function createWorkerRiskPolicy(repositories: PlatformConfig['repositories'], policyVersion: string) {
  return { assess(task: Task): 'high' | 'unknown' {
    if (task.mandate.authority.kind === 'human_approval') return 'high';
    const repo = repositories.find(item => item.repoKey === task.repoKey);
    return repo && task.mandate.authority.kind === 'auto_pr' &&
      task.mandate.authority.ruleRef === autoPrRuleRef(repo, policyVersion) ? 'high' : 'unknown';
  } };
}
