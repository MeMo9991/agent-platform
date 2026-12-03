import type { GroupVerifier, MavenVerification } from '../verification.js';

export function mavenVerifier({ buildFile }: MavenVerification,
  tools: { settings?: string; javaHome?: string }, groupBuild = false): GroupVerifier {
  const args = [...(tools.settings ? ['-gs', tools.settings] : []), '-B', '-ntp', '-f', buildFile];
  return {
    ...(groupBuild ? { buildFile, moduleSelection: 'changed-maven' as const } : {}),
    checks: [{ command: 'mvn', args: [...args,
      ...(groupBuild ? ['-pl', '${CHANGED_MODULES}', '-am'] : []), 'verify'], timeoutMs: 600000 }],
    verify: { mode: 'platform', workspace: 'copy', prepare: [],
      env: { MAVEN_OPTS: '-Dmaven.repo.local=${CACHE}', ...(tools.javaHome ? { JAVA_HOME: tools.javaHome } : {}) },
      cacheKeyFiles: [buildFile] },
  };
}
