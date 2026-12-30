/**
 * Include DSH packages installed beside the core before using the shared resolver's host paths.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	candidateRoots as sharedCandidateRoots,
	importDshPackage,
	loadHostDeps as sharedLoadHostDeps,
	wrapHostDefineTool,
} from '@zhaoyue-soul/shared/hostdeps';

const SELF_MODULES = join(dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', '@deepseek-ai');

export { importDshPackage, wrapHostDefineTool };

export function candidateRoots() {
	return sharedCandidateRoots([SELF_MODULES]);
}

export async function loadHostDeps() {
	return sharedLoadHostDeps([SELF_MODULES]);
}
