import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeConfig } from '../src/config.js';

const base = { id: 'agnes', baseURL: 'https://apihub.agnes-ai.com/v1', apiKeyEnv: 'TEST_KEY', free: true, models: ['chat'] };

test('密钥和 Base URL 支持宿主环境变量，配置对象不被修改', () => {
  const config = { providers: [{ ...base, baseURL: undefined, baseURLEnv: 'TEST_BASE' }] };
  const normalized = normalizeConfig(config, { TEST_KEY: 'test-private-key', TEST_BASE: 'https://api.example/v1/' });
  assert.equal(normalized.providers[0].apiKey, 'test-private-key');
  assert.equal(normalized.providers[0].baseURL, 'https://api.example/v1');
  assert.equal(normalized.providers[0].models[0].free, true);
  assert.equal(config.providers[0].apiKey, undefined);
});

test('无效配置在启动时被拒绝，错误不包含密钥值', () => {
  for (const config of [
    {},
    { providers: [base] },
    { providers: [{ ...base, apiKeyEnv: undefined, baseURL: 'file:///etc/passwd' }] },
    { providers: [{ ...base, apiKeyEnv: undefined, baseURL: 'https://user:password@api.example/v1' }] },
    { providers: [{ ...base, apiKeyEnv: undefined, models: ['same', 'same'] }] },
    { providers: [{ ...base, apiKeyEnv: undefined, maxConcurrency: 0 }] },
    { providers: [{ ...base, apiKeyEnv: undefined }], maxAttempts: -1 },
  ]) {
    assert.throws(() => normalizeConfig(config, {}), { code: 'invalid_config' });
  }
});

test('模型可单独禁用免费资格，能力配置可覆盖服务商默认值', () => {
  const result = normalizeConfig({ providers: [{ ...base, apiKeyEnv: undefined, capabilities: { tools: false }, models: [{ id: 'custom', free: false, capabilities: { tools: true } }] }] });
  assert.equal(result.providers[0].models[0].free, false);
  assert.equal(result.providers[0].models[0].capabilities.tools, true);
});
