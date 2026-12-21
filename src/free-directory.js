import { directoryOffers, exclusions, offerDate } from './offers.js';
import { freeSources } from './free-sources.js';
import { accountSources, providerPresets } from './channel-presets.js';
import { agnesProvider, agnesHint, agnesSites } from './agnes.js';

export function offerEnd(entry) {
  if (entry.expiresAt) return Date.parse(entry.expiresAt);
  return entry.until ? Date.parse(entry.until + 'T23:59:59.999+08:00') + 1 : Infinity;
}

// A grant can cover more tasks than the connected endpoint supports.
// Keep those discoverable without offering a non-working configuration.
function separateTasks(row) {
  const rule = exclusions[row.provider];
  if (!rule) return row;
  const { models: excluded, reason } = rule;
  const models = {}, unavailable = {};
  for (const [kind, names] of Object.entries(row.models)) {
    for (const name of names) {
      const target = excluded.includes(name) ? unavailable : models;
      (target[kind] ??= []).push(name);
    }
  }
  if (!Object.keys(unavailable).length) return row;
  return { ...row, models, unavailable: { models: unavailable, reason } };
}

export function freeDirectory(now = Date.now()) {
  const entries = directoryOffers.filter(o => offerEnd(o) > now).flatMap(offer => {
    if (offer.provider !== 'agnes') return separateTasks(offer);
    // Both sites share an offer and model list but require separate keys.
    return Object.entries(agnesSites).reverse().map(([id, { name, url }]) =>
      ({ ...offer, id, name, url, provider: id }));
  });
  const providers = {};
  const gemini = providerPresets.accounts.gemini;
  providers.gemini = { name: 'Gemini', capped: true, defaultModel: gemini.defaultModel, daily: gemini.daily,
    hint: '默认使用 Gemini Helium。请按 AI Studio 项目额度调整每日上限。选择 auto 时用完自动切换。免费层输入输出可能用于改进产品。' };
  for (const [id, item] of Object.entries({ ...accountSources, ...freeSources })) {
    providers[id] = { name: item.name, hint: item.hint, accountLabel: item.accountLabel, anonymous: item.anonymous,
      capped: Object.hasOwn(accountSources, id), models: item.models?.filter(m => offerEnd(m) > now), until: item.until };
  }
  for (const [id, site] of Object.entries(agnesSites)) {
    providers[id] = { name: site.name, hint: agnesHint, models: agnesProvider(id, true).models };
  }
  for (const [id, consent] of Object.entries(providerPresets.freeKeyConsent)) {
    providers[id].freeKeyConsent = consent;
  }
  return { checked: offerDate, offers: entries, providers };
}
