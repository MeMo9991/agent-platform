import type { GroupVerifier, MavenVerification } from '../verification.js';

export function mavenVerifier({ buildFile, testJvmArgs = [] }: MavenVerification,
  tools: { settings?: string; javaHome?: string }, groupBuild = false): GroupVerifier {
  const args = [...(tools.settings ? ['-gs', tools.settings] : []), '-B', '-ntp', '-f', buildFile];
  const jvmArgs = testJvmArgs.length ? [`-DargLine=${testJvmArgs.join(' ')}`] : [];
  return {
    ...(groupBuild ? { buildFile, moduleSelection: 'changed-maven' as const } : {}),
    checks: groupBuild ? [
      { command: 'mvn', args: [...args, '-pl', '${CHANGED_MODULES}', '-am', '-DskipTests', 'install'], timeoutMs: 600000 },
      { command: 'mvn', args: [...args, '-pl', '${CHANGED_MODULES}', '-Dtest=${CHANGED_TESTS}',
        '-Dsurefire.failIfNoSpecifiedTests=false', ...jvmArgs, 'verify'], timeoutMs: 600000 },
    ] : [{ command: 'mvn', args: [...args, ...jvmArgs, 'verify'], timeoutMs: 600000 }],
    verify: { mode: 'platform', workspace: 'copy', prepare: [],
      env: { MAVEN_OPTS: '-Dmaven.repo.local=${CACHE}', ...(tools.javaHome ? { JAVA_HOME: tools.javaHome } : {}) },
      cacheKeyFiles: [buildFile] },
  };
}
