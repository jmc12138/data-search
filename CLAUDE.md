# DeepSeek API 参考信息

> 本项目所用 LLM。模型与端点经 `GET /models` 实测 + DeepSeek 官方文档确认（2026-07-08）。
> 官方 Claude Code 接入文档：https://api-docs.deepseek.com/zh-cn/quick_start/agent_integrations/claude_code

## 支持的模型

| model id | 用途 | 备注 |
|---|---|---|
| `deepseek-v4-pro` | 推理模型，agentic / 关键词扩展 | OpenAI 端点用此名 |
| `deepseek-v4-pro[1m]` | 同上，1M 上下文版 | **Anthropic 端点（Claude Code）用此名**，带 `[1m]` 后缀 |
| `deepseek-v4-flash` | 快、便宜，批量分析 | OpenAI 端点；Anthropic 端点 haiku/sonnet 映射到此 |

> 注意：网上/旧资料常见的 `deepseek-chat`（V3）、`deepseek-reasoner`（R1）在当前 API 已不在 `/models` 返回列表里。以实测为准。

## API 端点（两个，格式不同）

DeepSeek 同时提供 **OpenAI 兼容**和 **Anthropic 兼容**两套端点——这是关键，Claude Code 直接用后者，无需任何转换层。

| 端点 | Base URL | 格式 | 用途 |
|---|---|---|---|
| OpenAI 兼容 | `https://api.deepseek.com` | `/chat/completions`、`/models`（`/v1/*` 等价） | 本项目 `src/llm.ts` 直调 |
| **Anthropic 兼容** | `https://api.deepseek.com/anthropic` | Anthropic Messages `/v1/messages` | **Claude Code / Agent SDK 接入** |

- **认证**: `Authorization: Bearer <DEEPSEEK_API_KEY>`
- **国内访问**: 直连无需代理（`.env` 的 `NO_PROXY` 含 `api.deepseek.com`）

## 在本项目的接入（OpenAI 端点）

`src/llm.ts` 用 `openai` SDK，`baseURL = https://api.deepseek.com`，两个实例：
- `flash()` → `deepseek-v4-flash`（批量网页分析，`p-limit` 100 并发 + 429 退避）
- `pro()` → `deepseek-v4-pro`（关键词扩展 / agentic，超时 300s）

`.env` 关键项：
```
DEEPSEEK_API_KEY=sk-xxx
DEEPSEEK_BASE_URL=https://api.deepseek.com
DEEPSEEK_MODEL_FLASH=deepseek-v4-flash
DEEPSEEK_MODEL_PRO=deepseek-v4-pro
```

## 接入 Claude Code / Agent SDK（官方方式，已验证可行）

DeepSeek 官方提供 `/anthropic` 端点，Claude Code 直接用，**不需要 litellm / 不需要前缀猜测**。

### 1. 安装 Claude Code

```bash
npm install -g @anthropic-ai/claude-code
claude --version   # 显示版本号即成功
```
（要求 Node.js 18+；Windows 需 Git for Windows）

### 2. 配置环境变量指向 DeepSeek

**bash（Git Bash / Linux / Mac）**：
```bash
export ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic
export ANTHROPIC_AUTH_TOKEN=<你的 DeepSeek API Key>
export ANTHROPIC_MODEL=deepseek-v4-pro[1m]
export ANTHROPIC_DEFAULT_OPUS_MODEL=deepseek-v4-pro[1m]
export ANTHROPIC_DEFAULT_SONNET_MODEL=deepseek-v4-pro[1m]
export ANTHROPIC_DEFAULT_HAIKU_MODEL=deepseek-v4-flash
export CLAUDE_CODE_SUBAGENT_MODEL=deepseek-v4-flash
export CLAUDE_CODE_EFFORT_LEVEL=max
```

**PowerShell（Windows）**：
```powershell
$env:ANTHROPIC_BASE_URL="https://api.deepseek.com/anthropic"
$env:ANTHROPIC_AUTH_TOKEN="<你的 DeepSeek API Key>"
$env:ANTHROPIC_MODEL="deepseek-v4-pro[1m]"
$env:ANTHROPIC_DEFAULT_OPUS_MODEL="deepseek-v4-pro[1m]"
$env:ANTHROPIC_DEFAULT_SONNET_MODEL="deepseek-v4-pro[1m]"
$env:ANTHROPIC_DEFAULT_HAIKU_MODEL="deepseek-v4-flash"
$env:CLAUDE_CODE_SUBAGENT_MODEL="deepseek-v4-flash"
$env:CLAUDE_CODE_EFFORT_LEVEL="max"
```

> 注意：用 `ANTHROPIC_AUTH_TOKEN`（不是 `ANTHROPIC_API_KEY`），值是 DeepSeek API Key。
> 模型名用 `deepseek-v4-pro[1m]`（带 `[1m]` 后缀，1M 上下文），不是 OpenAI 端点的 `deepseek-v4-pro`。

### 3. 进入项目目录启动

