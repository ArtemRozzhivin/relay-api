import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { BullModule } from '@nestjs/bullmq';
import { LoggerModule } from 'nestjs-pino';
import { PrismaModule } from '../prisma/prisma.module.js';
import { JobCoreModule } from '../jobs/job-core.module.js';
import { AI_QUEUE, JOBS_QUEUE } from '../jobs/delivery/job-queue.js';
import { JobQueues } from '../jobs/delivery/job-queues.js';
import { AiJobsProcessor, JobsProcessor } from './jobs.processor.js';
import { StrandedJobSweeper } from './stranded-job.sweeper.js';
import { ImageFolderSweeper } from './image-folder.sweeper.js';
import { StorageModule } from '../storage/storage.module.js';
import { workerEnvSchema, type WorkerEnv } from '../config/env.schema.js';
import { buildWorkerLoggerParams } from '../common/logging/logger.params.js';
import { MetricsModule } from '../metrics/metrics.module.js';
import { JobMetrics } from './job-metrics.js';
import { DatabasePoolMetrics } from '../prisma/database-pool-metrics.js';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      envFilePath: ['.env'],
      validationSchema: workerEnvSchema,
    }),
    LoggerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: buildWorkerLoggerParams,
    }),
    MetricsModule.forRoot('worker'),
    PrismaModule,
    StorageModule,
    JobCoreModule,
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<WorkerEnv, true>) => ({
        connection: { url: config.get('REDIS_URL', { infer: true }) },
      }),
    }),
    BullModule.registerQueue({ name: JOBS_QUEUE }, { name: AI_QUEUE }),
  ],
  providers: [
    JobsProcessor,
    AiJobsProcessor,
    JobQueues,
    StrandedJobSweeper,
    ImageFolderSweeper,
    JobMetrics,
    DatabasePoolMetrics,
  ],
})
export class WorkerModule {}
