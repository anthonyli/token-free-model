# PageOn 在 Next.js 里使用 TF

**只部署 PageOn。** TF SDK 随 Next.js 后端一起构建，负责模型选择、免费权益检查和切换。上游密钥放在 PageOn 服务端。无需运行 `tfm start`、容器、额外端口或网关 Key。

```text
浏览器 → PageOn 的 Next.js 路由 → 进程内 TF SDK → 已获准的模型 A 或 B
                                      ↓
                               现有 Supabase 记录额度
```

目前已验证临时 Next.js 项目的生产构建和本地 PageOn 转换器。下面的接入步骤尚未在 PageOn 线上执行。其他 Node.js 应用可直接使用 `createGateway(config, { sharedBudget })`，SDK 核心不依赖 PageOn 或 Supabase。

## 1. 把 TF 加入应用

选择一种方式在 PageOn 项目中安装 SDK。无需全局安装 CLI。

- 使用 npm 上的版本时，执行 `pnpm add token-free-model`。
- 验证尚未发布的改动时，在 TF 根目录执行 `npm pack`，把生成的包放入 PageOn 的 `vendor/`，在 PageOn 项目中执行 `pnpm add ./vendor/token-free-model-0.0.5.tgz`。构建环境也要能读取这个包。

使用 Node.js 22.15+。在 Next.js 配置的 [serverExternalPackages](https://nextjs.org/docs/app/api-reference/config/next-config-js/serverExternalPackages) 中追加 `token-free-model`，保留原来的包，如 `linkedom`。调用路由使用 `export const runtime = 'nodejs'`。只从服务端模块导入 TF 和数据库管理客户端。

## 2. 配置账号和额度

将 [products.config.json](../examples/products.config.json) 复制到服务端模块旁，换成实际地址、模型 ID、上游密钥变量名及预算。示例中两个虚构渠道的权益都是 `unknown`，所以即便目录报告免费，也不会发送用户正文。按[账号权益核验](server-plan.md#账号权益核验)填写真实核验记录。

- 核实账号权益后，SDK 仍须按[价格规则](server-plan.md#服务器和-sdk-如何核价)从各渠道的 API 根地址读取 `GET /models`。示例中的标准渠道需返回该型号的免费标记或完整零价信息。仅返回 ID、核价失败或发现计费冲突都会停用相应候选。价格查询不扣推理预算。
- `PAGEON` 是 SDK 内部的产品标识，不用设置名为 `PAGEON` 的环境变量。服务端需要配置上游的 `TF_SOURCE_A_KEY`、`TF_SOURCE_B_KEY` 等。密钥不要使用 `NEXT_PUBLIC_` 前缀。
- 示例给产品每天 20 次、同时 2 个请求，两个不同上游账号每天各 15 次。按真实额度调小。共用一个账号的来源必须共用 `quotaGroup`。不同环境若共享同一账号，也要共用同一份上游计数。
- [Vercel Functions](https://vercel.com/docs/functions/runtimes) 可能有多个实例。内存计数随实例重启丢失，本地文件也无法统一这些实例的余额。示例在 `VERCEL=1` 时要求传入共享预算。单进程本地开发可省略，重启会清零。

## 3. 复用已有数据库

管理员先在测试库审阅并执行一次 [supabase-budget.sql](../examples/supabase-budget.sql)。脚本在 `tfm_private` 下建计数表和并发记录表，并创建两个 [Supabase 数据库函数](https://supabase.com/docs/guides/database/functions)。服务端用独立的 `service_role` 客户端调用，禁止使用浏览器或用户会话客户端。不要把安装 SQL 放进请求处理流程。

产品在每次受理时扣一次，上游按每次尝试预扣。共享存储异常会停止本次请求，没有本地放行路径。并发记录在结束或取消时释放，进程中断留下的记录到期后会在下次预留时清理。预扣后失败、取消或超时可能仍占次数，避免自动重放。共享的是产品预算、产品并发和上游次数。上游并发、短期冷却、会话偏好和详细统计仍按实例维护。

## 4. 调用服务端编辑模块

将服务端模块放在 PageOn 的 `lib/` 目录，复用现有的 `createAdminClient()`。首次请求时再初始化 SDK。如果缺少数据库配置，停止编辑并保留原稿。

```js
import 'server-only';
import { createPageOnEditor } from 'token-free-model/examples/pageon-next';
import { createSupabaseBudget } from 'token-free-model/examples/supabase-budget';
import config from './products.config.json';
import { createAdminClient } from './supabase-admin';

let editor;

export async function editSlide({ userId, taskId, history, instruction, signal }) {
  if (!editor) {
    const admin = createAdminClient();
    if (!admin) throw new Error('共享额度未配置');
    editor = createPageOnEditor(config, { sharedBudget: createSupabaseBudget(admin) });
  }
  return editor.ask({
    clientId: userId,
    sessionId: taskId,
    history,
    instruction,
    signal,
  });
}
```

在现有路由里先验证登录、文档编辑权限、用户限额和输入长度。用验证后的内部用户 ID 和任务 UUID 调用 `editSlide`，把 `request.signal` 传下去。首次传 `history: []`，改写时从该任务的记录中取回成对的 `user` 和 `assistant` 文本。跨实例也要传历史。浏览器不能指定产品、来源、密钥或任意上游参数。

只在模型正常结束且返回非空文本时展示结果。取消、限额或内容不完整时保留原稿，给用户简短提示，不把上游报错正文直接回传。需要转成页面时，可参考 [transformPageOnSlide](../examples/pageon.js) 将标题和内容转义后交给已有转换函数。该示例只生成一页，不会自行修改或保存用户文档。

## 本地复查

```sh
node --test test/pageon-embedded.test.js test/shared-budget.test.js test/supabase-budget.test.js
# 可选，指定已有的本地 PageOn 源码及其依赖，额外执行真实转换
PAGEON_CHECKOUT=../pageon node --test test/pageon-embedded.test.js
# 可选，已安装 @electric-sql/pglite 时在临时数据库中验证 SQL
TFM_TEST_PGLITE=1 node --test test/supabase-budget.test.js
```

[验收记录](server-plan.md#pageon-接入验收)区分了本地验证、应用接入和真实账号验证。
