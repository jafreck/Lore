import type { PipelineContext, PipelineStage } from '../pipeline.js';
import { executeDerivedStage } from '../derived-indexes.js';

export class ReverseDepsStage implements PipelineStage {
  readonly name = 'reverse-deps';

  async execute(context: PipelineContext, mode: 'build' | 'update'): Promise<void> {
    await executeDerivedStage(context, mode, this.name);
  }
}
