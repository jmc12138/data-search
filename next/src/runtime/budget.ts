import type { TaskRegistry } from '../application/registry.js';
import type { UsageRepository } from '../application/ports/usage-repository.js';
import type { RunId } from '../domain/ids.js';

const PAID_RESOURCE_CLASSES = new Set(['llm-paid', 'search-paid']);

export interface BudgetControllerOptions {
  readonly runId: RunId;
  readonly registry: TaskRegistry;
  readonly usageRepository: UsageRepository;
}

export class BudgetController {
  readonly #runId: RunId;
  readonly #registry: TaskRegistry;
  readonly #usageRepository: UsageRepository;

  constructor(options: BudgetControllerOptions) {
    this.#runId = options.runId;
    this.#registry = options.registry;
    this.#usageRepository = options.usageRepository;
  }

  blockedTaskKinds(): readonly string[] {
    if (!this.#usageRepository.budgetStatus(this.#runId).exhausted) {
      return Object.freeze([]);
    }
    return Object.freeze(
      this.#registry
        .listTaskDefinitions()
        .filter((definition) => PAID_RESOURCE_CLASSES.has(definition.resourceClass))
        .map((definition) => definition.kind),
    );
  }
}
