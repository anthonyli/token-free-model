import { channelConfig } from './channel-config.js';

// Account grants still require a separate opt-in, model list and budget.
export const providerPresets = channelConfig('providers.json');
export const { accountSources } = providerPresets;
export const googleModels = new Map(providerPresets.accounts.gemini.models.map(m => [m.id, m]));
export const isGeminiAccount = p => p.id === 'gemini' && p.kind === 'allowance' &&
  p.baseURL === providerPresets.accounts.gemini.baseURL;

export const envPrefix = id => id.toUpperCase().replaceAll('-', '_');
export const isCloudAccount = value => typeof value === 'string' && /^[a-f\d]{32}$/i.test(value);
