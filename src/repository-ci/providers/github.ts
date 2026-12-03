import { changeRef, changeSnapshot, type CodeHost } from '../model.js';
import { baseUrl, credential, fullSha, jsonRequest, type Repository } from './http.js';

type Pull = { number: number; state: string; merged: boolean; mergeable: boolean | null;
  merge_commit_sha?: string | null;
  head: { sha: string; ref: string; repo?: { full_name: string } | null }; base: { sha: string; ref: string } };
export function createGitHubCodeHost(repo: Repository, fetcher: typeof fetch = fetch): CodeHost {
  if (repo.provider !== 'github' || !/^[^/]+\/[^/]+$/.test(repo.projectRef))
    throw new Error('GitHub repository identity is invalid');
  const api = `${baseUrl(repo, 'github')}/repos/${repo.projectRef.split('/').map(encodeURIComponent).join('/')}`;
  const request = <T>(path: string, method?: string, body?: unknown) =>
    jsonRequest<T>(`${api}${path}`, credential(repo), 'github', method, body, fetcher);
  async function branchSha(branch: string) {
    const value = await request<{ commit: { sha: string } }>(`/branches/${encodeURIComponent(branch)}`);
    return fullSha(value.commit.sha);
  }
  async function target(branch: string) {
    if (branch !== repo.targetBranch) throw new Error('Target branch differs from repository configuration');
    return branchSha(branch);
  }
  const ref = (pull: Pull, targetSha: string) => changeRef.parse({ provider: 'github', repoKey: repo.repoKey,
    id: String(pull.number), sourceSha: fullSha(pull.head.sha), targetSha });
  return { repoKey: repo.repoKey, provider: 'github', readTarget: target,
    async readBranch(branch) {
      if (!/^agent-platform\/[A-Za-z0-9_-]+$/.test(branch)) throw new Error('Task branch is invalid');
      try { return await branchSha(branch); }
      catch (error) {
        if (error instanceof Error && error.message === 'github API GET returned HTTP 404') return undefined;
        throw error;
      }
    },
    async findChangeByBranch(branch) {
      if (!/^agent-platform\/[A-Za-z0-9_-]+$/.test(branch)) throw new Error('Task branch is invalid');
      const owner = repo.projectRef.split('/')[0]!;
      let found: Pull | undefined;
      for (let page = 1; page <= 10; page++) {
        const pulls = await request<Pull[]>(`/pulls?state=all&head=${encodeURIComponent(`${owner}:${branch}`)}&per_page=100&page=${page}`);
        for (const pull of pulls) {
          if (pull.head.ref !== branch || pull.base.ref !== repo.targetBranch) continue;
          if (!pull.head.repo?.full_name) throw new Error('GitHub pull request source repository cannot be verified');
          if (pull.head.repo.full_name.toLowerCase() !== repo.projectRef.toLowerCase()) continue;
          if (found) throw new Error('Multiple GitHub pull requests match the task branch');
          found = pull;
        }
        if (pulls.length < 100) return found && ref(found, await target(repo.targetBranch));
      }
      throw new Error('GitHub pull-request pagination limit reached');
    },
    async openChange(input) {
      if (!input.sourceBranch || !/^agent-platform\/[A-Za-z0-9_-]+$/.test(input.sourceBranch) ||
          input.targetBranch !== repo.targetBranch || input.targetSha !== await target(repo.targetBranch) ||
          input.sourceSha !== await branchSha(input.sourceBranch))
        throw new Error('GitHub pull request target changed or branch is invalid');
      const pull = await request<Pull>('/pulls', 'POST', { head: input.sourceBranch,
        base: input.targetBranch, title: input.title ?? input.sourceBranch });
      if (fullSha(pull.head.sha) !== input.sourceSha || pull.base.ref !== input.targetBranch)
        throw new Error('Created GitHub pull request does not match the requested SHA and target');
      return ref(pull, input.targetSha);
    },
    async approveChange(change) {
      if (change.provider !== 'github' || change.repoKey !== repo.repoKey || !/^\d+$/.test(change.id))
        throw new Error('GitHub change belongs to another repository');
      await request(`/pulls/${change.id}/reviews`, 'POST', { event: 'APPROVE', commit_id: fullSha(change.sourceSha) });
    },
    async readChange(change) {
      if (change.provider !== 'github' || change.repoKey !== repo.repoKey || !/^\d+$/.test(change.id))
        throw new Error('GitHub change belongs to another repository');
      const pull = await request<Pull>(`/pulls/${change.id}`);
      if (pull.base.ref !== repo.targetBranch) throw new Error('GitHub pull request target changed');
      const targetSha = await target(repo.targetBranch);
      const mergedSha = pull.merged && pull.merge_commit_sha ? fullSha(pull.merge_commit_sha) : undefined;
      const mergedCommit = mergedSha ? await request<{ parents: { sha: string }[] }>(`/commits/${mergedSha}`) : undefined;
      const preMergeTargetSha = mergedCommit?.parents.length === 2 &&
        fullSha(mergedCommit.parents[1]!.sha) === fullSha(pull.head.sha)
        ? fullSha(mergedCommit.parents[0]!.sha) : undefined;
      return changeSnapshot.parse({ change: ref(pull, targetSha), state: pull.merged ? 'merged'
        : pull.state === 'open' ? 'open' : 'closed', sourceSha: fullSha(pull.head.sha), targetSha,
        mergedSha, preMergeTargetSha,
        gate: pull.merged || pull.mergeable === true ? 'ready' : pull.mergeable === false ? 'blocked' : 'unknown',
        observedAt: new Date().toISOString() });
    },
    async merge() { throw new Error('GitHub target-SHA-safe merge mode has not been verified'); },
  };
}
