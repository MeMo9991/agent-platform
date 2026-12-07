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

test('GitLab creates squash MRs with the approved title and rejects incompatible project settings', async () => {
  const sourceSha = 'a'.repeat(40);
  const targetSha = 'b'.repeat(40);
  const title = 'Task<11503986> 工程配置ECN中增加显示工程配置表版本号';
  let project = { squash_option: 'default_off', squash_commit_template: '%{title}' };
  let squash = true;
  let posts = 0;
  process.env.AGENT_STAGE5_TEST_TOKEN = 'fixture-token';
  try {
    const host = createGitLabCodeHost({ repoKey: 'repo', provider: 'gitlab',
      hostUrl: 'https://gitlab.example.test', projectRef: 'team/repo', targetBranch: 'main',
      credentialsRef: 'env:AGENT_STAGE5_TEST_TOKEN', localChecks: [] }, async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (init?.method === 'POST') {
        posts++;
        assert.deepEqual(JSON.parse(String(init.body)), { source_branch: 'agent-platform/task',
          target_branch: 'main', title, squash: true });
        return Response.json({ iid: 42, sha: sourceSha, target_branch: 'main', squash });
      }
      if (path.endsWith('/branches/main')) return Response.json({ commit: { id: targetSha } });
      if (path.includes('/branches/')) return Response.json({ commit: { id: sourceSha } });
      assert.ok(path.endsWith('/projects/team%2Frepo'));
      return Response.json(project);
    });
    const request = { sourceSha, targetSha, targetBranch: 'main', sourceBranch: 'agent-platform/task', title };
    assert.equal((await host.openChange(request)).sourceSha, sourceSha);
    project.squash_commit_template = '%{all_commits}';
    await assert.rejects(host.openChange(request), /default.*title/);
    project = { squash_option: 'never', squash_commit_template: '%{title}' };
    await assert.rejects(host.openChange(request), /allow squash/);
    assert.equal(posts, 1);
    project = { squash_option: 'default_on', squash_commit_template: '' };
    squash = false;
    await assert.rejects(host.openChange(request), /squash mode/);
  } finally { delete process.env.AGENT_STAGE5_TEST_TOKEN; }
});

for (const scenario of ['matching', 'line-offset', 'changed-content', 'changed-mode', 'truncated', 'timeout', 'wrong-head'] as const)
  test(`GitLab squash after target advancement verifies the change patch: ${scenario}`, async () => {
    const sourceSha = 'a'.repeat(40), targetSha = 'b'.repeat(40), squashSha = 'c'.repeat(40);
    const mergedSha = 'd'.repeat(40), baseSha = 'e'.repeat(40);
    process.env.AGENT_STAGE5_TEST_TOKEN = 'fixture-token';
    try {
      const host = createGitLabCodeHost({ repoKey: 'repo', provider: 'gitlab', hostUrl: 'https://gitlab.example.test',
        projectRef: 'team/repo', targetBranch: 'main', credentialsRef: 'env:AGENT_STAGE5_TEST_TOKEN', localChecks: [] },
      async input => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/merge_requests/42')) return Response.json({ iid: 42, state: 'merged',
          source_branch: 'agent-platform/task', target_branch: 'main', sha: sourceSha,
          merge_commit_sha: mergedSha, squash_commit_sha: squashSha,
          diff_refs: { base_sha: baseSha, head_sha: scenario === 'wrong-head' ? baseSha : sourceSha } });
        if (url.pathname.endsWith(`/commits/${mergedSha}`))
          return Response.json({ parent_ids: [targetSha, squashSha] });
        if (url.pathname.endsWith(`/commits/${squashSha}`)) return Response.json({ parent_ids: [targetSha] });
        if (url.pathname.endsWith('/compare')) {
          const from = url.searchParams.get('from'), to = url.searchParams.get('to');
          if (from === sourceSha && to === squashSha)
            return Response.json({ compare_timeout: false, diffs: [{ new_path: 'unrelated.java', diff: '+target work' }] });
          assert.ok((from === baseSha && to === sourceSha) || (from === targetSha && to === squashSha));
          const squashed = from === targetSha;
          return Response.json({ compare_timeout: squashed && scenario === 'timeout', diffs: [{
            old_path: 'src/fix.java', new_path: 'src/fix.java', a_mode: '100644',
            b_mode: squashed && scenario === 'changed-mode' ? '100755' : '100644',
            new_file: false, renamed_file: false, deleted_file: false,
            too_large: squashed && scenario === 'truncated',
            diff: squashed && scenario === 'changed-content' ? '@@ -1 +1 @@\n-before\n+unreviewed\n'
              : squashed && scenario === 'line-offset' ? '@@ -20 +20 @@\n-before\n+reviewed\n'
                : '@@ -1 +1 @@\n-before\n+reviewed\n',
          }] });
        }
        assert.ok(url.pathname.endsWith('/branches/main'));
        return Response.json({ commit: { id: mergedSha } });
      });
      const snapshot = await host.readChange({ provider: 'gitlab', repoKey: 'repo', id: '42', sourceSha, targetSha });
      assert.equal(snapshot.preMergeTargetSha, ['matching', 'line-offset'].includes(scenario) ? targetSha : undefined);
    } finally { delete process.env.AGENT_STAGE5_TEST_TOKEN; }
  });

