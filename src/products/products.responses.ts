import { z } from 'zod';
import {
  AgeGroup,
  Gender,
  ProductCategory,
} from '../generated/prisma/enums.js';
import { count, instant, page } from '../docs/openapi-schemas.js';
import { FIELD_MAX_LENGTH } from '../enrichment/enrichment-reply.js';

const image = z
  .discriminatedUnion('status', [
    z.object({ status: z.literal('PENDING') }).strict(),
    z
      .object({
        status: z.literal('READY'),
        thumb: z.url(),
        medium: z.url(),
        large: z.url(),
      })
      .strict(),
    z
      .object({ status: z.literal('FAILED'), error: z.string().nullable() })
      .strict(),
  ])
  .nullable()
  .describe('`null` without an `imageUrl`; links are signed for an hour');

const enrichment = z
  .discriminatedUnion('status', [
    z.object({ status: z.literal('PENDING') }).strict(),
    z
      .object({
        status: z.literal('READY'),
        category: z.enum(ProductCategory),
        tags: z.array(z.string()),
        attributes: z
          .object({
            brand: z.string().nullable(),
            color: z.string().nullable(),
            material: z.string().nullable(),
            size: z.string().nullable(),
            gender: z.enum(Gender).nullable(),
            ageGroup: z.enum(AgeGroup).nullable(),
          })
          .strict()
          .describe(
            "Read from the product's text and photo; `null` where neither shows one, never guessed",
          ),
        seo: z
          .object({
            title: z
              .string()
              .describe(`At most ${FIELD_MAX_LENGTH.seoTitle} characters`),
            description: z
              .string()
              .describe(
                `At most ${FIELD_MAX_LENGTH.seoDescription} characters`,
              ),
          })
          .strict()
          .describe('A title and description for a search result'),
        generatedDescription: z
          .string()
          .nullable()
          .describe(
            `Written only for a product without a \`description\` of its own, which it never replaces; at most ${FIELD_MAX_LENGTH.generatedDescription} characters; \`null\` when the product's name and photo say too little`,
          ),
      })
      .strict(),
    z
      .object({ status: z.literal('FAILED'), error: z.string().nullable() })
      .strict(),
  ])
  .describe(
    '`PENDING` until there is a conclusion for the text and photo the product has now: never enriched, its name or description changed since, or its image made or replaced since',
  );

export const productView = z
  .object({
    id: z.uuid(),
    userId: z.uuid(),
    sku: z.string(),
    name: z.string(),
    description: z.string().nullable(),
    priceCents: z.number().int(),
    currency: z.string(),
    imageUrl: z.string().nullable(),
    image,
    enrichment,
    createdAt: instant,
    updatedAt: instant,
  })
  .strict();

export const productPage = page(productView)
  .extend({
    total: count.describe(
      'How many products match, on every page: the whole catalog without `q`',
    ),
  })
  .strict();
