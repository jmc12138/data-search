import { settings } from '../config.js';
import { runFocusCrawl, type FocusCrawlArgs } from '../crawl-focused.js';
import { runExtract } from '../extract.js';
import { runScoreCandidates } from '../score-candidates.js';
import { runSearchExpand } from '../search-expand.js';
import { runKeywordReview } from '../discovery/keyword-review.js';
import { runEntitySummaries } from '../summaries/entity-summaries.js';
import { DEFAULT_DOMAIN } from '../discovery/keyword-curate.js';
import { createPipelineStage, createPipelineStageRegistry, type PipelineStageRegistry } from './stage.js';
import { queryQueueStats } from './queue-stats.js';
import type { PipelineArgs } from '../pipeline.js';
import type { PipelineRuntime } from './runtime.js';

export type ExtractStageResult = Awaited<ReturnType<typeof runExtract>>;

export interface PipelineStageDependencies {
  runtime: PipelineRuntime;
  crawlArgs: FocusCrawlArgs;
  stop: () => boolean;
  moreWork: () => boolean;
}

export function createPipelineStages(args: PipelineArgs, dependencies: PipelineStageDependencies): PipelineStageRegistry {
  const watch = args.parallel;
  const intervalMs = watch ? settings.PIPELINE.WATCH_INTERVAL_MS : 5000;
  const crawlMaxPages = watch
    ? args.maxRounds > 0
      ? args.crawlPages * args.maxRounds
      : Number.MAX_SAFE_INTEGER
    : dependencies.crawlArgs.maxPages;
  const runtime = dependencies.runtime;

  return createPipelineStageRegistry([
    {
      id: 'focus-crawl',
      order: 10,
      primary: true,
      stage: createPipelineStage({
        name: 'focus-crawl',
        runOnce: async () => {
          const value = await runFocusCrawl({
            ...dependencies.crawlArgs,
            database: runtime.db,
            ledger: runtime.ledger,
            maxPages: crawlMaxPages,
            moreWork: watch ? dependencies.moreWork : undefined,
            stop: watch ? dependencies.stop : undefined,
          });
          return { value, progress: value.fetched };
        },
        hasWork: () => queryQueueStats(runtime.statsDb).frontierQueued > 0,
      }),
      enabled: () => true,
      shouldRun: () => true,
      countsForDrain: false,
    },
    {
      id: 'extract',
      order: 20,
      primary: false,
      stage: createPipelineStage({
        name: 'extract',
        runOnce: async () => {
          const value = await runExtract({
            db: args.db,
            database: runtime.db,
            ledger: runtime.ledger,
            limit: args.extractLimit,
            concurrency: settings.LLM_CONCURRENCY,
            feedback: true,
            watch,
            intervalMs,
            budgetUsd: args.budgetUsd,
            stop: watch ? dependencies.stop : undefined,
          });
          return { value, progress: value.done + value.failed };
        },
        hasWork: () => queryQueueStats(runtime.statsDb).extractPending > 0,
      }),
      enabled: () => true,
      shouldRun: () => !runtime.ledger.exceeded(),
      countsForDrain: true,
    },
    {
      id: 'keyword-review',
      order: 25,
      primary: false,
      stage: createPipelineStage({
        name: 'keyword-review',
        runOnce: async () => {
          const value = await runKeywordReview({
            db: args.db,
            database: runtime.db,
            model: 'flash',
            batch: settings.PIPELINE.KEYWORD_REVIEW_BATCH,
            concurrency: settings.PIPELINE.KEYWORD_REVIEW_CONCURRENCY,
            limit: 400,
            domain: DEFAULT_DOMAIN,
            watch,
            intervalMs,
            stop: watch ? dependencies.stop : undefined,
          });
          return { value, progress: value.reviewed };
        },
        hasWork: () => queryQueueStats(runtime.statsDb).keywordsUnreviewed > 0,
      }),
      // 审核开启且能搜（有 Serper key 且未超预算）时才审核；否则审了也白审。
      enabled: () => args.keywordReview && Boolean(settings.SERPER_API_KEY) && !runtime.ledger.serperExceeded(),
      shouldRun: () => !runtime.ledger.exceeded(),
      countsForDrain: true,
    },
    {
      id: 'search-expand',
      order: 30,
      primary: false,
      stage: createPipelineStage({
        name: 'search-expand',
        runOnce: async () => {
          const value = await runSearchExpand({
            db: args.db,
            database: runtime.db,
            limit: args.searchLimit,
            pages: settings.SERPER_PAGES,
            watch,
            intervalMs,
            // 审核开启时只搜已通过审核（reviewed=1）的关键词。
            requireReviewed: args.keywordReview,
            // 外部收尾信号 或 Serper 预算用尽 都要优雅退出（逐关键词检查，把超支压到最多 1 个在飞关键词）。
            stop: () => (watch ? dependencies.stop() : false) || runtime.ledger.serperExceeded(),
          });
          return { value, progress: value?.keywords ?? 0 };
        },
        // 审核开启时只看已审核待搜；否则看全部 pending。
        hasWork: () =>
          (args.keywordReview
            ? queryQueueStats(runtime.statsDb).keywordsReviewedPending
            : queryQueueStats(runtime.statsDb).keywordsPending) > 0,
      }),
      enabled: () => Boolean(settings.SERPER_API_KEY) && !runtime.ledger.serperExceeded(),
      shouldRun: () => !runtime.ledger.serperExceeded(),
      countsForDrain: true,
    },
    {
      id: 'score-candidates',
      order: 40,
      primary: false,
      stage: createPipelineStage({
        name: 'score-candidates',
        runOnce: async () => {
          const value = await runScoreCandidates({
            db: args.db,
            database: runtime.db,
            limit: 200,
            threshold: settings.FRONTIER.ENQUEUE_THRESHOLD,
            watch,
            intervalMs: watch ? settings.PIPELINE.SCORE_INTERVAL_MS : 3000,
            stop: watch ? dependencies.stop : undefined,
          });
          return { value, progress: value.scored };
        },
        hasWork: () => queryQueueStats(runtime.statsDb).candidatesPending > 0,
      }),
      enabled: () => true,
      shouldRun: () => true,
      countsForDrain: true,
    },
    {
      id: 'summarize',
      order: 35,
      primary: false,
      stage: createPipelineStage({
        name: 'summarize',
        runOnce: async () => {
          const value = await runEntitySummaries(runtime.db, {
            ledger: runtime.ledger,
            watch,
            intervalMs,
            stop: watch ? dependencies.stop : undefined,
            batch: 20,
            concurrency: 3,
          });
          return { value, progress: value.software.ok + value.protocol.ok + value.domain.ok + value.aggregator.ok };
        },
        hasWork: () => queryQueueStats(runtime.statsDb).summariesPending > 0,
      }),
      enabled: () => true,
      shouldRun: () => !runtime.ledger.exceeded(),
      // 摘要不阻塞流水线终止：总有少量实体（联网搜索失败等）难以凑齐摘要，
      // 若计入 drain 会导致流水线永不排空。故 countsForDrain=false：其余线排空后
      // pipeline 发 stop，summarize 的 watch 循环随之退出。
      countsForDrain: false,
    },
  ]);
}
