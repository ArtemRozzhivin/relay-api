import type { Job } from '../../generated/prisma/client.js';

export const JOB_EVENTS_CHANNEL = 'relay:job-updated';

export interface JobUpdatedPayload {
  id: string;
  // Both always sent, so a client can place a job its cache has never seen,
  // a pipeline's batch above all, without fetching it first.
  type: string;
  pipelineId: string | null;
  status: string;
  attempts: number;
  result?: unknown;
  error?: unknown;
  progress?: unknown;
  cancelRequested?: true;
  updatedAt: string;
}

// userId rides along for routing only; the API strips it and emits just the job,
// so §9.2's payload is what a client actually receives.
export interface JobUpdatedEvent {
  userId: string;
  job: JobUpdatedPayload;
}

export const toJobUpdatedEvent = (job: Job): JobUpdatedEvent => ({
  userId: job.userId,
  job: {
    id: job.id,
    type: job.type,
    pipelineId: job.pipelineId,
    status: job.status,
    attempts: job.attempts,
    ...(job.result === null ? {} : { result: job.result }),
    ...(job.error === null ? {} : { error: job.error }),
    ...(job.progress === null ? {} : { progress: job.progress }),
    ...(job.cancelRequested ? { cancelRequested: true as const } : {}),
    updatedAt: job.updatedAt.toISOString(),
  },
});
