import { join } from 'node:path';
import { dshHome } from '@zhaoyue-soul/shared/instance';

// 旧库共用的固定存储键。换卡、改名都不改变记忆、日程和作品的归属。
export const CHARACTER_ID = 'feiyu';

export function fishSoulDir() {
	return join(dshHome(), 'fish-soul');
}

export function configPath() {
	return join(dshHome(), 'fish-soul-config.json');
}
