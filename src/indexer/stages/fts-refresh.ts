import type { PipelineContext, PipelineStage } from '../pipeline.js';
import { executeDerivedStage } from '../derived-indexes.js';

export { splitIdentifierTokens } from '../derived-indexes/fts.js';

export class FtsRefreshStage implements PipelineStage {
  readonly name = 'fts-refresh';

  async execute(context: PipelineContext, mode: 'build' | 'update'): Promise<void> {
    await executeDerivedStage(context, mode, this.name);
  }
}
