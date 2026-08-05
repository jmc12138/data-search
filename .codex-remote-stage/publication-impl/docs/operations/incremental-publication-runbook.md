# 增量发布运行手册

本文档适用于远端 Docker 环境中的来源库 → 主库发布。示例使用水声来源；实际执行前先确认路径、容器和来源 `source_id`。

## 数据库角色

- 来源库：`/shared-data/run-underwater3/pipeline.db`，由抓取/抽取流水线写入。
- 主库：`/shared-data/budget20.db`，由 `Publisher` 写入，Web 只读访问。
- Web 运行账本：`/shared-data/budget20.db.web-runtime.db`，保存聊天/LLM 费用等 Web 运行态数据。
- 快照和备份：放到单独的 `/shared-data/publication-rehearsal-<timestamp>/` 目录，不覆盖源库或主库。

旧文档中的 `/data/huanghao/datasearch/data-search` 已废弃；代码和运维命令以当前容器挂载的 `/shared-data` 路径为准。

## 上线前检查

1. 确认 `datasearch-dev` 正常运行，且没有第二个 Publisher 进程占用相同 `source_id`。
2. 确认来源库和主库不是同一个文件；命令参数必须显式填写 `--source-id` 与 `--display-name`。
3. 为来源库和主库执行 SQLite online backup，并对备份运行 `PRAGMA integrity_check`。不要用普通文件复制替代 online backup（WAL 可能尚未合并）。
4. 在备份副本上先执行迁移、Bootstrap 或 `--dry-run`，确认日志中的 `status`、`from_seq`、`to_seq`、`backlog` 和 `index_pending` 符合预期。

可在容器内用项目依赖执行安全备份（把路径替换为已确认的副本目录）：

```bash
docker exec datasearch-dev node --input-type=module -e "import Database from 'better-sqlite3'; const db=new Database('/shared-data/run-underwater3/pipeline.db',{readonly:true}); await db.backup('/shared-data/publication-rehearsal-<timestamp>/pipeline.db'); console.log(db.pragma('integrity_check')); db.close();"
```

## 首次 Bootstrap

Bootstrap 会先对来源库做 online backup，再在主库事务中合并页面、实体、实例、引用和运行快照；成功后才建立水位线。建议在维护窗口执行：

```bash
npm run publisher -- \
  --source-db /shared-data/run-underwater3/pipeline.db \
  --target-db /shared-data/budget20.db \
  --source-id underwater3 \
  --display-name 水声 \
  --snapshot /shared-data/publication-rehearsal-<timestamp>/underwater3-bootstrap.sqlite \
  --bootstrap
```

检查 `[publication.batch]`/`[publication.error]` 日志；Bootstrap 必须得到 `status=done`。若失败，保留原主库和快照，不执行 down migration，先修复程序或数据后重试。

## 增量运行

单轮检查：

```bash
npm run publisher -- \
  --source-db /shared-data/run-underwater3/pipeline.db \
  --target-db /shared-data/budget20.db \
  --source-id underwater3 \
  --display-name 水声 \
  --once
```

排空当前积压（适合维护窗口，不建议与高频流水线并行）：

```bash
npm run publisher -- \
  --source-db /shared-data/run-underwater3/pipeline.db \
  --target-db /shared-data/budget20.db \
  --source-id underwater3 \
  --display-name 水声 \
  --batch-size 500 \
  --once --drain
```

常驻发布器默认每 600 秒运行一轮，也可使用 `scripts/run-publisher.sh` 配置 `PUBLISHER_*` 环境变量。每轮都会更新来源最大 seq；Web 顶部发布状态牌显示 `发布正常`、`发布中`、`发布延迟` 和积压数量。

## 一致性修复

`--consistency-check` 会以可写方式打开来源库，仅扫描最近 24 小时的页面/实体/实例事件并补发缺失 Outbox 事件。只在确认没有来源写入锁冲突时执行：

```bash
npm run publisher -- \
  --source-db /shared-data/run-underwater3/pipeline.db \
  --target-db /shared-data/budget20.db \
  --source-id underwater3 \
  --display-name 水声 \
  --consistency-check --once
```

## 回滚与故障处理

- `lock_busy`：保留现有 Publisher，避免启动第二个同源进程。
- `failed` 或连续三次失败：暂停发布器，保存结构化日志和对应批次，检查 `error_class`、数据库锁和快照完整性。
- `index_pending=true`：业务合并已提交但索引维护失败；先恢复目标库可写权限，再单独运行索引维护，不要重复写入来源事件。
- Bootstrap/迁移异常：停止新版本 Publisher，保留原主库和 online backup，回滚程序版本；不要对线上库执行 down migration。
- Web 展示异常：先检查 `/api/publication` 和主库只读连接；不要通过 Web 进程手动 reindex 主库。

恢复后重新执行 `--once`，确认 `from_seq` 从上次水位线继续、`backlog` 下降，且 `published_record_history`/`publish_conflicts` 没有异常增长。
