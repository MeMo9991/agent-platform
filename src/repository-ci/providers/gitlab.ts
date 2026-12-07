import { changeRef, changeSnapshot, type CodeHost } from '../model.js';
import { baseUrl, credential, fullSha, jsonRequest, type Repository } from './http.js';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

type Merge = { iid: number; state: string; source_branch: string; target_branch: string;
  source_project_id?: number | null; target_project_id?: number;
  sha: string; has_conflicts?: boolean; detailed_merge_status: string; merge_commit_sha?: string | null;
  squash_commit_sha?: string | null; squash?: boolean;
  diff_refs?: { base_sha: string; head_sha: string } };

const textComparison = z.object({ compare_timeout: z.literal(false), diffs: z.array(z.object({
  old_path: z.string().min(1), new_path: z.string().min(1), a_mode: z.string().min(1), b_mode: z.string().min(1),
  new_file: z.boolean(), renamed_file: z.boolean(), deleted_file: z.boolean(), diff: z.string().min(1),
  collapsed: z.literal(false).optional(), too_large: z.literal(false).optional(),
})).min(1) });

function changePatch(value: unknown) {
  const parsed = textComparison.safeParse(value);
  if (!parsed.success) return undefined;
  return parsed.data.diffs.map(({ diff, collapsed, too_large, ...file }) => ({ ...file,
    diff: diff.replace(/^@@ -\d+(,\d+)? \+\d+(,\d+)? @@/gm,
      (_, removed: string | undefined, added: string | undefined) => `@@ -${removed ?? ',1'} +${added ?? ',1'} @@`),
  })).sort((a, b) => a.new_path.localeCompare(b.new_path) || a.old_path.localeCompare(b.old_path));
}
export function createGitLabCodeHost(repo: Repository, fetcher: typeof fetch = fetch): CodeHost {
  if (repo.provider !== 'gitlab' || !repo.projectRef || repo.projectRef.startsWith('/'))
    throw new Error('GitLab repository identity is invalid');
  const api = `${baseUrl(repo, 'gitlab')}/projects/${encodeURIComponent(repo.projectRef)}`;
  const request = <T>(path: string, method?: string, body?: unknown) =>
    jsonRequest<T>(`${api}${path}`, credential(repo), 'gitlab', method, body, fetcher);
  async function branchSha(branch: string) {
    const value = await request<{ commit: { id: string } }>(`/repository/branches/${encodeURIComponent(branch)}`);
    return fullSha(value.commit.id);
  }
  async function target(branch: string) {
    if (branch !== repo.targetBranch) throw new Error('Target branch differs from repository configuration');
    return branchSha(branch);
  }
  const ref = (merge: Merge, targetSha: string) => changeRef.parse({ provider: 'gitlab', repoKey: repo.repoKey,
    id: String(merge.iid), sourceSha: fullSha(merge.sha), targetSha });
  return { repoKey: repo.repoKey, provider: 'gitlab', readTarget: target,
    async readBranch(branch) {
      if (!/^agent-platform\/[A-Za-z0-9_-]+$/.test(branch)) throw new Error('Task branch is invalid');
      try { return await branchSha(branch); }
      catch (error) {
        if (error instanceof Error && error.message === 'gitlab API GET returned HTTP 404') return undefined;
        throw error;
      }
    },
    async findChangeByBranch(branch) {
      if (!/^agent-platform\/[A-Za-z0-9_-]+$/.test(branch)) throw new Error('Task branch is invalid');
      let found: Merge | undefined;
      for (let page = 1; page <= 10; page++) {
        const changes = await request<Merge[]>(`/merge_requests?state=all&source_branch=${encodeURIComponent(branch)}&per_page=100&page=${page}`);
        for (const change of changes) {
          if (change.source_branch !== branch || change.target_branch !== repo.targetBranch) continue;
          if (!change.source_project_id || !change.target_project_id)
            throw new Error('GitLab merge request source project cannot be verified');
          if (change.source_project_id !== change.target_project_id) continue;
          if (found) throw new Error('Multiple GitLab merge requests match the task branch');
          found = change;
        }
        if (changes.length < 100) return found && ref(found, await target(repo.targetBranch));
      }
      throw new Error('GitLab merge-request pagination limit reached');
    },
    async openChange(input) {
      if (!input.sourceBranch || !/^agent-platform\/[A-Za-z0-9_-]+$/.test(input.sourceBranch) ||
          input.targetBranch !== repo.targetBranch || input.targetSha !== await target(repo.targetBranch) ||
          input.sourceSha !== await branchSha(input.sourceBranch))
        throw new Error('GitLab merge request target changed or branch is invalid');
      const project = await request<{ squash_option?: string; squash_commit_template?: string | null }>('');
      if (project.squash_option === 'never' ||
          (project.squash_commit_template && project.squash_commit_template !== '%{title}'))
        throw new Error('GitLab project must allow squash and use the default %{title} squash commit template');
      const merge = await request<Merge>('/merge_requests', 'POST', { source_branch: input.sourceBranch,
        target_branch: input.targetBranch, title: input.title ?? input.sourceBranch, squash: true });
      if (fullSha(merge.sha) !== input.sourceSha || merge.target_branch !== input.targetBranch || merge.squash !== true)
        throw new Error('Created GitLab merge request does not match the requested SHA, target or squash mode');
      return ref(merge, input.targetSha);
    },
    async approveChange(change) {
      if (change.provider !== 'gitlab' || change.repoKey !== repo.repoKey || !/^\d+$/.test(change.id))
        throw new Error('GitLab change belongs to another repository');
      await request(`/merge_requests/${change.id}/approve`, 'POST', { sha: fullSha(change.sourceSha) });
    },
    async readChange(change) {
      if (change.provider !== 'gitlab' || change.repoKey !== repo.repoKey || !/^\d+$/.test(change.id))
        throw new Error('GitLab change belongs to another repository');
      const merge = await request<Merge>(`/merge_requests/${change.id}`);
      if (merge.target_branch !== repo.targetBranch) throw new Error('GitLab merge request target changed');
      const targetSha = await target(repo.targetBranch);
      const mergedSha = merge.state === 'merged' && (merge.merge_commit_sha || merge.squash_commit_sha)
        ? fullSha(merge.merge_commit_sha || merge.squash_commit_sha) : undefined;
      const mergedCommit = mergedSha ? await request<{ parent_ids: string[] }>(
        `/repository/commits/${mergedSha}`) : undefined;
      let preMergeTargetSha = mergedCommit?.parent_ids.length === 2 &&
        fullSha(mergedCommit.parent_ids[1]!) === fullSha(merge.sha)
        ? fullSha(mergedCommit.parent_ids[0]!) : undefined;
      if (mergedSha && merge.squash_commit_sha) {
        preMergeTargetSha = undefined;
        const squashSha = fullSha(merge.squash_commit_sha);
        const squashCommit = squashSha === mergedSha ? mergedCommit!
          : await request<{ parent_ids: string[] }>(`/repository/commits/${squashSha}`);
        const linked = squashSha === mergedSha || (mergedCommit?.parent_ids.length === 2 &&
          fullSha(mergedCommit.parent_ids[1]!) === squashSha &&
          mergedCommit.parent_ids[0] === squashCommit.parent_ids[0]);
        if (linked && squashCommit.parent_ids.length === 1) {
          const comparison = await request<{ compare_timeout: boolean; diffs: unknown[] }>(
            `/repository/compare?from=${fullSha(merge.sha)}&to=${squashSha}&straight=true`);
          let contentVerified = comparison.compare_timeout === false &&
            Array.isArray(comparison.diffs) && comparison.diffs.length === 0;
          if (!contentVerified && merge.diff_refs?.head_sha === fullSha(merge.sha)) {
            const [sourceChanges, squashChanges] = await Promise.all([
              request(`/repository/compare?from=${fullSha(merge.diff_refs.base_sha)}&to=${fullSha(merge.sha)}&straight=true`),
              request(`/repository/compare?from=${fullSha(squashCommit.parent_ids[0]!)}&to=${squashSha}&straight=true`),
            ]);
            const sourcePatch = changePatch(sourceChanges), squashPatch = changePatch(squashChanges);
            contentVerified = Boolean(sourcePatch && squashPatch && isDeepStrictEqual(sourcePatch, squashPatch));
          }
          if (contentVerified)
            preMergeTargetSha = fullSha(squashCommit.parent_ids[0]!);
        }
      }
      return changeSnapshot.parse({ change: ref(merge, targetSha), state: merge.state === 'merged'
        ? 'merged' : merge.state === 'opened' ? 'open' : 'closed',
        sourceSha: fullSha(merge.sha), targetSha, mergedSha, preMergeTargetSha,
        gate: merge.has_conflicts === true ? 'blocked' : merge.state === 'merged' ? 'ready'
          : ['mergeable', 'ci_must_pass', 'ci_still_running'].includes(merge.detailed_merge_status) ? 'ready'
          : ['conflict', 'not_approved'].includes(merge.detailed_merge_status) ? 'blocked' : 'unknown',
        observedAt: new Date().toISOString() });
    },
    async merge() { throw new Error('GitLab target-SHA-safe merge mode has not been verified'); },
  };
}
