export function createConfigFixture() {
  return { platform: {
    projectGroups: [
      { projectKey: 'agent-platform', repositories: [{ repoKey: 'agent-platform', provider: 'github',
        hostUrl: 'https://github.com', projectRef: 'MeMo9991/agent-platform', targetBranch: 'main',
        credentialsRef: 'env:FIXTURE_GITHUB_TOKEN', localPath: '.' }] },
      { projectKey: 'devops-project-cloudbom', repositories: [] },
    ],
    interaction: { credentialFile: '~/.config/agent-platform/local-api.token' },
  }, schedules: [
    { id: 'devops-assigned', enabled: false, intervalSeconds: 300, runOnStart: true,
      projectKey: 'devops-project-cloudbom', kind: 'devops-defect-poll', businessProjectId: 1, pageSize: 10 },
    { id: 'agent-platform-prs', enabled: false, intervalSeconds: 300, runOnStart: false,
      projectKey: 'agent-platform', kind: 'github-pr-poll' },
  ] };
}
