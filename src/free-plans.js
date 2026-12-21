import { pageSources, planExhaustedCodes } from './official-pages.js';
import { suspendFreeKey } from './free-keys.js';
import { isCloudAccount, providerPresets } from './channel-presets.js';
import { nextDailyReset } from './quota.js';

// Public pricing pages have no access to credentials. Only a validated,
// connected preset can send an authenticated read on its own API origin.
export function freePlan(p) {
  if (p.pricePolicy?.requirePlan && !p.catalogOnly) return pageSources[p.id]?.plan;
}

const blocked = summary => ({ blocked: true, summary });
const dayMs = 86_400_000;
const dayEnd = now => (Math.floor(now / dayMs) + 1) * dayMs;
const dailyStop = (until, reset) => ({
  ...blocked('今日免费额度已用尽，' + (reset === 'pacificDay' ? '美国太平洋时间' : 'UTC ') + '00:00 重置后重新核验。'),
  resetsAt: until,
});
const exhausted = () => blocked('免费额度不足或已用尽，补充额度后请重新确认免费套餐。');
const inactive = () => blocked('上游提示免费套餐失效或需要付费，请核对套餐和密钥后重新确认。');
const unknownBalance = () => blocked('无法核实免费套餐和剩余字符额度，已暂停，等待下次同步。');

function subscription(plan, result) {
  const { tier, status, character_limit: limit, character_count: used, current_overage: overage } = result;
  if (tier !== plan.tier || status !== plan.status) return blocked('订阅接口未确认有效的 Free 套餐，已暂停。');
  if (result.max_credit_limit_extension !== 0 || result.allowed_to_extend_character_limit === true ||
      result.can_extend_character_limit === true ||
      (result.max_character_limit_extension != null && result.max_character_limit_extension !== 0) ||
      (overage != null && !/^0(?:\.0+)?$/.test(String(overage.amount)))) {
    return blocked('订阅接口未确认已关闭超额计费，已暂停。');
  }
  if (![limit, used].every(v => Number.isSafeInteger(v) && v >= 0) || limit > plan.limit) return unknownBalance();
  const remaining = Math.max(0, limit - used);
  const reset = result.next_character_count_reset_unix * 1000;
  return {
    remaining, limit, unit: 'characters', blocked: !remaining,
    ...(Number.isSafeInteger(reset) && reset > Date.now() && { resetsAt: reset }),
    summary: remaining ? '本期剩余 ' + remaining + ' / ' + limit + ' 字符额度。' :
      '本期免费字符额度已用尽，待订阅接口确认有余量后恢复。',
  };
}

function neurons(plan, result, checkedAt) {
  const accounts = result.data?.viewer?.accounts;
  const rows = Array.isArray(accounts) && accounts.length === 1 && accounts[0]?.aiInferenceAdaptiveGroups;
  const used = Array.isArray(rows) && rows.length === 1 && rows[0]?.sum?.totalNeurons;
  if ((result.errors != null && (!Array.isArray(result.errors) || result.errors.length)) ||
      !Number.isFinite(used) || used < 0 || dayEnd(checkedAt) <= Date.now()) return { summary: plan.unavailable };
  if (used >= plan.daily) return dailyStop(dayEnd(checkedAt));
  // Adaptive analytics can be sampled or delayed. Never present a balance
  // inferred from missing rows or local request counters as a live limit.
  const remaining = Math.floor(plan.daily - used);
  return { remaining, limit: plan.daily, unit: 'neurons', estimated: true, resetsAt: dayEnd(checkedAt),
    summary: '今日预计剩余 ' + remaining + ' / ' + plan.daily + ' Neurons，分析数据可能延迟。' };
}

async function lookup(p, plan, checkedAt, fetch, signal, readJSON) {
  const url = new URL(plan.path, p.baseURL);
  if (url.protocol !== 'https:' || url.origin !== new URL(p.baseURL).origin || url.pathname !== plan.path ||
      url.username || url.password || url.search || url.hash) return blocked('额度查询地址无效，已暂停。');
  const options = { method: 'GET', cache: 'no-store', credentials: 'omit', redirect: 'error',
    headers: { Accept: 'application/json' }, signal };
  if (plan.lookup === 'subscription') {
    options.headers['xi-api-key'] = p.apiKey;
  } else if (plan.lookup === 'neurons') {
    const [prefix, suffix] = providerPresets.curated[p.id].baseURL.split('{accountId}');
    const tag = p.baseURL.slice(prefix.length, -suffix.length);
    if (!isCloudAccount(tag)) return blocked('无法核实免费套餐账户。');
    options.method = 'POST';
    options.headers.Authorization = 'Bearer ' + p.apiKey;
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify({
      query: 'query DailyNeurons($tag: string!, $day: Date!) { viewer { accounts(filter: {accountTag: $tag}) { ' +
        'aiInferenceAdaptiveGroups(limit: 1, filter: {date: $day}) { sum { totalNeurons } } } } }',
      variables: { tag, day: new Date(checkedAt).toISOString().slice(0, 10) },
    });
  } else return blocked('无法识别额度核验规则，已暂停。');
  try {
    const response = await fetch(url.href, options);
    if (response.status !== 200 || response.redirected) {
      await response.body?.cancel();
      if ([401, 403].includes(response.status)) {
        if (plan.lookup === 'neurons') return { summary: '无法读取账号分析数据，请核对分析读取权限。' + plan.unavailable };
        return blocked('无法读取订阅信息，请核对密钥及用户读取权限，已暂停。');
      }
      throw Error();
    }
    const result = await readJSON(response, 256 * 1024);
    signal.throwIfAborted();
    if (!result || result.error || result.success === false || result.errors?.length) throw Error();
    return plan.lookup === 'neurons' ? neurons(plan, result, checkedAt) : subscription(plan, result);
  } catch {
    return plan.lookup === 'neurons' ? { summary: plan.unavailable } : unknownBalance();
  }
}

