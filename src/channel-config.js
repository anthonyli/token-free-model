import { lstatSync, readFileSync } from 'node:fs';
import { GatewayError } from './errors.js';

// Provider origins are distributed with TF. Workspace price feeds can only
// select paths on that same origin, never redirect a saved API credential.
const bundled = {
  'pricing.json': new URL('../config/pricing.json', import.meta.url),
  'providers.json': new URL('../config/providers.json', import.meta.url),
  'official-pages.json': new URL('../config/official-pages.json', import.meta.url),
  'agnes-prices.json': new URL('../config/agnes-prices.json', import.meta.url),
  'offers.json': new URL('../config/offers.json', import.meta.url),
};

export function channelConfig(name, file = bundled[name]) {
  try {
    const info = lstatSync(file);
    if (!info.isFile() || info.size > 1024 * 1024) throw Error();
    const value = JSON.parse(readFileSync(file, 'utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { /* Never echo private JSON fragments. */ }
  throw new GatewayError('无法读取或解析渠道配置 ' + name, { code: 'invalid_config' });
}
