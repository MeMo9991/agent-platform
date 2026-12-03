import test from 'node:test';
import assert from 'node:assert/strict';
import { createGitHubCodeHost } from '../src/repository-ci/providers/github.js';
import { createGitLabCodeHost } from '../src/repository-ci/providers/gitlab.js';
import { credential } from '../src/repository-ci/providers/http.js';

test('code-host credentials reject invisible characters before making an HTTP request', () => {
  const repo = { repoKey: 'repo', provider: 'github' as const, hostUrl: 'https://github.com',
    projectRef: 'team/repo', targetBranch: 'main',
    credentialsRef: 'env:AGENT_STAGE5_TEST_TOKEN', localChecks: [] };
  try {
    process.env.AGENT_STAGE5_TEST_TOKEN = 'fixture-token\r';
    assert.throws(() => credential(repo), /whitespace, control or non-ASCII/);
    process.env.AGENT_STAGE5_TEST_TOKEN = 'fixture-token';
    assert.equal(credential(repo), 'fixture-token');
  } finally { delete process.env.AGENT_STAGE5_TEST_TOKEN; }
});

test('code host approval payloads pin the reviewed source commit', async () => {
  const sourceSha = 'a'.repeat(40);
  const targetSha = 'b'.repeat(40);
  const base = { repoKey: 'repo', projectRef: 'team/repo', targetBranch: 'main',
    credentialsRef: 'env:AGENT_STAGE5_TEST_TOKEN', localChecks: [] };
  const requests: unknown[] = [];
  const fetcher: typeof fetch = async (_url, init) => {
    assert.equal(init?.method, 'POST');
    requests.push(JSON.parse(String(init?.body)));
    return Response.json({});
  };
  try {
    process.env.AGENT_STAGE5_TEST_TOKEN = 'fixture-token';
    const github = createGitHubCodeHost({ ...base, provider: 'github', hostUrl: 'https://github.com' }, fetcher);
    const gitlab = createGitLabCodeHost({ ...base, provider: 'gitlab', hostUrl: 'https://gitlab.example.test' }, fetcher);
    for (const host of [github, gitlab]) await host.approveChange!({
      provider: host.provider, repoKey: 'repo', id: '1', sourceSha, targetSha });
    assert.deepEqual(requests, [{ event: 'APPROVE', commit_id: sourceSha }, { sha: sourceSha }]);
  } finally { delete process.env.AGENT_STAGE5_TEST_TOKEN; }
});

test('code hosts recover only a missing task branch, not other read failures', async () => {
  process.env.AGENT_STAGE5_TEST_TOKEN = 'fixture-token';
  const base = { repoKey: 'repo', targetBranch: 'main',
    credentialsRef: 'env:AGENT_STAGE5_TEST_TOKEN', localChecks: [] };
  try {
    const github = createGitHubCodeHost({ ...base, provider: 'github', hostUrl: 'https://github.com',
      projectRef: 'team/repo' }, (async () => new Response(null, { status: 404 })) as typeof fetch);
    const gitlab = createGitLabCodeHost({ ...base, provider: 'gitlab',
      hostUrl: 'https://gitlab.example.test', projectRef: 'team/repo' },
    (async () => new Response(null, { status: 404 })) as typeof fetch);
    assert.equal(await github.readBranch?.('agent-platform/task'), undefined);
    assert.equal(await gitlab.readBranch?.('agent-platform/task'), undefined);
    await assert.rejects(github.readBranch?.('main'), /Task branch is invalid/);
    const denied = createGitHubCodeHost({ ...base, provider: 'github', hostUrl: 'https://github.com',
      projectRef: 'team/repo' }, (async () => new Response(null, { status: 403 })) as typeof fetch);
    await assert.rejects(denied.readBranch?.('agent-platform/task'), /HTTP 403/);
  } finally { delete process.env.AGENT_STAGE5_TEST_TOKEN; }
});

