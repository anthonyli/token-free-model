#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { initCLI, showModels, showStatus, useSystemProxy, visibleSources } from '../src/cli.js';
import { createRequestHistory } from '../src/request-history.js';
import { startGatewayServer } from '../src/server.js';
import { ccSwitchApps, ccSwitchOrder } from '../src/cc-switch.js';
import { readCCSwitchRoutes, saveCCSwitchRoute, saveDesktopGroups, saveDesktopKilo } from '../src/desktop-settings.js';
import { defaultConfig, kiloProvider } from '../src/presets.js';
import { freeKeyController, saveFreeKey } from '../src/free-keys.js';
import { applyPluginSettings, createPluginController } from '../src/plugin-settings.js';
import { loadProviderChange, loadWorkspace, settingsFlags, workspaceSettings } from '../src/workspace.js';

const args = process.argv.slice(2);
const desktop = args.includes('--desktop');
const print = (data) => console.log(JSON.stringify(data));

async function main() {
  if (args.length === 1 && args[0] === '--settings-flags') return print(settingsFlags());
  if (args[0] === 'free-key') {
    const [, id, action] = args;
    if (args.length !== 3 || !['confirm', 'revoke'].includes(action)) {
      throw new Error('用法：tfm free-key <渠道ID> <confirm|revoke>');
    }
    const { dir } = workspaceSettings();
    saveFreeKey(id, action === 'confirm', loadProviderChange(id, dir), dir);
    return console.log(id + (action === 'confirm' ? ' 已确认当前密钥的免费资格' : ' 已撤销免费资格确认') +
      '。独立运行的网关重启后生效，仍须通过官网核价。');
  }
  if (args.length === 1 && args[0] === 'offers') {
    const { freeDirectory } = await import('../src/free-directory.js');
    return print(freeDirectory());
  }
  if (args[0] === 'plugin') {
    const { pluginCommand } = await import('../src/plugin-cli.js');
    const rest = args.slice(1);
    const index = rest.indexOf('--config');
    if (index >= 0 && !rest[index + 1]) throw new Error('--config 需要指定配置文件');
    const { env, path, dir } = workspaceSettings({ path: index >= 0 ? rest.splice(index, 2)[1] : undefined });
    return pluginCommand(rest, path, env, dir);
  }
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    console.log(`用法：tfm [命令] [--config 配置文件]
  init      在工作目录创建 .tfm/.env，保留已有配置
  start     前台启动网关，默认仅监听本机
  status    查看本机网关是否就绪，不调用模型
  models    查看来源、模型与预算（兼容 --models）
  catalog   查询可发现的模型目录（兼容 --catalog）
  offers    离线查看免费资源、分类、接入方式和限制
  free-key  用 tfm free-key <渠道ID> <confirm|revoke> 确认或撤销当前免费密钥
  plugin    使用 tfm plugin --help 查看插件命令
不带命令时启动网关。非回环地址必须配置网关访问密钥。`);
    return;
  }
  if (args[0] === 'init' && args.length === 1) return initCLI();
  const command = ['start', 'status', 'models', 'catalog'].includes(args[0]) ? args.shift() : null;
  const catalog = command === 'catalog' || args.includes('--catalog');
  const list = catalog || command === 'models' || args.includes('--models');
  let configPath;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--config') {
      configPath = args[++i];
      if (!configPath || configPath.startsWith('--')) throw new Error('--config 需要指定配置文件');
    } else if (command || !['--catalog', '--models', '--desktop'].includes(args[i])) throw new Error('未知参数，使用 --help 查看用法');
  }
  if (!desktop && command !== 'status') useSystemProxy();
  const { config, env, path, dir } = loadWorkspace({ path: configPath, catalog, desktop });
  if (command === 'status') return showStatus(config, env);
  if (list) return showModels(config, env, catalog);

  let report;
  // Coalesce simultaneous history changes into one desktop snapshot.
  let scheduledReport;
  function requestChanged() {
    scheduledReport ??= setImmediate(() => report?.());
  }
  const history = desktop ? createRequestHistory(dir, requestChanged) : undefined;
  const running = await startGatewayServer(config, {
    desktop, env, onRequest: history?.track,
    onEvent(event) {
      if (!desktop) {
        if (env.GATEWAY_LOG_REQUESTS === '1') print(event);
      } else if (event.type === 'refreshed') report?.(event);
    },
  });
  const { server, gateway, baseURL, canToggleLocalNoKey } = running;
  let stopping = false;
  let input;
  let timer;
  let plugins;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    plugins?.close();
    input?.close();
    process.stdin.pause();
    await running.shutdown();
    history?.close();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  if (desktop) {
    gateway.ccSwitchRoutes = readCCSwitchRoutes(dir);
    const freeKeys = !path && freeKeyController(gateway, dir, loadProviderChange);
    const kiloSource = path ? 'config' : env.KILO_FREE ? (process.env.KILO_FREE ? 'process' : 'env') : '';
    const canToggleKilo = !kiloSource;
    let refreshedAt = Date.now();
    const retries = new Map();
    let pending = 0;
    let pluginOperations = 0;
    const settings = () => {
      const current = workspaceSettings({ path });
      if (current.dir !== dir || current.env.GATEWAY_PLUGIN_DIR !== env.GATEWAY_PLUGIN_DIR) throw new Error();
      return current;
    };
    plugins = createPluginController({
      dir, settings,
      apply(id) {
        const current = settings();
        if (current.path) throw new Error();
        const providers = defaultConfig(current.env).providers.filter(p => p.plugin);
        providers.push(...applyPluginSettings(current.env, dir));
        gateway.replaceProvider(id, { providers, env: current.env, pluginChange: true })?.catch(() => {});
        report();
      },
    });
    // Only the desktop's private pipe can manage packages and authorization.
    // No commands, login data or error details are published in snapshots.
    async function pluginAction(requestID, raw) {
      pluginOperations++;
      try {
        if (Buffer.byteLength(raw) > 64 * 1024) throw new Error();
        const result = await plugins.run(JSON.parse(raw));
        if (!stopping) print({ status: 'plugin-result', requestID, result: result ?? {} });
      } catch (error) {
        if (!stopping) print({ status: 'plugin-error', requestID, message: error?.safeMessage || '插件操作失败，请检查配置和插件状态' });
      } finally {
        pluginOperations--;
      }
    }
    server.on('request', (request, response) => {
      if (request.method !== 'POST') return;
      if (++pending === 1) report();
      response.once('close', () => { if (--pending === 0) report(); });
    });
    report = (event) => {
      if (scheduledReport) clearImmediate(scheduledReport);
      scheduledReport = undefined;
      if (stopping) return;
      if (event?.type === 'refreshed') {
        if (event.provider) retries.set(event.provider, (retries.get(event.provider) ?? 0) + 1);
        else refreshedAt = Date.now();
      }
      const sources = visibleSources(gateway).map(source => ({
        ...source, ...(!path && freeKeys.details(source.provider)), retryCount: retries.get(source.provider) ?? 0,
      }));
      print({ status: 'ready', baseURL, sources, ...history.snapshot(), refreshedAt, canToggleKilo, kiloSource,
        syncingProviders: [...gateway.refreshing.keys()].filter(Boolean),
        groups: gateway.config.groups, builtinGroups: gateway.builtinGroups(), groupsReadOnly: !!path,
        ccSwitchApps, ccSwitchOrder, ccSwitchRoutes: gateway.ccSwitchRoutes,
        localNoKey: running.localNoKey, canToggleLocalNoKey, busy: pending > 0 });
    };
    report();
    timer = setInterval(report, 15_000);
    input = createInterface({ input: process.stdin, terminal: false });
    input.on('line', (line) => {
      const query = /^history:(\d{1,20}):(\d{1,16}):(\d{1,16}):(\d{1,10})$/.exec(line);
      if (!stopping && query) {
        const [, requestID, from, until, page] = query;
        try {
          return print({ status:'history-result', requestID, result:history.query(+from, +until, +page) });
        } catch {
          return print({ status:'history-error', requestID, message:'无法读取请求记录，请检查本机文件和时间范围。' });
        }
      }
      const clear = /^requests:(\d{1,20}):clear$/.exec(line);
      if (!stopping && clear) {
        const requestID = clear[1];
        try { history.clear(); }
        catch {
          return print({ status: 'requests-error', requestID, message: '未能清空本机请求记录，请检查文件权限和磁盘空间。' });
        }
        report();
        return print({ status: 'requests-saved', requestID });
      }
      const key = /^freekey:(\d{1,20}):(.*)$/.exec(line);
      if (!stopping && key) {
        const [, requestID, command] = key;
        try {
          const [, id, action, revision] = /^([a-z0-9-]{1,64}):(on|off):([a-f0-9]{32})$/.exec(command);
          freeKeys.set(id, action === 'on', revision);
        } catch {
          return print({ status: 'freekey-error', requestID, message: '无法更新确认，请核对当前密钥、配置来源和文件权限后重试。' });
        }
        report();
        return print({ status: 'freekey-saved', requestID });
      }
      const plugin = /^plugin:(\d{1,20}):/.exec(line);
      if (!stopping && plugin) return void pluginAction(plugin[1], line.slice(plugin[0].length));
      const provider = /^provider:(\d{1,20}):(.*)$/.exec(line);
      if (!stopping && provider) {
        const [, requestID, id] = provider;
        try {
          if (path) throw new Error();
          // Discovery finishes in the background. Acknowledge the new
          // snapshot now so slow providers never hold the editor open.
          gateway.replaceProvider(id, loadProviderChange(id, dir))?.catch(() => {});
        } catch {
          return print({ status: 'provider-error', requestID, message: '无法应用渠道配置，请检查该渠道的配置来源和文件权限' });
        }
        report();
        print({ status: 'provider-saved', requestID });
        return;
      }
      const route = /^ccswitch:(\d{1,20}):/.exec(line);
      if (!stopping && route) {
        const requestID = route[1];
        try {
          if (!running.localNoKey) throw new Error();
          saveCCSwitchRoute(gateway, line.slice(route[0].length), dir);
          report();
          print({ status: 'ccswitch-saved', requestID });
        } catch (error) {
          print({ status: 'ccswitch-error', requestID, message: error.code === 'invalid_config' ? error.message : '无法保存 CC Switch 设置，请检查免 Key 状态和配置文件权限' });
        }
        return;
      }
      const save = /^groups:(\d{1,20}):/.exec(line);
      if (!stopping && save) {
        const requestID = save[1];
        if (path) return print({ status: 'groups-error', requestID, message: '分组由网关配置文件管理' });
        try {
          saveDesktopGroups(gateway, line.slice(save[0].length), dir);
          report();
          print({ status: 'groups-saved', requestID });
        } catch (error) {
          print({ status: 'groups-error', requestID, message: error.code === 'invalid_config' ? error.message : '无法保存路由分组，请检查配置和文件权限' });
        }
        return;
      }
      // Check and close the listener in the same turn, after the app has verified the update.
      if (!stopping && line === 'prepare-update') {
        if (pending || pluginOperations) return print({ status: 'update-busy' });
        print({ status: 'update-ready' });
        process.stdin.unref?.();
        return void stop();
      }
      if (!stopping && canToggleLocalNoKey && ['local-no-key-on', 'local-no-key-off'].includes(line)) {
        running.setLocalNoKey(line === 'local-no-key-on');
        report();
      }
      if (line === 'refresh' && !stopping) gateway.refreshModels().catch(() => {});
      if (!stopping && line.startsWith('refresh:')) gateway.refreshModels(line.slice(8)).catch(() => {});
      const kilo = /^kilo:(\d{1,20}):(.*)$/.exec(line);
      if (!stopping && kilo) {
        const [, requestID, action] = kilo;
        const enabled = action === 'on';
        try {
          const current = workspaceSettings();
          if (!canToggleKilo || current.path || current.dir !== dir || current.env.KILO_FREE ||
              !['on', 'off'].includes(action)) throw new Error();
          saveDesktopKilo(enabled, dir);
          if (env.PUBLIC_CATALOG === '0') {
            // Without public previews, only query Kilo while opted in.
            gateway.replaceProvider('kilo', { providers: enabled ? [kiloProvider()] : [], env })?.catch(() => {});
          } else {
            gateway.setCatalogOnly('kilo', !enabled);
          }
        } catch {
          return print({ status: 'kilo-error', requestID, message: '无法保存 Kilo 设置，请检查配置来源和文件权限' });
        }
        report();
        print({ status: 'kilo-saved', requestID });
      }
    });
    input.on('close', stop);
  } else {
    console.log(`模型网关已启动 ${baseURL}`);
    if (running.localNoKey) console.log('本机直连免 Key，所有本机进程都能使用已配置的模型。请勿通过反向代理转发此端口。');
    for (const s of gateway.sources()) {
      const count = new Set([...s.enabledModels, ...s.mediaModels]).size;
      console.log(`${s.provider}  ${s.refreshError ?? `已启用 ${count} 个模型`}`);
    }
  }
}

main().catch((error) => {
  const message = error.code === 'EADDRINUSE' ? '网关端口被占用，请修改 PORT 或关闭同端口服务' : error.message;
  if (desktop) print({ status: 'error', message });
  else console.error(message);
  process.exitCode = 1;
});
