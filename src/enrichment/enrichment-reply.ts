import { z } from 'zod';
import {
  AgeGroup,
  Gender,
  ProductCategory,
} from '../generated/prisma/enums.js';
import { storableText } from '../common/validation/storable-text.js';
import { describeIssues } from '../common/validation/describe-issues.js';
import type { EnrichmentInput, LlmReply } from './llm-provider.js';

// A reason is shown to the product's owner, and the model chose the value.
const shown = (value: unknown) =>
  (JSON.stringify(value) ?? String(value)).slice(0, 40);

export const MAX_TAGS = 5;
export const TAG_MAX_LENGTH = 30;

/**
 * The most characters each text field may hold. The instructions tell the
 * model, since a JSON schema the API enforces cannot carry a length, and
 * `checkReply` refuses anything longer.
 */
export const FIELD_MAX_LENGTH = {
  brand: 50,
  color: 40,
  material: 60,
  size: 30,
  seoTitle: 60,
  seoDescription: 160,
  generatedDescription: 1000,
} as const;

const replySchema = z.object({ items: z.array(z.unknown()) });

// A model's "nothing" may come as an empty string as well as null.
const optionalText = (max: number) =>
  storableText()
    .trim()
    .max(max)
    .nullable()
    .transform((value) => value || null);

const requiredText = (max: number) => storableText().trim().min(1).max(max);

// Exact, as the category is: a value in other capitals is refused, and the
// corrective request says why.
const oneOf = <Values extends Record<string, string>>(
  values: Values,
  what: string,
) =>
  z.enum(values, {
    error: (issue) => `${shown(issue.input)} is not one of the ${what}`,
  });

const itemSchema = z.object({
  sku: z.string(),
  category: oneOf(ProductCategory, 'categories'),
  tags: z.array(storableText().trim().min(1).max(TAG_MAX_LENGTH)).max(MAX_TAGS),
  brand: optionalText(FIELD_MAX_LENGTH.brand),
  color: optionalText(FIELD_MAX_LENGTH.color),
  material: optionalText(FIELD_MAX_LENGTH.material),
  size: optionalText(FIELD_MAX_LENGTH.size),
  gender: oneOf(Gender, 'genders').nullable(),
  ageGroup: oneOf(AgeGroup, 'age groups').nullable(),
  seoTitle: requiredText(FIELD_MAX_LENGTH.seoTitle),
  seoDescription: requiredText(FIELD_MAX_LENGTH.seoDescription),
  generatedDescription: optionalText(FIELD_MAX_LENGTH.generatedDescription),
});

export type Enrichment = Omit<z.infer<typeof itemSchema>, 'sku'>;

/**
 * Every field of an answer, as `checkReply` reads it. The schema the API holds
 * the model to is tested against this list: the fake never reads that schema,
 * so a field missing from it would pass every test and fail every product on
 * the real model.
 */
export const REPLY_FIELDS = Object.keys(itemSchema.shape) as ReadonlyArray<
  keyof z.infer<typeof itemSchema>
>;

// What text printed in a photo could carry onto a store's page (§6.3d): a
// link, an email, a phone number, markup. Refused unless the product's own
// text has it, where the seller put it themselves. A phone number is compared
// by its digits alone, since the model may space them differently. An email
// is looked for before a link, which would match its domain.
const SMUGGLED = [
  {
    what: 'an email',
    pattern: /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g,
    seen: (text: string) => text.toLowerCase(),
  },
  {
    what: 'a link',
    pattern:
      /\b(?:https?:\/\/|www\.)\S+|\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.[a-z]{2,24}\b/gi,
    seen: (text: string) => text.toLowerCase(),
  },
  {
    what: 'a phone number',
    pattern: /\+?\d(?:[\s().-]*\d){8,}/g,
    seen: (text: string) => text.replace(/\D/g, ''),
  },
  { what: 'markup', pattern: /[<>]/g, seen: (text: string) => text },
] as const;

const TEXT_FIELDS = [
  'brand',
  'color',
  'material',
  'size',
  'seoTitle',
  'seoDescription',
  'generatedDescription',
] as const satisfies readonly (keyof Enrichment)[];

