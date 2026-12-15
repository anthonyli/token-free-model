import { agnesSources, readAgnesPage } from './agnes-prices.js';
import { pageSources, readOfficialPage } from './official-pages.js';

// Only public documents from the bundled source are allowed here. Never
// forward gateway credentials, cookies or the model API request headers.
export async function checkPricePage(provider, fetch, signal, readBytes) {
  const agnes = provider.pricePolicy?.evidence === 'agnesPage';
  if (!agnes && provider.pricePolicy?.source !== 'page' && !provider.pricePolicy?.requirePlan) return;
  const source = (agnes ? agnesSources : pageSources)[provider.id];
  if (provider.pricePolicy?.requirePlan && !source?.plan) throw new Error('缺少免费套餐规则');
  if (!source?.url) throw new Error('缺少官方价格页');
  const origin = new URL(source.url).origin;
  const getText = async address => {
    const url = new URL(address);
    if (url.protocol !== 'https:' || url.origin !== origin || url.username || url.password ||
        url.hash || url.search) throw new Error('价格页地址无效');
    const request = () => fetch(url.href, {
      method: 'GET', cache: 'no-store', credentials: 'omit', redirect: 'error', signal,
      headers: { Accept: source.format === 'html' ? 'text/html' : 'text/markdown, text/html, text/plain, application/javascript, */*' },
    });
    // One reconnect within the original deadline, never on a denial,
    // redirect, pricing change or an unreadable document.
    const response = await request().catch(error => {
      if (signal.aborted || !['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET'].includes(error.cause?.code)) throw error;
      return request();
    });
    if (response.status !== 200 || response.redirected) {
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status}`);
    }
    const bytes = await readBytes(response, 3 * 1024 * 1024);
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  };
  const page = agnes ? await readAgnesPage(provider.id, source, getText) :
    await readOfficialPage(provider.id, source, getText, provider.freeKeyConfirmed ? provider.models : undefined);
  signal.throwIfAborted();
  return page;
}
