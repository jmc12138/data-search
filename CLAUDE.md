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

## 验证命令

```bash
# 列出当前 key 可用的模型（OpenAI 端点）
node -e "require('dotenv').config(); fetch('https://api.deepseek.com/models',{headers:{Authorization:'Bearer '+process.env.DEEPSEEK_API_KEY}}).then(r=>r.json()).then(console.log)"

# 项目自带探针（验 DeepSeek 双模型 + Serper + 代理）
npm run probe
```