test('code-host recovery accepts a unique same-repository change and rejects ambiguous matches', async () => {
  const base = { repoKey: 'repo', projectRef: 'team/repo', targetBranch: 'main',
    credentialsRef: 'env:AGENT_STAGE5_TEST_TOKEN', localChecks: [] };
  const taskBranch = 'agent-platform/task';
  const sourceSha = 'a'.repeat(40);
  const targetSha = 'b'.repeat(40);
  const pull = { number: 2, head: { sha: sourceSha, ref: taskBranch, repo: { full_name: 'Team/Repo' } }, base: { ref: 'main' } };
  const merge = { iid: 2, sha: sourceSha, source_branch: taskBranch, target_branch: 'main',
    source_project_id: 10, target_project_id: 10 };
  const pulls = [{ ...pull, number: 1, head: { ...pull.head, repo: { full_name: 'team/fork' } } }, pull];
  const merges = [{ ...merge, iid: 1, source_project_id: 11 }, merge];
  const fetcher: typeof fetch = async url => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/pulls')) return Response.json(pulls);
    if (path.endsWith('/merge_requests')) return Response.json(merges);
    assert.match(path, /\/branches\/main$/);
    return Response.json({ commit: { sha: targetSha, id: targetSha } });
  };
  try {
    process.env.AGENT_STAGE5_TEST_TOKEN = 'fixture-token';
    const github = createGitHubCodeHost({ ...base, provider: 'github', hostUrl: 'https://github.com' }, fetcher);
    const gitlab = createGitLabCodeHost({ ...base, provider: 'gitlab', hostUrl: 'https://gitlab.example.test' }, fetcher);
    for (const host of [github, gitlab]) assert.equal((await host.findChangeByBranch!(taskBranch))?.id, '2');
    pulls.push({ ...pull, number: 3 });
    merges.push({ ...merge, iid: 3 });
    for (const host of [github, gitlab]) await assert.rejects(host.findChangeByBranch!(taskBranch), /Multiple/);
  } finally { delete process.env.AGENT_STAGE5_TEST_TOKEN; }
});

test('merged snapshots expose the platform commit parent for target-SHA receipt checks', async () => {
  process.env.AGENT_STAGE5_TEST_TOKEN = 'fixture-token';
  const sourceSha = 'a'.repeat(40);
  const approvedTarget = 'b'.repeat(40);
  const mergedSha = 'c'.repeat(40);
  const currentTarget = 'd'.repeat(40);
  let githubParents = [{ sha: approvedTarget }, { sha: sourceSha }];
  let gitlabParents = [approvedTarget, sourceSha];
  try {
    const base = { repoKey: 'repo', targetBranch: 'main',
      credentialsRef: 'env:AGENT_STAGE5_TEST_TOKEN', localChecks: [] };
    const github = createGitHubCodeHost({ ...base, provider: 'github', hostUrl: 'https://github.com',
      projectRef: 'team/repo' }, (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/pulls/42')) return Response.json({ number: 42, state: 'closed', merged: true,
        merge_commit_sha: mergedSha, mergeable: null, mergeable_state: 'unknown',
        head: { sha: sourceSha, ref: 'agent-platform/task' }, base: { sha: currentTarget, ref: 'main' } });
      if (url.includes(`/commits/${mergedSha}`)) return Response.json({ parents: githubParents });
      if (url.includes('/branches/main')) return Response.json({ commit: { sha: currentTarget } });
      throw new Error(`Unexpected GitHub request ${url}`);
    }) as typeof fetch);
    const githubSnapshot = await github.readChange({ provider: 'github', repoKey: 'repo',
      id: '42', sourceSha, targetSha: approvedTarget });
    assert.equal(githubSnapshot.mergedSha, mergedSha);
    assert.equal(githubSnapshot.preMergeTargetSha, approvedTarget);
    githubParents = [{ sha: 'e'.repeat(40) }];
    assert.equal((await github.readChange({ provider: 'github', repoKey: 'repo',
      id: '42', sourceSha, targetSha: approvedTarget })).preMergeTargetSha, undefined);
    githubParents = [{ sha: 'e'.repeat(40) }, { sha: sourceSha }];
    assert.notEqual((await github.readChange({ provider: 'github', repoKey: 'repo',
      id: '42', sourceSha, targetSha: approvedTarget })).preMergeTargetSha, approvedTarget);
    const gitlab = createGitLabCodeHost({ ...base, provider: 'gitlab',
      hostUrl: 'https://gitlab.example.test', projectRef: 'team/repo' },
    (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/merge_requests/42')) return Response.json({ iid: 42, state: 'merged',
        source_branch: 'agent-platform/task', target_branch: 'main', sha: sourceSha,
        detailed_merge_status: 'mergeable', merge_commit_sha: mergedSha });
      if (url.includes(`/repository/commits/${mergedSha}`)) return Response.json({ parent_ids: gitlabParents });
      if (url.includes('/repository/branches/main')) return Response.json({ commit: { id: currentTarget } });
      throw new Error(`Unexpected GitLab request ${url}`);
    }) as typeof fetch);
    const gitlabSnapshot = await gitlab.readChange({ provider: 'gitlab', repoKey: 'repo',
      id: '42', sourceSha, targetSha: approvedTarget });
    assert.equal(gitlabSnapshot.mergedSha, mergedSha);
    assert.equal(gitlabSnapshot.preMergeTargetSha, approvedTarget);
    gitlabParents = [approvedTarget];
    assert.equal((await gitlab.readChange({ provider: 'gitlab', repoKey: 'repo',
      id: '42', sourceSha, targetSha: approvedTarget })).preMergeTargetSha, undefined);
  } finally { delete process.env.AGENT_STAGE5_TEST_TOKEN; }
});