function suspend(state, reason, quota) {
  state.freeQuotaCheck = undefined;
  state.freeQuota = { ...quota, checkedAt: Date.now() };
  try {
    suspendFreeKey(state.provider, reason, quota.resetsAt);
  } catch {
    state.freeQuota.summary += ' 停用记录写入失败，请在重启前检查本地文件权限。';
  }
}

export async function syncFreeQuota(state, fetch, signal, readJSON) {
  const p = state.provider, plan = freePlan(p);
  if (!plan) return;
  const checkedAt = Date.now();
  const hold = p.freeKeyStop;
  if (hold?.until > checkedAt) return state.freeQuota = dailyStop(hold.until, plan.reset);
  if (!p.freeKeyConfirmed) {
    if (hold) return state.freeQuota = hold.stop === 'quota' ? exhausted() : inactive();
    return;
  }
  if (!plan.lookup) return state.freeQuota = { summary: plan.unavailable };
  const check = state.freeQuotaCheck = Symbol();
  const quota = await lookup(p, plan, checkedAt, fetch, signal, readJSON);
  // Late analytics must not restore a replaced key, an exhausted account
  // or overwrite a newer pre-flight check.
  if (state.provider !== p || state.freeQuotaCheck !== check) return;
  if (quota.blocked && plan.reset === 'utcDay' && quota.resetsAt) suspend(state, 'daily', quota);
  else state.freeQuota = { ...quota, checkedAt };
  return state.freeQuota;
}

// Generic throttling, capacity errors and timeouts are not exhausted grants.
export function planFailure(provider, status, payload) {
  const plan = freePlan(provider);
  if (!plan || !provider.freeKeyConfirmed) return;
  const fields = [payload, payload?.error, payload?.detail, ...(Array.isArray(payload?.errors) ? payload.errors : [])];
  const codes = fields.flatMap(o => [o?.code, o?.type, o?.status])
    .filter(v => typeof v === 'string' || typeof v === 'number').map(v => String(v).toLowerCase());
  if (codes.some(c => plan.paidCodes?.includes(c) || plan.inactiveCodes?.includes(c))) return 'inactive';
  if (plan.reset === 'pacificDay' && (status === 429 || codes.includes('429') || codes.includes('resource_exhausted'))) {
    // Google uses RESOURCE_EXHAUSTED for both per-minute and per-day limits.
    const error = payload?.error ?? payload;
    const limits = (Array.isArray(error?.details) ? error.details : [])
      .flatMap(d => Array.isArray(d?.violations) ? d.violations : [])
      .flatMap(v => [v?.quotaId, v?.quotaMetric]);
    if ([...limits, error?.message].some(s => typeof s === 'string' && /per[_ ]?day|\bdaily quota\b|\bRPD\b/i.test(s))) return 'quota';
    return;
  }
  if (status === 402 || codes.some(c => c === '402' || planExhaustedCodes.includes(c) || plan.quotaCodes?.includes(c))) {
    return 'quota';
  }
  if (status === 401) return 'inactive';
}

export function stopFreePlan(state, reason) {
  const plan = freePlan(state.provider);
  if (!plan || !state.provider.freeKeyConfirmed) return;
  if (reason === 'inactive') suspend(state, reason, inactive());
  else if (plan.reset === 'pacificDay') {
    const until = nextDailyReset(providerPresets.accounts.gemini.timeZone);
    suspend(state, 'daily', dailyStop(until, plan.reset));
  } else if (plan.reset === 'utcDay') suspend(state, 'daily', dailyStop(dayEnd(Date.now())));
  else if (plan.lookup === 'subscription') {
    state.freeQuotaCheck = undefined;
    state.freeQuota = { ...blocked('上游报告免费额度不足，等待重新核对订阅余量。'), checkedAt: Date.now() };
  } else suspend(state, reason, exhausted());
}
