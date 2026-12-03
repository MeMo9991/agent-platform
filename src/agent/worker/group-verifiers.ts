import type { GroupVerification, GroupVerifier } from './verification.js';
import { mavenVerifier } from './verifiers/maven.js';
import { npmVerifier } from './verifiers/npm.js';

export function groupVerifier(verification: GroupVerification, groupBuild = false): GroupVerifier {
  if (verification.type === 'npm') return npmVerifier();
  return mavenVerifier(verification, { settings: process.env.MAVEN_SETTINGS, javaHome: process.env.JAVA_HOME }, groupBuild);
}
