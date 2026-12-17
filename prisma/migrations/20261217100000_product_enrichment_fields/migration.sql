-- What ai.enrich reads from a product's text and photo besides its category
-- and tags (PK). Google Shopping's values, so a feed can carry them as they are.
CREATE TYPE "Gender" AS ENUM ('male', 'female', 'unisex');
CREATE TYPE "AgeGroup" AS ENUM ('adult', 'kids', 'toddler', 'infant', 'newborn');

ALTER TABLE "Product"
  ADD COLUMN "brand" TEXT,
  ADD COLUMN "color" TEXT,
  ADD COLUMN "material" TEXT,
  ADD COLUMN "size" TEXT,
  ADD COLUMN "gender" "Gender",
  ADD COLUMN "ageGroup" "AgeGroup",
  ADD COLUMN "seoTitle" TEXT,
  ADD COLUMN "seoDescription" TEXT,
  ADD COLUMN "generatedDescription" TEXT;

-- Only a READY conclusion may carry them, as only it may carry tags. Not "set
-- exactly when READY", as the category is: a product enriched before these
-- columns existed is READY without them, and stays so until it is asked again.
ALTER TABLE "Product" ADD CONSTRAINT "Product_enrichment_fields_when_ready"
  CHECK (
    num_nonnulls(
      "brand", "color", "material", "size", "gender", "ageGroup",
      "seoTitle", "seoDescription", "generatedDescription"
    ) = 0
    OR "enrichmentStatus" IS NOT DISTINCT FROM 'READY'
  );