```bash
cd c:/code/data-search
claude
```

### 模型映射（Claude 名 → DeepSeek）

Claude Code 内部用 claude-* 模型名时，DeepSeek 端会自动映射：

| Claude 模型前缀 | 映射到 DeepSeek |
|---|---|
| `claude-opus*` | `deepseek-v4-pro` |
| `claude-haiku*` / `claude-sonnet*` | `deepseek-v4-flash` |

### Web Search

DeepSeek 原生支持 Claude Code 的 Web Search 工具（模型判断需要搜索时自动调用，会产生额外 token 费用做搜索结果总结）。

## 智谱 GLM（打标签默认模型）

> 打标签（`classify`）默认走 智谱 GLM-5.2。**走 Anthropic 兼容端点**（不是 OpenAI `/paas/v4`）——因为智谱 **coding plan（编程订阅）** 覆盖该端点的 glm-5.2 调用，绕开按量计费余额（`/paas/v4` 直调 glm-5.2 会报 `1113 余额不足`，但 glm-4-flash 有免费额度）。国内直连无需代理。

| 项 | 值 |
|---|---|
| Anthropic 端点 | `https://open.bigmodel.cn/api/anthropic/v1/messages`（Messages API 格式） |
| OpenAI 端点（按量，参考） | `https://open.bigmodel.cn/api/paas/v4`（glm-5.2 需充值） |
| model id | `glm-5.2` |
| 认证 | `Authorization: Bearer <ZHIPU_API_KEY>` + `anthropic-version: 2023-06-01` |
| 国内访问 | 直连（`.env` 的 `NO_PROXY` 已含 `open.bigmodel.cn`） |

`.env` 关键项：
```
ZHIPU_API_KEY=xxx
ZHIPU_BASE_URL=https://open.bigmodel.cn/api/paas/v4   # OpenAI 端点（按量，备用）
```
（Anthropic 端点 URL 是 `config.ZHIPU_ANTHROPIC_URL` 常量，不在 .env。）

**选哪个模型打标签**（CLI `--model`，`page_labels.model` 列记录实际模型 id）：
- `both`（默认）→ 云端双模型共识：`glm-5.2` + `deepseek-pro`（`qwen4b` **不并入** both，需显式选用）
- `glm-5.2` → 智谱 GLM-5.2（Anthropic 端点）
- `deepseek-pro` → DeepSeek v4-pro（Anthropic 端点）
- `qwen4b` → 本地训练好的 Qwen4B 分类模型（OpenAI 兼容端点，见下）

  `npm run classify -- --model glm-5.2` / `--model deepseek-pro` / `--model qwen4b`。

### 本地 Qwen4B 分类模型（自训练）

训练好的 Qwen4B（LoRA 合并权重）作为 provider `qwen4b` 接入，走 **OpenAI 兼容** `/v1/chat/completions`
（vLLM / TGI / llama.cpp server 承载）。本机推理无按量成本，token 单独记入 `qwen` 分桶。

| 项 | 值 |
|---|---|
| model id / 权重路径 | `src/config.ts` 的 `QWEN_MODEL_PATH`，默认 `/data/datasearch-models/qwen4b-lora-v1-merged` |
| 端点 | `.env` 的 `QWEN_BASE_URL`，默认 `http://127.0.0.1:8000/v1` |
| 认证 | `.env` 的 `QWEN_API_KEY`（本地服务通常填 `EMPTY`） |
| 并发 | `src/config.ts` 的 `LABEL_CONCURRENCY['qwen4b']`（默认 8） |
| 最大输出 | `src/config.ts` 的 `QWEN_MAX_TOKENS`（默认 4096） |

起本地服务示例（vLLM，默认 model id 即权重路径）：
```bash
vllm serve /data/datasearch-models/qwen4b-lora-v1-merged --port 8000
npm run classify -- --model qwen4b
```
换模型版本只需改 `QWEN_MODEL_PATH`（并让推理服务加载对应权重）。`npm run probe` 在显式设了
`QWEN_BASE_URL` 时会额外验证本地 Qwen 连通性。

> 注：`src/llm.ts` 的 `labelModel()` 返回统一的 `LabelModel.complete(system, messages, maxTokens)`，屏蔽 OpenAI/Anthropic 线路差异——`classifyOne` 只调 `complete()`。GLM 走 Anthropic Messages（`max_tokens=8192` 必填、429/5xx 指数退避重试），DeepSeek pro 走 OpenAI（`max_tokens=384000`）。token 按 provider 分桶累计：DeepSeek 记 'pro'（按量估价），GLM 记 'glm'（订阅，成本恒为 0）。

## 验证命令

```bash
# 列出当前 key 可用的模型（OpenAI 端点）
node -e "require('dotenv').config(); fetch('https://api.deepseek.com/models',{headers:{Authorization:'Bearer '+process.env.DEEPSEEK_API_KEY}}).then(r=>r.json()).then(console.log)"

# 项目自带探针（验 DeepSeek 双模型 + Serper + 代理）
npm run probe
```