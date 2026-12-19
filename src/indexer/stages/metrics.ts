import type { PipelineContext, PipelineStage } from '../pipeline.js';
import { executeDerivedStage } from '../derived-indexes.js';

export { computeSymbolMetrics, countParameters, maskCommentsAndStrings } from '../derived-indexes/metrics.js';
export type { ComputedSymbolMetrics } from '../derived-indexes/metrics.js';

export class MetricsStage implements PipelineStage {
  readonly name = 'metrics';

  async execute(context: PipelineContext, mode: 'build' | 'update'): Promise<void> {
    await executeDerivedStage(context, mode, this.name);
  }
}
