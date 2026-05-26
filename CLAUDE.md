# LLM Wiki — 项目上下文

## 项目概述
Tauri v2 桌面应用 — 个人 LLM 知识库，自动从文档中提取结构化 Wiki 并保持更新。
基于 Karpathy 的 LLM Wiki 方法论，实现为跨平台桌面客户端。

## 技术栈
- **前端**: React 19 + TypeScript + Tailwind CSS v4 + Vite 8
- **后端**: Rust (Tauri 2) + reqwest + tiny_http + LanceDB
- **UI 组件**: shadcn/ui + Milkdown (Markdown 编辑器) + sigma.js (知识图谱)
- **包管理**: npm + Cargo

## 项目结构
```
src/               # React 前端
  components/      # UI 组件 (chat, settings, graph, wiki...)
  stores/          # Zustand 状态管理
  lib/             # 工具函数 (LLM providers, web search, ingest...)
  commands/        # Tauri 命令调用封装
src-tauri/         # Rust 后端
  src/commands/    # Tauri 命令实现
  src/api_server.rs  # 本地 HTTP API (127.0.0.1:19828)
  src/clip_server.rs # Clipper 服务 (127.0.0.1:19827)
  src/proxy.rs     # 代理配置
extension/         # Chrome 网页裁剪扩展
```

## 常用命令
```bash
npm run dev        # Vite 开发服务器
npm run build      # 类型检查 + Vite 构建
npm run tauri      # Tauri CLI
npm run test       # 运行全部测试
npm run typecheck  # TypeScript 类型检查
```

## 端口使用

| 端口 | 服务 | 说明 |
|------|------|------|
| 1420 | Vite 开发服务器 | `npm run dev` / Tauri devUrl |
| 19827 | Clip Server | 网页裁剪服务 (127.0.0.1) |
| 19828 | API Server | 本地 HTTP API (127.0.0.1) |

## DeepSeek 兼容层注意事项

当前 Claude Code CLI 配置为通过 DeepSeek Anthropic 兼容层调用 (`ANTHROPIC_BASE_URL: https://api.deepseek.com/anthropic`)，模型统一映射为 `deepseek-v4-pro[1M]`。以下 Claude 特性可能不被支持：

- **Extended Thinking** — DeepSeek 兼容层不识别 `thinking` / `extended thinking` 参数
- **Prompt Caching** — 缓存命中率可能受影响
- **stream_event delta 格式** — `claude-cli-transport.ts` 的 stream parser 可能需要适配

LLM Wiki 通过 `claude -p` subprocess 调用 CLI，上述限制会传递到 Wiki 的 AI 功能。如果切换到 Anthropic 官方 API，需更新 `~/.claude/config.json` 中的 `primaryApiKey`。

## 文件摄入规则（必须遵守）

### 摄入入口
- **唯一入口**：只有 `Clippings/` 目录是文件摄入来源
- 不监控、不摄入 vault 中其他任何目录的变动
- `wiki-Jason/raw/sources/scheduled-import/` 已废弃，不再作为摄入来源

### 去重规则
- 以标题判重，非路径判重
- 摄入前先检查 vault 主目录和 wiki-Jason/wiki/ 下是否已有同名页面
- 已有 → 直接删除待摄入文件，跳过所有处理
- 即使有内容变动也不重新摄入

### 排除规则（文件名不区分大小写）
以下文件和目录永不摄入：
- `index.md`、`log.md`
- `claude.md`、`CLAUDE.md`、`README.md`
- `schema.md`、`purpose.md`
- `模板-周报.md`
- `daily/`、`work/weekly/`、`wiki-Jason/`
- `images/`
