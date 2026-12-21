import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { Prisma, type Product } from '../generated/prisma/client.js';
import { toPage } from '../common/pagination/cursor.js';
import { StorageService } from '../storage/storage.service.js';
import { lockAccount } from '../prisma/account-lock.js';
import { EntitlementsService } from '../billing/entitlements.service.js';
import { productImageKey } from '../storage/object-keys.js';
import { IMAGE_SIZES, type ImageSize } from '../images/image-output.js';
import type { ListProductsQuery, ProductFilters } from './products.schema.js';
import { hashEnrichmentInput } from '../enrichment/enrichment-input.js';
import type { Enrichment } from '../enrichment/enrichment-reply.js';
import {
  enrichmentSourceOf,
  enrichmentState,
  enrichmentStateSql,
  imageState,
  type Conclusion,
} from './product-state.js';

// "Not READY for this input", written out: a NOT over the pair would be NULL
// for a product with no conclusion yet, and so would match none. A status is
// never set without its input (a CHECK), so these three cover every row.
const notReady = (
  status: 'imageStatus' | 'enrichmentStatus',
  input: 'imageSourceUrl' | 'enrichmentInputHash',
  value: string,
): Prisma.ProductWhereInput[] => [
  { [status]: null },
  { [status]: 'FAILED' },
  { [input]: { not: value } },
];

// How many products an export reads at a time: a few megabytes at most, with
// every description at its longest, whatever the catalog's size.
const EXPORT_BATCH = 500;

// Signed per page, never stored: a stored link would have expired by the time
// anyone opened it. An hour outlives any page a client keeps open.
const IMAGE_LINK_SECONDS = 3600;

/** A product's image as a client sees it. */
export type ProductImage =
  | { status: 'PENDING' }
  | ({ status: 'READY' } & Record<ImageSize, string>)
  | { status: 'FAILED'; error: string | null };

/** What ai.enrich read from a product, as a client sees it (§6.3d). */
export type EnrichmentView = Pick<Enrichment, 'category' | 'tags'> & {
  attributes: Pick<
    Enrichment,
    'brand' | 'color' | 'material' | 'size' | 'gender' | 'ageGroup'
  >;
  seo: { title: string; description: string };
  generatedDescription: string | null;
};

/** A product's enrichment as a client sees it. */
export type ProductEnrichment =
  | { status: 'PENDING' }
  | ({ status: 'READY' } & EnrichmentView)
  | { status: 'FAILED'; error: string | null };

// What a failure leaves of an earlier answer, which was about older text.
// Every field of an answer, or a later failure would leave one standing.
const NO_ENRICHMENT = {
  category: null,
  tags: [],
  brand: null,
  color: null,
  material: null,
  size: null,
  gender: null,
  ageGroup: null,
  seoTitle: null,
  seoDescription: null,
  generatedDescription: null,
} satisfies Record<keyof Enrichment, null | never[]> &
  Prisma.ProductUpdateManyMutationInput;

// What a product's image and enrichment states are read from (product-state).
const STATE_COLUMNS = {
  sku: true,
  name: true,
  description: true,
  imageUrl: true,
  imageStatus: true,
  imageSourceUrl: true,
  enrichmentStatus: true,
  enrichmentInputHash: true,
} satisfies Prisma.ProductSelect;

/** What a product was enriched from, which its record is conditional on. */
type EnrichedFrom = { id: string } & Parameters<typeof enrichmentSourceOf>[0];

/** One product as an import writes it, after its row has been validated. */
export interface ProductRow {
  sku: string;
  name: string;
  description: string | null;
  priceCents: number;
  currency: string;
  imageUrl: string | null;
}

// ILIKE reads a value's own % and _ as wildcards: "50%" would find "500 ml".
// Escaped with a backslash, ILIKE's default escape character, they match only
// themselves.
const asLikeLiteral = (text: string) => text.replace(/[\\%_]/g, '\\$&');

/**
 * The account's products the filters ask for, as a SQL condition: every
 * filter given, and-ed. A category is a READY enrichment's, so it matches
 * only a product enriched for what it has now, as the list reports it.
 */
