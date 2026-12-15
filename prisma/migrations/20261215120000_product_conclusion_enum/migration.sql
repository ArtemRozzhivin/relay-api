-- "imageStatus" and "enrichmentStatus" were text held to 'READY' or 'FAILED'
-- by a CHECK, where every other status is an enum. The enum holds the same two
-- values, so every row converts as it is, and the CHECKs that listed them go.
CREATE TYPE "Conclusion" AS ENUM ('READY', 'FAILED');

ALTER TABLE "Product" DROP CONSTRAINT "Product_imageStatus_known";
ALTER TABLE "Product" DROP CONSTRAINT "Product_enrichmentStatus_known";

-- Postgres re-reads a CHECK when its column changes type, and these compare
-- with 'FAILED'::text or 'READY'::text, which an enum has no operator for: the
-- change fails. Dropped here and written again, as they were, after it.
ALTER TABLE "Product" DROP CONSTRAINT "Product_imageError_only_on_failure";
ALTER TABLE "Product" DROP CONSTRAINT "Product_enrichmentError_only_on_failure";
ALTER TABLE "Product" DROP CONSTRAINT "Product_category_when_ready";
ALTER TABLE "Product" DROP CONSTRAINT "Product_tags_when_ready";

ALTER TABLE "Product"
  ALTER COLUMN "imageStatus" TYPE "Conclusion" USING "imageStatus"::"Conclusion",
  ALTER COLUMN "enrichmentStatus" TYPE "Conclusion" USING "enrichmentStatus"::"Conclusion";

-- IS NOT DISTINCT FROM, as before, where a NULL status must fail the check: a
-- CHECK that evaluates to NULL passes.
ALTER TABLE "Product" ADD CONSTRAINT "Product_imageError_only_on_failure"
  CHECK ("imageError" IS NULL OR "imageStatus" IS NOT DISTINCT FROM 'FAILED');

ALTER TABLE "Product" ADD CONSTRAINT "Product_enrichmentError_only_on_failure"
  CHECK ("enrichmentError" IS NULL OR "enrichmentStatus" IS NOT DISTINCT FROM 'FAILED');

ALTER TABLE "Product" ADD CONSTRAINT "Product_category_when_ready"
  CHECK (("category" IS NOT NULL) = ("enrichmentStatus" IS NOT DISTINCT FROM 'READY'));

ALTER TABLE "Product" ADD CONSTRAINT "Product_tags_when_ready"
  CHECK (cardinality("tags") = 0 OR "enrichmentStatus" IS NOT DISTINCT FROM 'READY');
