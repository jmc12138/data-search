#!/usr/bin/env bash
# 看护「四线闭环」流水线（水声/声波/潜艇信号/带网口 主题）：崩溃(undici 断言等)自动断点续跑；
# frontier/候选排空或预算耗尽后自动跑富集(finalize-tmp)+重建索引，让新数据进搜索/看板。
set -u
cd /app
mkdir -p data/logs
LOG=data/logs/pipeline-underwater.log
DB=data/budget20.db
say(){ echo "[watchdog $(date -u +%H:%M:%S)] $*" >> "$LOG"; }

for i in $(seq 1 1000); do
  if pgrep -f "pipeline.ts" >/dev/null 2>&1; then sleep 30; continue; fi
  Q=$(sqlite3 "$DB" "SELECT COUNT(*) FROM crawl_frontier WHERE status='queued';" 2>/dev/null || echo 0)
  C=$(sqlite3 "$DB" "SELECT COUNT(*) FROM url_candidates WHERE status='pending';" 2>/dev/null || echo 0)
  K=$(sqlite3 "$DB" "SELECT COUNT(*) FROM search_keywords WHERE status='pending';" 2>/dev/null || echo 0)
  SPEND=$(sqlite3 "$DB" "SELECT COALESCE(ROUND(SUM(cost_usd),2),0) FROM llm_spend;" 2>/dev/null || echo 0)
  SPEND_INT=${SPEND%.*}
  say "check: frontier=$Q cand=$C kw=$K spend=\$$SPEND (iter=$i)"
  if [ "${SPEND_INT:-0}" -ge 20 ]; then say "预算耗尽(\$$SPEND)，收工进入富集"; break; fi
  # 首轮队列本来就空（新种子还没灌入 frontier），必须先跑一次 pipeline 灌种子；
  # 之后再遇到队列全空才算真正排空收工。
  if [ "$i" -gt 1 ] && [ "${Q:-0}" -le 5 ] && [ "${C:-0}" -le 5 ] && [ "${K:-0}" -le 5 ]; then say "队列排空(frontier=$Q cand=$C kw=$K)，收工进入富集"; break; fi
  say "重启流水线(断点续跑) frontier=$Q cand=$C kw=$K spend=\$$SPEND"
  set -a; . ./.env; set +a
  ./node_modules/.bin/tsx src/pipeline.ts --seeds data/seed-underwater-acoustic.txt --db "$DB" --out data/run-underwater --budget 20 >> "$LOG" 2>&1
  say "流水线进程退出，5s 后重查"
  sleep 5
done

say "===== 进入富集 + 重建索引 ====="
set -a; . ./.env; set +a
FINALIZE_DB="$DB" ./node_modules/.bin/tsx src/finalize-tmp.ts >> "$LOG" 2>&1
say "===== 全部完成 ====="
