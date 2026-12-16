-- GET /pipelines lists one account's pipelines newest first, paged by
-- (createdAt, id) as GET /jobs pages its jobs: the index that read walks.

-- CreateIndex
CREATE INDEX "Pipeline_userId_createdAt_id_idx" ON "Pipeline"("userId", "createdAt" DESC, "id" DESC);