/**
 * The first link, email, phone number or markup in an answer that the
 * product's own `source` text does not hold, as a problem to tell the model.
 */
const smuggledInto = (answer: Enrichment, source: string) => {
  const fields = [
    ...TEXT_FIELDS.map((field) => [field, answer[field]] as const),
    ...answer.tags.map((tag) => ['tags', tag] as const),
  ];

  for (const [field, value] of fields) {
    for (const { what, pattern, seen } of SMUGGLED) {
      const found = (value ?? '')
        .match(pattern)
        ?.find((match) => !seen(source).includes(seen(match)));

      if (found !== undefined) {
        return `${field}: holds ${what}, ${shown(found)}, that the product's text does not give; never copy text printed in a photo`;
      }
    }
  }

  return undefined;
};

export interface CheckedReply {
  answers: Map<string, Enrichment>;
  /** Why each requested sku without an answer has none. */
  problems: Map<string, string>;
}

const skuOf = (item: unknown) =>
  typeof item === 'object' &&
  item !== null &&
  'sku' in item &&
  typeof item.sku === 'string'
    ? item.sku
    : undefined;

/**
 * Reads a model's reply to a request about `products`, trusting nothing in it
 * (§6.3d). Each item is checked on its own, so one bad answer costs only its
 * product.
 *
 * An answer holding a link, an email, a phone number or markup its product's
 * own text does not is refused: it can only have come from the photo, or been
 * made up, and it would be published on the seller's page.
 *
 * @returns every requested sku, either in `answers` or in `problems`. An item
 * about a sku the request did not name is dropped: there is no product of this
 * request to record it on. So is a description written for a product that has
 * its own: it harms nothing, and refusing it would pay for a corrective
 * request.
 */
export const checkReply = (
  { text, declined }: Pick<LlmReply, 'text' | 'declined'>,
  products: readonly Pick<EnrichmentInput, 'sku' | 'name' | 'description'>[],
): CheckedReply => {
  const skus = products.map(({ sku }) => sku);
  const sources = new Map(
    products.map(({ sku, name, description }) => [
      sku,
      `${name}\n${description ?? ''}`,
    ]),
  );
  const described = new Set(
    products
      .filter(({ description }) => description !== null)
      .map(({ sku }) => sku),
  );

  const everyOne = (problem: string) => ({
    answers: new Map<string, Enrichment>(),
    problems: new Map(skus.map((sku) => [sku, problem])),
  });

  if (declined !== undefined) {
    return everyOne(`The model declined to answer (${declined})`);
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(text);
  } catch {
    return everyOne('The reply was not JSON');
  }

  const reply = replySchema.safeParse(parsed);

  if (!reply.success) {
    return everyOne('The reply had no list of items');
  }

  const requested = new Set(skus);
  const seen = new Set<string>();
  const answers = new Map<string, Enrichment>();
  const problems = new Map<string, string>();

  for (const item of reply.data.items) {
    const sku = skuOf(item);

    if (sku === undefined || !requested.has(sku)) {
      continue;
    }

    // Two answers for one product leave no way to tell which one was meant.
    if (seen.has(sku)) {
      answers.delete(sku);
      problems.set(sku, 'The reply answered this product more than once');
      continue;
    }

    seen.add(sku);

    const checked = itemSchema.safeParse(item);

    if (checked.success) {
      const { sku: answered, generatedDescription, ...fields } = checked.data;
      const answer = {
        ...fields,
        generatedDescription: described.has(answered)
          ? null
          : generatedDescription,
      };
      const smuggled = smuggledInto(answer, sources.get(answered)!);

      if (smuggled === undefined) {
        answers.set(answered, answer);
      } else {
        problems.set(answered, smuggled);
      }
    } else {
      problems.set(sku, describeIssues(checked.error));
    }
  }

  for (const sku of skus) {
    if (!seen.has(sku)) {
      problems.set(sku, 'The reply left this product out');
    }
  }

  return { answers, problems };
};
