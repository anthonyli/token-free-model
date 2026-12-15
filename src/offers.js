import { channelConfig } from './channel-config.js';

// Display names describe outputs. Only the separate provider allowlist
// determines which upstream IDs a gateway can use.
const { offerDate, offers: listed, additional, exclusions, appReason, unverifiedReason } = channelConfig('offers.json');
export { offerDate, exclusions };
export const offers = listed.map(({ connection, ...offer }) => ({ checked: offerDate, ...offer }));

// One vendor can have several independent grants, each with a different API
// or no gateway route. In-product benefits never enable an API connection.
function entry({ connection, ...offer }) {
  if (offer.type === 'app') return { ...offer, reason: appReason };
  return { ...offer, ...(connection ?? { reason: unverifiedReason }) };
}

export const directoryOffers = [
  ...listed.map(offer => entry({ checked: offerDate, ...offer })),
  ...additional.map(entry),
];
