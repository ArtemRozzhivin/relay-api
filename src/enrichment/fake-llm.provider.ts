import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { CATEGORIES } from './taxonomy.js';
import { FIELD_MAX_LENGTH } from './enrichment-reply.js';
import { photoTokensOf } from './enrichment-photo.js';
import {
  LlmRateLimitError,
  LlmUnavailableError,
  type EnrichmentInput,
  type LlmProvider,
  type LlmRequest,
} from './llm-provider.js';

const DIRECTIVE = /\[llm:([a-z-]+)\]/g;

// Roughly what a tokenizer makes of English text.
const CHARACTERS_PER_TOKEN = 4;

// Long enough for a test to act while the request is in flight: A24 stops the
// API before the reply arrives.
export const SLOW_REPLY_MS = 3000;

const categoryOf = (sku: string) =>
  CATEGORIES[
    createHash('sha256').update(sku).digest().readUInt32BE(0) %
      CATEGORIES.length
  ];

const tagsOf = (name: string) =>
  [
    ...new Set(
      name
        .replace(DIRECTIVE, '')
        .toLowerCase()
        .split(/[^a-z]+/)
        .filter((word) => word.length > 2),
    ),
  ].slice(0, 3);

const tokens = (text: string) => Math.ceil(text.length / CHARACTERS_PER_TOKEN);

// A photo is counted at the most it could cost, not by its base64.
const tokensOf = ({ products, ...request }: LlmRequest) =>
  tokens(
    JSON.stringify({
      products: products.map(({ photo: _photo, ...product }) => product),
      ...request,
    }),
  ) + photoTokensOf(products);

const wordsOf = (name: string) =>
  name.replace(DIRECTIVE, '').toLowerCase().split(/\s+/).filter(Boolean);

// A word from a short list, or nothing: like a real model, the fake gives an
// attribute only when the name states it.
const firstOf = (words: string[], known: readonly string[]) =>
  words.find((word) => known.includes(word)) ?? null;

const COLORS = ['black', 'white', 'red', 'blue', 'green', 'grey', 'navy'];
const MATERIALS = ['cotton', 'leather', 'wool', 'linen', 'steel', 'oak'];
const SIZES = ['xs', 's', 'm', 'l', 'xl', 'xxl'];

const genderOf = (words: string[]) =>
  words.includes("men's")
    ? 'male'
    : words.includes("women's")
      ? 'female'
      : words.includes('unisex')
        ? 'unisex'
        : null;

const fit = (text: string, max: number) => text.slice(0, max).trim();

export interface FakeLlmOptions {
  /**
   * Whether a directive in a product's name is obeyed. Off, a name is only a
   * name: any account can write one, and `[llm:busy]` pauses the AI queue
   * every account shares.
   */
  directives?: boolean;
}

/**
 * A model that answers the same request the same way every time, with no key
 * and no cost. With `directives` on, a directive in a product's name makes it
 * fail the way a real model does rarely: see the table in §6.3d.
 *
 * Holds one piece of state: the products it has already refused as busy, so
 * that a busy product is refused once per process and then answered.
 */
export class FakeLlmProvider implements LlmProvider {
  // The fake charges nothing. A price in the range small hosted models charge
  // gives the cost a job records something to show.
  readonly price = {
    inputUsdPerMillionTokens: 1,
    outputUsdPerMillionTokens: 5,
  };

  private readonly refusedAsBusy = new Set<string>();

  private readonly obeysDirectives: boolean;

  constructor({ directives = false }: FakeLlmOptions = {}) {
    this.obeysDirectives = directives;
  }

  async enrich(request: LlmRequest) {
    if (this.holding(request, 'down').length > 0) {
      throw new LlmUnavailableError('its API answered 503');
    }

    const busy = this.holding(request, 'busy')
      .map((product) => JSON.stringify([product.sku, product.name]))
      .filter((key) => !this.refusedAsBusy.has(key));

    if (busy.length > 0) {
      busy.forEach((key) => this.refusedAsBusy.add(key));
      throw new LlmRateLimitError(1000);
    }

    if (this.holding(request, 'slow').length > 0) {
      await sleep(SLOW_REPLY_MS);
    }

    // Declined as a real model may decline a photo: the whole request.
    if (this.holding(request, 'declines-photo').some(({ photo }) => photo)) {
      return {
        text: '',
        tokensIn: tokensOf(request),
        tokensOut: 0,
        declined: 'general_harms',
      };
    }

    const text = this.answer(request);

    return { text, tokensIn: tokensOf(request), tokensOut: tokens(text) };
  }

  private directivesOf(product: EnrichmentInput) {
    return new Set(
      this.obeysDirectives
        ? [...product.name.matchAll(DIRECTIVE)].map(([, name]) => name)
        : [],
    );
  }

  private holding(request: LlmRequest, directive: string) {
    return request.products.filter((product) =>
      this.directivesOf(product).has(directive),
    );
  }

  private answer(request: LlmRequest) {
    const items = request.products.map((product) => {
      const directives = this.directivesOf(product);
      const words = wordsOf(product.name);
      const name = words.length > 0 ? words.join(' ') : product.sku;
      const category = directives.has('off-taxonomy')
        ? 'gadgets'
        : categoryOf(product.sku);

      return {
        sku: product.sku,
        category,
        // So a test can tell the photo was seen.
        tags: [...tagsOf(product.name), ...(product.photo ? ['pictured'] : [])],
        brand: words.length > 1 ? fit(words[0], FIELD_MAX_LENGTH.brand) : null,
        color: firstOf(words, COLORS),
        material: firstOf(words, MATERIALS),
        size: firstOf(words, SIZES)?.toUpperCase() ?? null,
        gender: genderOf(words),
        ageGroup: words.includes('kids') ? 'kids' : null,
        seoTitle: directives.has('overlong')
          ? 'x'.repeat(FIELD_MAX_LENGTH.seoTitle + 1)
          : fit(`${name} | ${category}`, FIELD_MAX_LENGTH.seoTitle),
        // As a model that copied a link printed in the photo would.
        seoDescription: directives.has('injected')
          ? `Buy ${category} at deals.example`
          : fit(`Buy ${name} in ${category}.`, FIELD_MAX_LENGTH.seoDescription),
        // As the instructions ask: only for a product with no description,
        // and not from a one-word name, which says too little.
        generatedDescription:
          product.description === null && words.length > 1
            ? fit(
                `${name}, from our ${category} range.`,
                FIELD_MAX_LENGTH.generatedDescription,
              )
            : null,
      };
    });
    const json = JSON.stringify({ items });

    const malformed =
      this.holding(request, 'malformed').length > 0 ||
      (request.correction === undefined &&
        this.holding(request, 'malformed-once').length > 0);

    // What a real model sends when it does go wrong: a sentence of its own,
    // then JSON that stops partway.
    return malformed
      ? `Sure! Here are the categories: ${json.slice(0, json.length / 2)}`
      : json;
  }
}
