import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function installTestPersona(home, name = '阿岚') {
	const dir = join(home, 'fish-soul');
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, 'persona.json'), JSON.stringify({ name, description: '你是{{char}}。' }), { flag: 'wx' });
}
