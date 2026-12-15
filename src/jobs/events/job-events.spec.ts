import { describe, expect, it } from 'vitest';
import type { Job } from '../../generated/prisma/client.js';
import { toJobUpdatedEvent } from './job-events.js';

const job = (fields: Partial<Job> = {}) =>
  ({
    id: 'job-1',
    userId: 'user-1',
    type: 'ai.enrich',
    pipelineId: null,
    status: 'RUNNING',
    attempts: 1,
    result: null,
    error: null,
    progress: null,
    cancelRequested: false,
    updatedAt: new Date('2026-12-15T10:00:00.000Z'),
    ...fields,
  }) as Job;

describe('toJobUpdatedEvent', () => {
  it('names the job’s type and pipeline, so a client can place a job it has never fetched', () => {
    expect(
      toJobUpdatedEvent(job({ pipelineId: 'pipeline-1' })).job,
    ).toMatchObject({
      id: 'job-1',
      type: 'ai.enrich',
      pipelineId: 'pipeline-1',
    });
  });

  it('sends a job outside any pipeline with pipelineId null, not without it', () => {
    const { job: sent } = toJobUpdatedEvent(job());

    expect(sent).toHaveProperty('pipelineId', null);
    expect(sent.type).toBe('ai.enrich');
  });

  it('routes by the owner, who is not in what the client receives', () => {
    const event = toJobUpdatedEvent(job());

    expect(event.userId).toBe('user-1');
    expect(event.job).not.toHaveProperty('userId');
  });
});