for (const scenario of ['merge', 'fast-forward', 'different-content', 'timeout', 'missing-diffs',
  'wrong-squash-parent', 'wrong-merge-parent', 'unlinked-squash'] as const)
  test(`GitLab squash merge receipt verifies source content and target ancestry: ${scenario}`, async () => {
    const sourceSha = 'a'.repeat(40);
    const targetSha = 'b'.repeat(40);
    const squashSha = 'c'.repeat(40);
    const mergedSha = scenario === 'fast-forward' ? squashSha : 'd'.repeat(40);
    const otherSha = 'e'.repeat(40);
    process.env.AGENT_STAGE5_TEST_TOKEN = 'fixture-token';
    try {
      const host = createGitLabCodeHost({ repoKey: 'repo', provider: 'gitlab',
        hostUrl: 'https://gitlab.example.test', projectRef: 'team/repo', targetBranch: 'main',
        credentialsRef: 'env:AGENT_STAGE5_TEST_TOKEN', localChecks: [] }, async input => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/merge_requests/42')) return Response.json({ iid: 42, state: 'merged',
          source_branch: 'agent-platform/task', target_branch: 'main', sha: sourceSha,
          merge_commit_sha: mergedSha, squash_commit_sha: squashSha, detailed_merge_status: 'merged' });
        if (url.pathname.endsWith(`/commits/${squashSha}`)) return Response.json({
          parent_ids: [scenario === 'wrong-squash-parent' ? otherSha : targetSha] });
        if (url.pathname.endsWith(`/commits/${mergedSha}`)) return Response.json({
          parent_ids: [scenario === 'wrong-merge-parent' ? otherSha : targetSha,
            scenario === 'unlinked-squash' ? sourceSha : squashSha] });
        if (url.pathname.endsWith('/compare')) {
          assert.equal(url.searchParams.get('from'), sourceSha);
          assert.equal(url.searchParams.get('to'), squashSha);
          assert.equal(url.searchParams.get('straight'), 'true');
          return Response.json({ compare_timeout: scenario === 'timeout',
            ...(scenario === 'missing-diffs' ? {} : { diffs: scenario === 'different-content' ? [{ diff: '+unreviewed' }] : [] }) });
        }
        assert.ok(url.pathname.endsWith('/branches/main'));
        return Response.json({ commit: { id: otherSha } });
      });
      const snapshot = await host.readChange({ provider: 'gitlab', repoKey: 'repo', id: '42', sourceSha, targetSha });
      assert.equal(snapshot.sourceSha, sourceSha);
      assert.equal(snapshot.mergedSha, mergedSha);
      assert.equal(snapshot.preMergeTargetSha, ['merge', 'fast-forward'].includes(scenario) ? targetSha : undefined);
    } finally { delete process.env.AGENT_STAGE5_TEST_TOKEN; }
  });
