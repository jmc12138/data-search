#!/usr/bin/env bash
# 看护「四线闭环」流水线（水声第二批新来源 seed-underwater-acoustic-2）：崩溃自动断点续跑；
# frontier/候选排空或预算耗尽后自动跑富集(finalize-tmp)+重建索引。
set -u
cd /app
mkdir -p data/logs
LOG=data/logs/pipeline-underwater2.log
DB=data/budget20.db
export CRAWL_BATCH_ID=underwater-acoustic-2-20260719
say(){ echo "[watchdog $(date -u +%H:%M:%S)] $*" >> "$LOG"; }

for i in $(seq 1 1000); do
  if pgrep -f "pipeline.ts" >/dev/null 2>&1; then sleep 30; continue; fi
  Q=$(sqlite3 "$DB" "SELECT COUNT(*) FROM crawl_frontier WHERE status='queued';" 2>/dev/null || echo 0)
  C=$(sqlite3 "$DB" "SELECT COUNT(*) FROM url_candidates WHERE status='pending';" 2>/dev/null || echo 0)
  K=$(sqlite3 "$DB" "SELECT COUNT(*) FROM search_keywords WHERE status='pending';" 2>/dev/null || echo 0)
  SPEND=$(sqlite3 "$DB" "SELECT COALESCE(ROUND(SUM(cost_usd),2),0) FROM llm_spend;" 2>/dev/null || echo 0)
  SPEND_INT=${SPEND%.*}
  say "check: frontier=$Q cand=$C kw=$K spend=\$$SPEND (iter=$i)"
  if [ "${SPEND_INT:-0}" -ge 25 ]; then say "预算耗尽(\$$SPEND)，收工进入富集"; break; fi
  # 首轮队列本来就空（新种子还没灌入 frontier），必须先跑一次 pipeline 灌种子。
  if [ "$i" -gt 1 ] && [ "${Q:-0}" -le 5 ] && [ "${C:-0}" -le 5 ] && [ "${K:-0}" -le 5 ]; then say "队列排空(frontier=$Q cand=$C kw=$K)，收工进入富集"; break; fi
  say "重启流水线(断点续跑) frontier=$Q cand=$C kw=$K spend=\$$SPEND"
  set -a; . ./.env; set +a
  ./node_modules/.bin/tsx src/pipeline.ts --seeds data/seed-underwater-acoustic-2.txt --db "$DB" --out data/run-underwater2 --budget 25 >> "$LOG" 2>&1
  say "流水线进程退出，5s 后重查"
  sleep 5
done

say "===== 进入富集 + 重建索引 ====="
set -a; . ./.env; set +a
FINALIZE_DB="$DB" ./node_modules/.bin/tsx src/finalize-tmp.ts >> "$LOG" 2>&1
say "===== 全部完成 ====="
