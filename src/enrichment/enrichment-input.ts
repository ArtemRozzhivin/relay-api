import { createHash } from 'node:crypto';

// Raised when the instructions or the categories change, so that every
// product's enrichment reads as out of date and the next run asks again: to 3
// for PK's attributes, SEO pair and description, to 4 for its photo.
const ENRICHMENT_VERSION = 4;

/** What a product's enrichment is made from. */
export interface EnrichmentSource {
  name: string;
  description: string | null;
  /**
   * The URL of the image whose sizes were made when it was asked, so the
   * photo it was shown; `null` when it had none ready.
   */
  photoUrl: string | null;
}

/**
 * Names what a product's enrichment is made from: its name, its description,
 * its photo and the version of the instructions. Stored with the enrichment,
 * so a product whose text or photo has changed since reads as not enriched
 * yet.
 */
export const hashEnrichmentInput = ({
  name,
  description,
  photoUrl,
}: EnrichmentSource) =>
  createHash('sha256')
    .update(JSON.stringify([ENRICHMENT_VERSION, name, description, photoUrl]))
    .digest('hex');
