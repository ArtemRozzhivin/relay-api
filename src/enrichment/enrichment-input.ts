import { createHash } from 'node:crypto';
import { Prisma } from '../generated/prisma/client.js';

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

/**
 * `hashEnrichmentInput`, computed by Postgres from a row's columns, so that a
 * query can tell which products are enriched for what they have now. It must
 * give the same hex for the same input, which holds because JSON.stringify and
 * Postgres's `to_json` escape a string alike — `"`, `\` and control
 * characters, as `\b \f \n \r \t` or `\u00xx` — leave every other character
 * as it is, and both hash the UTF-8 bytes. The products' integration tests
 * hold the two together.
 *
 * @param columns SQL for each part of the source, such as a column.
 */
export const enrichmentInputHashSql = ({
  name,
  description,
  photoUrl,
}: Record<keyof EnrichmentSource, Prisma.Sql>) =>
  Prisma.sql`encode(sha256(convert_to(${`[${ENRICHMENT_VERSION},`}::text || to_json(${name})::text || ',' || COALESCE(to_json(${description})::text, 'null') || ',' || COALESCE(to_json(${photoUrl})::text, 'null') || ']', 'UTF8')), 'hex')`;