const matchingProducts = (
  userId: string,
  { q, priceMin, priceMax, currency, enrichment, category }: ProductFilters,
) => {
  const conditions = [Prisma.sql`"userId" = ${userId}::uuid`];

  if (q !== undefined) {
    const pattern = `%${asLikeLiteral(q)}%`;

    conditions.push(
      Prisma.sql`("sku" ILIKE ${pattern} OR "name" ILIKE ${pattern})`,
    );
  }

  if (priceMin !== undefined) {
    conditions.push(Prisma.sql`"priceCents" >= ${priceMin}`);
  }

  if (priceMax !== undefined) {
    conditions.push(Prisma.sql`"priceCents" <= ${priceMax}`);
  }

  if (currency !== undefined) {
    conditions.push(Prisma.sql`"currency" = ${currency}`);
  }

  if (category !== undefined) {
    conditions.push(
      Prisma.sql`"category"::text IN (${Prisma.join(category)})`,
      Prisma.sql`${enrichmentStateSql} = 'READY'`,
    );
  }

  if (enrichment !== undefined) {
    conditions.push(
      Prisma.sql`${enrichmentStateSql} IN (${Prisma.join(enrichment)})`,
    );
  }

  return Prisma.join(conditions, ' AND ');
};

@Injectable()
export class ProductsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly entitlements: EntitlementsService,
  ) {}

  /**
   * One page of the account's catalog, by sku, with how many products match
   * in all (D14). A catalog is bounded by its plan, at most a few thousand
   * rows, so the count is one cheap query; the job list, unbounded, keeps
   * none.
   *
   * Written in SQL, since the enrichment a filter matches is the one the
   * list reports, which only SQL can work out of the stored hash
   * (`enrichmentStateSql`). The page's ids come from that query and their
   * rows from Prisma, typed.
   */
  async findMany(userId: string, query: ListProductsQuery) {
    const { limit, cursor } = query;
    const matching = matchingProducts(userId, query);
    const after = cursor ? Prisma.sql`AND "sku" > ${cursor.sku}` : Prisma.empty;

    const [found, [{ total }]] = await Promise.all([
      this.prisma.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "Product" WHERE ${matching} ${after}
        ORDER BY "sku" LIMIT ${limit + 1}`,
      this.prisma.$queryRaw<[{ total: number }]>`
        SELECT count(*)::int AS "total" FROM "Product" WHERE ${matching}`,
    ]);
    const rows = await this.prisma.product.findMany({
      where: { id: { in: found.map(({ id }) => id) } },
      orderBy: { sku: 'asc' },
    });

    const page = toPage(rows, limit, (product) => ({ sku: product.sku }));

    return {
      ...page,
      total,
      items: await Promise.all(
        page.items.map((product) => this.toView(product)),
      ),
    };
  }

  /**
   * Every product of the account the filters match, by sku as the list has
   * them, in batches of `size`: an export reads a whole catalog without
   * holding it all (§6.3g). Each batch is read on its own, so a product
   * imported while an earlier one is being sent appears if its sku is still
   * ahead, as a list paged through would show it.
   */
  async *matchingInBatches(
    userId: string,
    filters: ProductFilters,
    size = EXPORT_BATCH,
  ): AsyncGenerator<Product[]> {
    const matching = matchingProducts(userId, filters);
    let after = Prisma.empty;

    for (;;) {
      const found = await this.prisma.$queryRaw<{ id: string; sku: string }[]>`
        SELECT "id", "sku" FROM "Product" WHERE ${matching} ${after}
        ORDER BY "sku" LIMIT ${size}`;

      if (found.length === 0) {
        return;
      }

      yield await this.prisma.product.findMany({
        where: { id: { in: found.map(({ id }) => id) } },
        orderBy: { sku: 'asc' },
      });

      if (found.length < size) {
        return;
      }

      after = Prisma.sql`AND "sku" > ${found.at(-1)!.sku}`;
    }
  }

  /**
   * The caller's products among `skus`, with what image.process needs to know
   * about each. A sku the caller has no product for is simply absent.
   */
  forImages(userId: string, skus: string[]) {
    return this.prisma.product.findMany({
      where: { userId, sku: { in: skus } },
      select: {
        id: true,
        sku: true,
        imageUrl: true,
        imageStatus: true,
        imageSourceUrl: true,
      },
      // The same order on every attempt, so progress means the same thing.
      orderBy: { sku: 'asc' },
    });
  }

  /**
   * Records that the image at `sourceUrl` is ready — only while it is still the
   * product's `imageUrl`. An import that replaced the URL meanwhile wins: this
   * result describes an image the product no longer has.
   *
   * @param client the transaction the job's tally is written in, so the
   * product and its count commit together.
   * @returns whether it was recorded.
   */
  recordImageReady(
    userId: string,
    productId: string,
    sourceUrl: string,
    client: Prisma.TransactionClient = this.prisma,
  ) {
    return this.recordImage(
      client,
      userId,
      productId,
      sourceUrl,
      'READY',
      null,
    );
  }

  /**
   * Records that the image at `sourceUrl` cannot be made, and why — under the
   * same condition as `recordImageReady`, and never over a READY conclusion
   * about the same URL: of two jobs that raced on one product, the one that
   * made the image wins. `error` is shown to the product's owner.
   *
   * @returns whether it was recorded.
   */
  recordImageFailed(
    userId: string,
    productId: string,
    sourceUrl: string,
    error: string,
    client: Prisma.TransactionClient = this.prisma,
  ) {
    return this.recordImage(
      client,
      userId,
      productId,
      sourceUrl,
      'FAILED',
      error,
    );
  }

  /**
   * What a pipeline's import needs to decide which of `skus` still need an
   * enrichment or an image (§6.3e). In no particular order: the caller puts
   * them in the file's.
   */
  forPipeline(userId: string, skus: string[]) {
    return this.prisma.product.findMany({
      where: { userId, sku: { in: skus } },
      select: STATE_COLUMNS,
    });
  }

  /**
   * The caller's products among `skus`, with the text ai.enrich sends and what
   * their last enrichment was made from. A sku the caller has no product for
   * is simply absent.
   */
  forEnrichment(userId: string, skus: string[]) {
    return this.prisma.product.findMany({
      where: { userId, sku: { in: skus } },
      select: { id: true, ...STATE_COLUMNS },
      orderBy: { sku: 'asc' },
    });
  }

  /**
   * Records what the model read from a product — only while it still has the
   * name, description and image columns it was read with. An import that
   * changed its text, or an image made or replaced meanwhile, wins: the answer
   * is about a product that is no longer there, and a newer job may already
   * have answered about the one that is. Recorded as made from the photo the
   * product had ready, even when the model was not shown it — its file gone,
   * or the photo declined: asking again would meet the same file or refusal.
   * Never writes `description`: a generated one has its own column (D36).
   *
   * @param client the transaction the job's tally is written in, so the
   * product and its count commit together.
   * @returns whether it was recorded.
   */
  recordEnrichmentReady(
    userId: string,
    product: EnrichedFrom,
    enrichment: Enrichment,
    client: Prisma.TransactionClient = this.prisma,
  ) {
    return this.recordEnrichment(client, userId, product, {
      enrichmentStatus: 'READY',
      enrichmentError: null,
      ...enrichment,
    });
  }

  /**
   * Records that the model gave no usable answer for a product, and why, under
   * the same condition as `recordEnrichmentReady`, and never over a READY
   * answer made from the same input: of two jobs that raced on one product, the
   * one that got an answer wins. `error` is shown to the product's owner.
   * Clears everything an earlier answer wrote, which was about older text.
   *
   * @returns whether it was recorded.
   */
  recordEnrichmentFailed(
    userId: string,
    product: EnrichedFrom,
    error: string,
    client: Prisma.TransactionClient = this.prisma,
  ) {
    return this.recordEnrichment(client, userId, product, {
      enrichmentStatus: 'FAILED',
      enrichmentError: error,
      ...NO_ENRICHMENT,
    });
  }

  private async recordEnrichment(
    client: Prisma.TransactionClient,
    userId: string,
    product: EnrichedFrom,
    data: Prisma.ProductUpdateManyMutationInput,
  ) {
    const { id, name, description, imageUrl, imageSourceUrl, imageStatus } =
      product;
    const inputHash = hashEnrichmentInput(enrichmentSourceOf(product));
    const { count } = await client.product.updateMany({
      where: {
        id,
        userId,
        name,
        description,
        // All three, whether or not the answer was made from a photo: one made
        // without, by a job that started before the image was, must not
        // replace an answer a newer job made from it.
        imageUrl,
        imageSourceUrl,
        imageStatus,
        ...(data.enrichmentStatus === 'FAILED'
          ? {
              OR: notReady(
                'enrichmentStatus',
                'enrichmentInputHash',
                inputHash,
              ),
            }
          : {}),
      },
      data: { ...data, enrichmentInputHash: inputHash },
    });

    return count === 1;
  }

  private async recordImage(
    client: Prisma.TransactionClient,
    userId: string,
    productId: string,
    sourceUrl: string,
    status: Conclusion,
    error: string | null,
  ) {
    const { count } = await client.product.updateMany({
      where: {
        id: productId,
        userId,
        imageUrl: sourceUrl,
        ...(status === 'FAILED'
          ? { OR: notReady('imageStatus', 'imageSourceUrl', sourceUrl) }
          : {}),
      },
      data: {
        imageStatus: status,
        imageSourceUrl: sourceUrl,
        imageError: error,
      },
    });

    return count === 1;
  }

  // The columns describe the input they were concluded about; the client is
  // told what they mean for the input the product has now (product-state.ts).
  private async toView({
    imageStatus,
    imageSourceUrl,
    imageError,
    enrichmentStatus,
    enrichmentInputHash,
    enrichmentError,
    category,
    tags,
    brand,
    color,
    material,
    size,
    gender,
    ageGroup,
    seoTitle,
    seoDescription,
    generatedDescription,
    ...product
  }: Product) {
    let image: ProductImage | null = null;
    const imageNow = imageState({ ...product, imageStatus, imageSourceUrl });

    if (product.imageUrl === null) {
      image = null;
    } else if (imageNow === 'PENDING') {
      image = { status: 'PENDING' };
    } else if (imageNow === 'FAILED') {
      image = { status: 'FAILED', error: imageError };
    } else {
      const { imageUrl } = product;
      const links = await Promise.all(
        IMAGE_SIZES.map(async ({ name }) => {
          const { url } = await this.storage.signDownload(
            productImageKey(product.userId, product.id, imageUrl, name),
            IMAGE_LINK_SECONDS,
          );

          return [name, url];
        }),
      );

      image = {
        status: 'READY',
        ...(Object.fromEntries(links) as Record<ImageSize, string>),
      };
    }

    let enrichment: ProductEnrichment;
    const enrichmentNow = enrichmentState({
      ...product,
      imageStatus,
      imageSourceUrl,
      enrichmentStatus,
      enrichmentInputHash,
    });

    if (enrichmentNow === 'PENDING') {
      enrichment = { status: 'PENDING' };
    } else if (enrichmentNow === 'FAILED') {
      enrichment = { status: 'FAILED', error: enrichmentError };
    } else {
      // READY for the text it has now means asked since PK, whose every
      // answer has a category and the SEO pair.
      enrichment = {
        status: 'READY',
        category: category!,
        tags,
        attributes: { brand, color, material, size, gender, ageGroup },
        seo: { title: seoTitle!, description: seoDescription! },
        generatedDescription,
      };
    }

    return { ...product, image, enrichment };
  }

  /** Which of `skus` the store has a product for. */
  async knownSkus(
    userId: string,
    skus: string[],
    client: Prisma.TransactionClient = this.prisma,
  ) {
    const found = await client.product.findMany({
      where: { userId, sku: { in: skus } },
      select: { sku: true },
    });

    return new Set(found.map(({ sku }) => sku));
  }

  /**
   * {@link upsertBatch}, keeping the store within its plan's limit (BILLING_SPEC
   * B5): a sku it has is always written, a new one only while there is room,
   * in the batch's order. Counted under the account's lock (D32), so two
   * imports into one store cannot both take its last places, and a plan
   * change cannot land between the count and the write.
   *
   * A store over its limit after a downgrade keeps every product, and its
   * known skus are still updated; only new ones are refused.
   *
   * @param tx the transaction the import's checkpoint is written in; the lock
   * is held until it ends.
   * @returns how many rows were written, the new skus refused for want of
   * room, and the plan and limit they were refused under.
   */
  async upsertWithinLimit(
    userId: string,
    rows: ProductRow[],
    tx: Prisma.TransactionClient,
  ) {
    await lockAccount(tx, userId);

    const { plan, products: limit } = await this.entitlements.limitsOf(
      userId,
      tx,
    );
    const skus = [...new Set(rows.map(({ sku }) => sku))];
    const held = await tx.product.count({ where: { userId } });
    const known = await this.knownSkus(userId, skus, tx);

    let room = limit - held;
    const refused = new Set<string>();

    for (const sku of skus) {
      if (known.has(sku)) {
        continue;
      }

      if (room > 0) {
        room -= 1;
      } else {
        refused.add(sku);
      }
    }

    const written = await this.upsertBatch(
      userId,
      rows.filter(({ sku }) => !refused.has(sku)),
      tx,
    );

    return { written, refused: [...refused], plan, limit };
  }

  /**
   * Writes a batch of one store's products in a single statement: a new sku is
   * inserted, a known one takes the newer values, and nothing is deleted
   * (D30). Writing the same batch twice leaves the table as one write did,
   * which is what lets an interrupted import replay its last batch (A14).
   *
   * A sku that appears twice in the batch is written once, with its last
   * values — what it would get had the two rows arrived in different batches.
   * Postgres refuses to update one row twice in one statement, so duplicates
   * are folded here rather than left to fail the whole batch.
   *
   * A known sku whose values are already the batch's is left as it is, its
   * `updatedAt` included: an exported file imported back changes nothing
   * (§6.3g).
   *
   * @param client the transaction the import's checkpoint is written in, so
   * the rows and the position they bring the import to commit together (D26).
   * @returns how many products the store now holds as the batch has them: one
   * for each sku in it, whether inserted, changed or already so.
   */
  async upsertBatch(
    userId: string,
    rows: ProductRow[],
    client: Prisma.TransactionClient = this.prisma,
  ): Promise<number> {
    // Keyed by sku, so a later row with the same sku replaces the earlier one.
    const lastRowPerSku = new Map<string, ProductRow>();

    for (const row of rows) {
      lastRowPerSku.set(row.sku, row);
    }

    const batch = [...lastRowPerSku.values()];

    if (batch.length === 0) {
      return 0;
    }

    // One array per column, not a VALUES list: six parameters whatever the
    // batch size, so the statement text never changes and the batch can never
    // reach Postgres's cap on parameters per query.
    await client.$executeRaw`
      INSERT INTO "Product"
        ("userId", "sku", "name", "description", "priceCents", "currency", "imageUrl", "updatedAt")
      SELECT ${userId}::uuid, r.sku, r.name, r.description, r.price_cents, r.currency, r.image_url, now()
      FROM unnest(
        ${batch.map((row) => row.sku)}::text[],
        ${batch.map((row) => row.name)}::text[],
        ${batch.map((row) => row.description)}::text[],
        ${batch.map((row) => row.priceCents)}::int[],
        ${batch.map((row) => row.currency)}::text[],
        ${batch.map((row) => row.imageUrl)}::text[]
      ) AS r(sku, name, description, price_cents, currency, image_url)
      -- Each row is locked as it is written, so two imports into one store
      -- writing the same skus in different orders could each hold a row the
      -- other waits for (40P01). In one order, the second simply waits.
      ORDER BY r.sku
      ON CONFLICT ("userId", "sku") DO UPDATE SET
        "name" = EXCLUDED."name",
        "description" = EXCLUDED."description",
        "priceCents" = EXCLUDED."priceCents",
        "currency" = EXCLUDED."currency",
        "imageUrl" = EXCLUDED."imageUrl",
        "updatedAt" = EXCLUDED."updatedAt"
      -- A row left out here is still locked, so the order above still holds.
      WHERE ("Product"."name", "Product"."description", "Product"."priceCents",
             "Product"."currency", "Product"."imageUrl")
        IS DISTINCT FROM (EXCLUDED."name", EXCLUDED."description",
             EXCLUDED."priceCents", EXCLUDED."currency", EXCLUDED."imageUrl")
    `;

    return batch.length;
  }
}
