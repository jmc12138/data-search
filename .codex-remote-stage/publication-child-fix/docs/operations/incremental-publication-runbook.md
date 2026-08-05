# 主库直写与历史发布修复运行手册

本文档描述 2026-08-04 起的生产运行方式。`/shared-data/budget20.db` 是唯一业务数据库；Pipeline 直接写入主库，Web 只读主库，常驻 Publisher 已退役。

旧文档指定的 `/data/huanghao/datasearch/data-search` 已不存在。远端 Git 工作目录是 `/archive/datasearch2/datasearch`，容器内代码目录是 `/app`，数据目录统一使用 `/shared-data`。

## 数据库角色

- 主库：`/shared-data/budget20.db`，由单个 Pipeline 或受控批处理进程写入。
- Web 运行账本：`/shared-data/budget20.db.web-runtime.db`，保存聊天、LLM 费用等 Web 运行态数据。
- 历史来源库：`/shared-data/run-underwater3/pipeline.db`，仅用于审计或一次性修复，不再接收新任务。
- 备份与演练：放入独立的 `/shared-data/<purpose>-<timestamp>/` 目录，不覆盖任何在线数据库。

## 运行约束

1. 同一时间只允许一个业务写进程访问主库。不要并行启动两个 Pipeline，也不要在 Pipeline 运行时触发 Web 的 reindex 或富集写接口。
2. Pipeline 命令必须显式传入 `--db /shared-data/budget20.db` 和 `--topic`，禁止依赖默认相对路径。
3. 主库必须保持 `publication_settings.outbox_enabled=0`。同库直写不需要 Outbox，也没有常驻消费者。
4. Web 使用主库只读连接；Web 运行态写入独立 runtime DB。
5. 重大任务前使用 SQLite online backup，并对备份执行 `PRAGMA integrity_check`。不要在 WAL 活跃时用普通文件复制代替在线备份。

## 启动 Pipeline

在 `datasearch-dev` 容器内运行，并根据任务补充预算、阶段或并发参数：

```bash
docker exec -it datasearch-dev npm run pipeline -- \
  --db /shared-data/budget20.db \
  --topic topics/underwater.json
```

运行前检查没有其他业务写者：

```bash
docker ps --format '{{.Names}} {{.Status}}'
docker exec datasearch-dev sh -lc "ps -eo pid,args | grep -E '[p]ipeline|[c]rawl-focused|[e]xtract|[e]nrich' || true"
```

运行结束后至少检查：任务状态、错误日志、主库 `PRAGMA integrity_check`、Web 健康检查和目标筛选结果。异常退出时先保留日志和数据库状态，不要直接删除或重建主库。

## 备份

下面的示例在容器内对主库做在线备份。`<timestamp>` 必须替换为本次维护窗口的唯一时间戳：

```bash
docker exec datasearch-dev node --input-type=module -e "import Database from 'better-sqlite3'; const db=new Database('/shared-data/budget20.db',{readonly:true}); await db.backup('/shared-data/direct-write-backup-<timestamp>/budget20.db'); console.log(db.pragma('integrity_check')); db.close();"
```

备份文件也要单独打开并确认 `integrity_check=ok`，再开始高风险操作。

## 历史 Publisher 的用途

Publisher 代码仅保留为历史迁移和一次性数据修复工具，不作为 Compose 常驻服务。需要从历史来源库重新合并时，必须在维护窗口停止其他主库写者，并使用新快照路径：

```bash
npm run publisher -- \
  --source-db /shared-data/run-underwater3/pipeline.db \
  --target-db /shared-data/budget20.db \
  --source-id underwater3 \
  --display-name 水声 \
  --snapshot /shared-data/publication-repair-<timestamp>/underwater3-bootstrap.sqlite \
  --bootstrap
```

必须看到 `status=done` 后才能结束维护。随后核对源库和主库的同口径查询、目标缺失集合、发布冲突、索引状态及数据库完整性。修复完成后再次确认没有 Publisher 容器或进程。

## 回滚与故障处理

- Pipeline 启动即失败：确认 `--db` 和 `--topic`，检查是否已有主库写者和 SQLite 锁；不要切回旧来源库继续写入。
- `database is locked`：停止新启动的写进程，保留最早的合法写者，查明重叠任务来源。
- 主库完整性异常：立即停止业务写入和 Web 管理写操作，保留现场，从本次维护前的已验证 online backup 恢复。
- Web 展示异常：先检查 `/api/snapshot?recent=1` 和对应分页 API，再核对主库；不要通过重复运行 Pipeline 掩盖查询问题。
- 历史 Bootstrap 失败：保留主库、快照和结构化日志，修复后幂等重试；不要执行线上 down migration。