test('change reads ignore remote CI and branch rules while retaining conflicts and target identity', async () => {
  process.env.AGENT_STAGE5_TEST_TOKEN = 'fixture-token';
  const sourceSha = 'a'.repeat(40);
  const targetSha = 'b'.repeat(40);
  let githubMergeable: boolean | null = true;
  let gitlabStatus = 'ci_must_pass';
  let gitlabConflicts = false;
  let targetBranch = 'main';
  const fetcher: typeof fetch = async input => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/pulls/42')) return Response.json({ number: 42, state: 'open', merged: false,
      mergeable: githubMergeable, mergeable_state: 'blocked',
      head: { sha: sourceSha, ref: 'agent-platform/task' }, base: { sha: targetSha, ref: targetBranch } });
    if (path.endsWith('/merge_requests/42')) return Response.json({ iid: 42, state: 'opened', sha: sourceSha,
      source_branch: 'agent-platform/task', target_branch: targetBranch,
      detailed_merge_status: gitlabStatus, has_conflicts: gitlabConflicts });
    if (path.endsWith('/branches/main')) return Response.json({ commit: { sha: targetSha, id: targetSha } });
    throw new Error(`Unexpected remote CI or branch-rule request: ${path}`);
  };
  try {
    const base = { repoKey: 'repo', targetBranch: 'main', projectRef: 'team/repo',
      credentialsRef: 'env:AGENT_STAGE5_TEST_TOKEN', localChecks: [] };
    const github = createGitHubCodeHost({ ...base, provider: 'github', hostUrl: 'https://github.com' }, fetcher);
    const gitlab = createGitLabCodeHost({ ...base, provider: 'gitlab', hostUrl: 'https://gitlab.example.test' }, fetcher);
    const snapshot = (host: typeof github) => host.readChange({ provider: host.provider,
      repoKey: 'repo', id: '42', sourceSha, targetSha });
    assert.equal((await snapshot(github)).gate, 'ready');
    assert.equal((await snapshot(gitlab)).gate, 'ready');
    gitlabStatus = 'ci_still_running';
    assert.equal((await snapshot(gitlab)).gate, 'ready');
    githubMergeable = false;
    gitlabConflicts = true;
    assert.equal((await snapshot(github)).gate, 'blocked');
    assert.equal((await snapshot(gitlab)).gate, 'blocked');
    githubMergeable = null;
    gitlabConflicts = false;
    gitlabStatus = 'checking';
    assert.equal((await snapshot(github)).gate, 'unknown');
    assert.equal((await snapshot(gitlab)).gate, 'unknown');
    targetBranch = 'other';
    for (const host of [github, gitlab]) await assert.rejects(snapshot(host), /target changed/);
  } finally { delete process.env.AGENT_STAGE5_TEST_TOKEN; }
});
