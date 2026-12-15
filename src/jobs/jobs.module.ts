import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { JobsController } from './api/jobs.controller.js';
import { JobsService } from './api/jobs.service.js';
import { JobCoreModule } from './job-core.module.js';
import { JobDeliveryModule } from './delivery/job-delivery.module.js';
import { JobPublisher } from './delivery/job-publisher.js';
import { OutboxRelayService } from './delivery/outbox-relay.service.js';
import { StorageModule } from '../storage/storage.module.js';
import { QueueMetrics } from './delivery/queue-metrics.js';
import { PipelinesController } from './api/pipelines.controller.js';
import { PipelinesService } from './api/pipelines.service.js';

@Module({
  imports: [
    JobCoreModule,
    StorageModule,
    ScheduleModule.forRoot(),
    JobDeliveryModule,
  ],
  controllers: [JobsController, PipelinesController],
  providers: [
    JobsService,
    PipelinesService,
    JobPublisher,
    OutboxRelayService,
    QueueMetrics,
  ],
})
export class JobsModule {}
