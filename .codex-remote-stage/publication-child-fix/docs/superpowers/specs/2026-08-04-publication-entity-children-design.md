# 实体子记录发布修复设计

## 问题

生产发布水位已经到达源库最新序号，但同一条 Web 查询在源库返回 144 条“水声 + 有网口”，主库只返回 11 条。`readEntityBundle()` 已读取 `github_repos`、`protocol_summaries` 和 `entity_domain_summaries`，`mergeEntityChildren()` 却未写入这三类记录，因此批次仍成功推进水位，却丢失了 Web 筛选和摘要依赖的数据。

## 设计

在 `mergeEntityChildren()` 中补齐三类实体子记录的合并。所有子记录必须把源 `entity_id` 替换为 `resolveTargetEntity()` 得到的目标实体 ID，避免身份去重后产生悬空记录。

- `github_repos`：以目标 `entity_id` 为主键，按 `fetched_at` 判断新旧；目标较新时记录 `target_newer` 冲突，否则以非空源字段更新。
- `protocol_summaries`：采用相同的 `fetched_at` 合并规则。
- `entity_domain_summaries`：以 `(目标 entity_id, domain_id)` 为键，采用相同的 `fetched_at` 合并规则。
- 每次成功处理都更新 `publish_record_map`；覆盖旧值时写入 `published_record_history`，冲突写入 `publish_conflicts`。
- 重放保持幂等：相同内容只计为 `unchanged`，不生成重复业务记录。
- Web 的 GitHub 信息关联与网口筛选改用稳定的 `entity_id`，不再依赖可能因来源不同而变化的 `canonical`。

## 生产修复

代码上线前对当前主库再次执行 SQLite 在线备份。上线后使用新的快照路径执行一次完整 Bootstrap；现有映射表和业务主键保证重放幂等，不重置水位、不删除主库记录。验收以源库和主库运行同一个 `softwarePage(domain=underwater_acoustic, port=1)` 查询为准，并同时检查发布水位、冲突、索引和数据库完整性。

## 最终运行架构

Bootstrap 只负责修复历史数据，不再保留常驻 Publisher。修复完成后：

- `/shared-data/budget20.db` 是唯一业务数据库，后续 Pipeline 通过显式 `--db /shared-data/budget20.db` 直接写入。
- Web 继续以只读连接读取主库，Web 运行态仍写入独立的 `/shared-data/budget20.db.web-runtime.db`。
- 主库 `publication_settings.outbox_enabled=0`，避免为同库发布生成无消费者的 Outbox。
- `/shared-data/run-underwater3/pipeline.db` 只作为历史来源库保留，不再接收新任务。
- Compose 移除 Publisher 服务，避免形成第二个常驻写进程。
- 生产严格执行单业务写者约束：同一时间只有一个 Pipeline/批处理进程写主库；Web 管理写操作不得与 Pipeline 并行执行。

## 非目标

不重新爬取，不处理移动端布局，不覆盖比源记录更新的主库摘要。Web 只把 GitHub 关联键从不稳定的 `canonical` 修正为主键 `entity_id`，不改变领域和网口筛选口径。
