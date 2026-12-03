import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { NormalizedSourceEvent, PollingSource } from '../../model.js';
import type { repositoryConfig } from '../../../repository-ci/model.js';
import { baseUrl, credential, fullSha, jsonRequest } from '../../../repository-ci/providers/http.js';

const pull = z.object({ number: z.number().int().positive(), title: z.string().min(1), body: z.string().nullable(),
  updated_at: z.iso.datetime({ offset: true }), draft: z.boolean(),
  head: z.object({ sha: z.string(), ref: z.string() }), base: z.object({ ref: z.string() }) });
export const githubPrMetadataFields = ['prNumber', 'headSha', 'baseBranch', 'draft'] as const;

export function createGithubPrSource(sourceId: string, repo: z.infer<typeof repositoryConfig>,
  hasOpenedChange: (repoKey: string, changeId: string) => boolean, request: typeof fetch = fetch): PollingSource {
  return { async read(cursor) {
    if (repo.provider !== 'github') throw new Error(`GitHub PR scan cannot read ${repo.repoKey}`);
    const api = `${baseUrl(repo, 'github')}/repos/${repo.projectRef.split('/').map(encodeURIComponent).join('/')}`;
    const page = cursor === undefined ? 1 : Number(cursor);
    if (!Number.isInteger(page) || page < 1 || page > 10)
      throw new Error(`GitHub PR pagination limit reached for ${repo.repoKey}`);
    const values = z.array(pull).parse(await jsonRequest<unknown>(
      `${api}/pulls?state=open&base=${encodeURIComponent(repo.targetBranch)}&per_page=100&page=${page}`,
      credential(repo), 'github', 'GET', undefined, request));
    const events: NormalizedSourceEvent[] = [];
    for (const item of values) {
      if (item.base.ref !== repo.targetBranch || hasOpenedChange(repo.repoKey, String(item.number))) continue;
      const body = item.body?.slice(0, 20_000) ?? '';
      const headSha = fullSha(item.head.sha);
      const externalId = `${repo.repoKey}#${item.number}`;
      const revision = createHash('sha256').update(JSON.stringify([
        item.updated_at, item.title, body, headSha, item.base.ref, item.draft])).digest('hex');
      events.push({ sourceId, externalId, objectKey: externalId, revision,
        kind: 'pull_request', title: item.title.slice(0, 200), body, repoKey: repo.repoKey,
        url: `${repo.hostUrl}/${repo.projectRef}/pull/${item.number}`, occurredAt: item.updated_at,
        attachments: [], metaData: { prNumber: item.number, headSha, baseBranch: item.base.ref, draft: item.draft } });
    }
    // shortcut: scan at most 1000 open PRs per repository; use Link pagination if a larger repository is added.
    return { events, nextCursor: values.length < 100 ? undefined : String(page + 1) };
  } };
}
