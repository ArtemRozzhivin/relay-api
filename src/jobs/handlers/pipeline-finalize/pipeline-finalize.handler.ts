import { Injectable } from '@nestjs/common';
import { TerminalJobError } from '../../../common/errors/app-error.js';
import { JobHandler } from '../../engine/job-handler.js';
import { JobTransitionService } from '../../engine/job-transition.service.js';
import type { JobContext } from '../../engine/job-context.js';
import { pipelineKey } from '../../engine/pipeline-keys.js';
import {
  pipelineFinalizePayloadSchema,
  type PayloadOf,
} from '../../jobs.schema.js';
import { finalStatus, summarize } from './pipeline-summary.js';

@Injectable()
export class PipelineFinalizeJobHandler extends JobHandler<
  PayloadOf<'pipeline.finalize'>
> {
  readonly type = 'pipeline.finalize' as const;

  protected readonly payloadSchema = pipelineFinalizePayloadSchema;

  constructor(private readonly transitions: JobTransitionService) {
    super();
  }

  protected async execute(
    context: JobContext,
    { pipelineId }: PayloadOf<'pipeline.finalize'>,
  ) {
    const found = await this.transitions.pipelineToFinish(
      context.userId,
      pipelineId,
    );

    if (!found) {
      throw new TerminalJobError(`Pipeline ${pipelineId} does not exist`);
    }

    const { pipeline, jobs } = found;

    const importKey = pipelineKey(pipelineId, 'import');
    const importJob = jobs.find((job) => job.idempotencyKey === importKey);

    const status = finalStatus(
      pipeline.fannedOutAt !== null,
      pipeline.failedChildren,
    );
    const summary = summarize(importJob, jobs);

    const finished = await this.transitions.finishPipeline(
      pipelineId,
      status,
      summary,
    );

    if (!finished) {
      context.log('found its pipeline already finished; changed nothing');

      return { pipelineId, status: pipeline.status, summary: pipeline.summary };
    }

    return { pipelineId, status, summary };
  }
}
