<img align="right" src="assets/brand/icon.png" width="80" height="80" alt="TF">

# token-free-model

[简体中文](README.md) · **English**

**One API for local models and free cloud models.**

Connect your AI app to TF and set the model to `auto`. If a provider runs out of quota, rate-limits a request, or goes offline, TF tries another free model you've enabled that can handle the request. You can keep chatting in the same app without changing the API address or model name.

[Download desktop app](https://github.com/anthonyli/token-free-model/releases) · [Desktop setup](#desktop-setup) · [CLI](#cli-quickstart) · [Node.js SDK](#nodejs-sdk) · [Choosing a model](#choosing-a-model) · [FAQ](#faq) · [Guides](#guides)

![The Free Providers page in TF lists enabled text, image, video, and audio models by provider](assets/screenshots/desktop.png)

*The TF app for macOS, shown with sample providers and models.*

The desktop app supports Windows x64 and macOS. You can use the CLI, SDK, or HTTP server independently without installing the desktop app. The CLI and SDK ship in the same npm package and require **Node.js 22.15+**.

The npm `latest` tag can lag behind GitHub. Download `token-free-model-X.Y.Z.tgz` from the [latest stable release](https://github.com/anthonyli/token-free-model/releases/latest). The examples use the verified v0.0.6 archive. Substitute the filename you downloaded.

| Goal | Installation | How it works |
| --- | --- | --- |
| Manage models visually | [Install the desktop app](#desktop-setup) | Copy the API address or import TF into Magpie or CC Switch. |
| Start a local gateway from the command line | `npm install -g ./token-free-model-0.0.6.tgz` | Run `tfm start` and point your AI client at the local API. |
| Add model failover to a Node.js or Next.js backend | `npm install ./token-free-model-0.0.6.tgz` | Call `createGateway()` on the server. No extra port is needed. |
| Share an HTTP server across apps | [Standalone server](docs/server-plan.md) or [Docker](deploy/README.md) | Give each product its own key, model permissions, and usage limits. |

## Desktop setup

1. Find your platform on [GitHub Releases](https://github.com/anthonyli/token-free-model/releases). Windows packages start with v0.0.7. If a matching package is unavailable, see the [desktop build guide](docs/desktop.md).
2. Install and launch TF.
   - **Windows 10 / 11 x64** — Run the installer ending in `windows-amd64-setup.exe` or extract the entire `windows-amd64.zip` and run `TF.exe`. Both include Node.js and require the Microsoft Edge WebView2 Runtime.
   - **macOS 13.0+** — Install Node.js 22.15+ or Bun 1.4.5+ first. Choose `arm64.dmg` for Apple silicon or `amd64.dmg` for Intel, open the disk image, and drag TF into Applications.
3. Choose a provider under **免费渠道** (Free Providers). For example, find OpenRouter, click **填入 Key** (Enter Key), paste your key, and select **保存并启用** (Save and Enable). Check **模型目录** (Model Catalog) for available models. In `auto` mode, one Google AI Studio key for an eligible free-tier project can cover multiple models. If one is rate-limited or out of quota, TF can try another eligible model with remaining quota for the same task before output starts. For cross-provider failover, enable another provider with an independent quota for that task.
4. Keep TF running. Under **应用接入** (App Connections), copy the local API address, paste it into an OpenAI-compatible client, and set the model to `auto`. You can also [import TF into Magpie](docs/desktop.md#添加到-magpie) or [connect WorkBuddy and other apps through CC Switch](docs/desktop.md#接入-cc-switch).

The desktop app does not scan for local inference servers. For Ollama or LM Studio, set the server address in your [configuration](docs/configuration.md).

## CLI quickstart

### 1. Install the CLI and browse free offers

Run these commands in the directory containing the downloaded TGZ.

```sh
npm install -g ./token-free-model-0.0.6.tgz
tfm offers
```

`tfm offers` shows the built-in list of free offers, trial terms, and setup options. It works offline. Run `tfm models` to see which models are available with your current configuration.

### 2. Connect a provider and start the gateway

Open a terminal in an empty directory on your own computer. Choose one of the following options. These commands work on macOS and Linux.

**If you already run Ollama or LM Studio locally**, start TF. By default, the CLI checks port `11434` for Ollama and port `1234` for LM Studio.

```sh
tfm start
```

**If you don't have a local model**, you can temporarily enable Kilo's free models without signing in.

```sh
KILO_FREE=1 tfm start
```

Availability depends on Kilo's current free catalog. The provider may log inputs and outputs, so test only with non-sensitive data. If you already have an API key for OpenRouter or another provider, follow the [configuration guide](docs/configuration.md) to use your account.

### 3. Send your first message

Leave the gateway running and open a second terminal. This example assumes the default local setup, which allows requests without a gateway key.

```sh
curl -i http://127.0.0.1:3426/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"auto","messages":[{"role":"user","content":"Explain tides in one sentence."}]}'
```

Read the answer in `choices[0].message.content`. The `X-Gateway-Provider` and `X-Gateway-Model` response headers identify the provider and model that answered.

For an OpenAI-compatible client, use these settings.

| Client setting | Value |
| --- | --- |
| Base URL | `http://127.0.0.1:3426/v1` |
| Model | `auto` |
| API Key | For local access without authentication, leave this blank or enter `local` if required. If authentication is enabled, use the gateway key. |

**Without local authentication, other processes on the same computer can use your quota.** On shared computers and servers, run `tfm init` and verify that a gateway key is set and `GATEWAY_LOCAL_NO_KEY=0` before starting the gateway. Keep provider keys in TF.

## Node.js SDK

Place the downloaded TGZ in your app directory and run `npm install ./token-free-model-0.0.6.tgz` or `pnpm add ./token-free-model-0.0.6.tgz` there. Save this example as `chat.mjs`.

```js
import { createGateway } from 'token-free-model';

const gateway = await createGateway();
try {
  const result = await gateway.chatCompletions({
    model: 'auto',
    messages: [{ role: 'user', content: 'Explain tides in one sentence.' }],
  });
  console.log(result.choices[0].message.content);
} finally {
  gateway.close();
}
```

Run `node chat.mjs` from a directory where you've configured a provider. To try Kilo temporarily, run `KILO_FREE=1 node chat.mjs`. The SDK selects models and handles failover inside your process. You don't need to start the CLI.

By default, the CLI and SDK read `.tfm/` in the current working directory. To reuse configuration from another directory, set `TOKEN_FREE_MODEL_HOME` to the directory containing `.tfm/`.

In a long-running service, reuse one gateway instance and close it on shutdown. In Next.js, load the SDK and keys on the server. See the [Next.js example](docs/pageon-next.md).

## Choosing a model

| `model` | Behavior |
| --- | --- |
| `auto` | Switches between enabled models that support the task and have quota left. |
| `auto-local` | Uses local providers only. Check that your local server doesn't forward requests to the cloud. |
| `group/chat`, `group/vision`, `group/image` | Limits selection to chat, image understanding, or [image generation](docs/api.md#接口列表), respectively. |
| `group/code`, `group/reasoning` | Limits selection to coding or reasoning models, respectively. |
| `provider/model-id` | Uses the specified model with no fallback. |

Suppose model A writes an outline and runs out of quota when you ask for a revision. TF can switch to model B. Send the same `X-TFM-Session-Id` with each request in that conversation so TF can keep using B when possible. Your app still needs to send the relevant conversation history on every turn.

Automatic failover may send the same request to multiple enabled providers. Once a response starts streaming, TF won't replay an interrupted request on another model. [Routing rules](docs/routing-plan.md) · [Privacy policy](PRIVACY.md)

## FAQ

**Why is a provider listed with no available models?**

`tfm status` only checks whether the gateway is running. Run `tfm models` in the same directory and environment. If you enabled Kilo temporarily, include the flag in the new terminal too by running `KILO_FREE=1 tfm models`. Check that the provider is enabled, whether you need to confirm your free plan, and whether `priceStatus` reports a pricing check failure.

**Why does my client get a 401 after I run `tfm init`?**

When `tfm init` creates `.tfm/.env`, it generates a random `GATEWAY_API_KEY`. Enter that value in your client's API Key field. If `.tfm/.env` or a root-level `.env` already exists, `tfm init` leaves it unchanged. Check which configuration the gateway is using.

**Will I be charged when my free quota runs out?**

TF skips models that fail its free-use checks. Each provider controls credits, trial periods, and overage fees. TF's request counts don't reflect your live bill. Disable automatic top-ups and paid fallback in your provider account and make sure requests stop when the free quota runs out. [How TF checks pricing](docs/pricing.md)

## Guides

The following guides are in Chinese.

| Task | Documentation |
| --- | --- |
| Manage models and keys | [Free providers](docs/free-directory.md) · [Configuration, budgets, and environment variables](docs/configuration.md) |
| Connect an existing app | [Windows, macOS, Magpie, and CC Switch](docs/desktop.md) · [Installing and authorizing plugins](docs/plugins.md) |
| Build an app | [HTTP API and routing groups](docs/api.md) · [Next.js and shared quotas](docs/pageon-next.md) |
| Share a gateway across products | [Product keys and model permissions](docs/server-plan.md) · [Docker deployment](deploy/README.md) |

[Run and build from source](docs/roadmap.md#从源码运行) · [Release guide](docs/releasing.md) · [Repository](https://github.com/anthonyli/token-free-model)

The project code is licensed under [Apache-2.0](LICENSE). Each provider's terms govern how you may use its models, accounts, and free quotas. [Third-party notices](THIRD_PARTY_NOTICES)
