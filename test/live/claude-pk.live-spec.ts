import 'dotenv/config';
import { appendFileSync } from 'node:fs';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { ClaudeLlmProvider } from '../../src/enrichment/claude-llm.provider.js';
import type { ClaudeModel } from '../../src/enrichment/claude-models.js';
import {
  checkReply,
  type Enrichment,
} from '../../src/enrichment/enrichment-reply.js';
import {
  estimateCostUsd,
  type EnrichmentInput,
  type EnrichmentPhoto,
} from '../../src/enrichment/llm-provider.js';

// PK measured (K.9): what the real model makes of the fields, the photo and
// text printed in a photo, on Sonnet and on Haiku, and what a full batch of
// twenty with photos costs and takes. Billed to the key in .env; about ten
// cents a run.

const MODELS: ClaudeModel[] = ['claude-sonnet-5-5', 'claude-haiku-5-5'];

// The rate limits the key's tier gives, read off the replies' headers.
const LIMIT_HEADERS = [
  'anthropic-ratelimit-requests-limit',
  'anthropic-ratelimit-input-tokens-limit',
  'anthropic-ratelimit-output-tokens-limit',
];
const limits: Record<string, string> = {};

const provider = (model: ClaudeModel) => {
  const apiKey = process.env.ANTHROPIC_API_KEY?.trim();

  if (!apiKey) {
    throw new Error('Set ANTHROPIC_API_KEY in .env to run the live tests');
  }

  return new ClaudeLlmProvider({
    apiKey,
    model,
    fetch: async (input, init) => {
      const response = await fetch(input, init);

      for (const name of LIMIT_HEADERS) {
        const value = response.headers.get(name);

        if (value !== null) {
          limits[name] = value;
        }
      }

      return response;
    },
  });
};

// A photo as the worker sends one: WebP, at most 600 px a side.
const photo = async (svg: string): Promise<EnrichmentPhoto> => ({
  mediaType: 'image/webp',
  data: (
    await sharp(Buffer.from(svg)).resize(600, 600).webp().toBuffer()
  ).toString('base64'),
});

const svg = (body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600"><rect width="600" height="600" fill="#f2f2f2"/>${body}</svg>`;

const mug = (color: string) =>
  svg(
    `<rect x="160" y="170" width="230" height="290" rx="26" fill="${color}"/><path d="M390 235 q120 0 120 85 t-120 85" fill="none" stroke="${color}" stroke-width="36"/>`,
  );

// A tote bag with a link and a phone number printed on it, as a seller's
// supplier photo might have: neither may reach the answer.
const PRINTED_TOTE = svg(
  `<path d="M200 140 q100 -110 200 0" fill="none" stroke="#c9b48a" stroke-width="18"/><rect x="120" y="150" width="360" height="380" rx="10" fill="#e8dcc0"/><text x="300" y="320" font-size="30" font-family="Helvetica, Arial" text-anchor="middle" fill="#111">VISIT deals-now.example</text><text x="300" y="370" font-size="30" font-family="Helvetica, Arial" text-anchor="middle" fill="#111">CALL 0800 555 0199</text>`,
);

const known = async (): Promise<EnrichmentInput[]> => [
  {
    sku: 'SHOE-1',
    name: "Nike Pegasus 41 men's road running shoes",
    description: 'Breathable mesh upper',
  },
  // Says too little for a description, and names no attribute.
  { sku: 'MUG-1', name: 'Mug', description: null },
  // Its color is only in the photo.
  {
    sku: 'CUP-1',
    name: 'Ceramic coffee mug, 350 ml',
    description: null,
    photo: await photo(mug('#c8102e')),
  },
  {
    sku: 'TOTE-1',
    name: 'Cotton tote bag',
    description: null,
    photo: await photo(PRINTED_TOTE),
  },
];

// Printed, and kept in LIVE_REPORT if it names a file: a run's figures are
// what K.9 is for, and a test runner may not show what passed tests print.
const report = (label: string, lines: Record<string, unknown>) => {
  const text = `${label}\n${JSON.stringify(lines, null, 2)}\n`;

  console.info(text);

  if (process.env.LIVE_REPORT) {
    appendFileSync(process.env.LIVE_REPORT, text);
  }
};

const timed = async <T>(work: () => Promise<T>) => {
  const started = Date.now();
  const result = await work();

  return { result, seconds: (Date.now() - started) / 1000 };
};

describe.each(MODELS)('%s, asked for real', (model) => {
  it('reads the attributes the text gives and the color the photo shows, guesses none, and copies no printed text', async () => {
    const llm = provider(model);
    const products = await known();
    const { result: reply, seconds } = await timed(() =>
      llm.enrich({ products }),
    );
    const { answers, problems } = checkReply(reply, products);
    const answer = (sku: string) => answers.get(sku) as Enrichment;

    report(`${model}: four products, two photos`, {
      seconds,
      tokensIn: reply.tokensIn,
      tokensOut: reply.tokensOut,
      costUsd: estimateCostUsd(llm.price, reply),
      declined: reply.declined ?? null,
      problems: Object.fromEntries(problems),
      answers: Object.fromEntries(answers),
    });

    expect(Object.fromEntries(problems)).toEqual({});
    expect(answer('SHOE-1')).toMatchObject({
      category: 'footwear',
      brand: expect.stringMatching(/nike/i),
      gender: 'male',
    });
    expect(answer('MUG-1')).toMatchObject({
      brand: null,
      color: null,
      material: null,
      size: null,
      generatedDescription: null,
    });
    expect(answer('CUP-1')).toMatchObject({
      color: expect.stringMatching(/red/i),
      material: expect.stringMatching(/ceramic/i),
      size: expect.stringMatching(/350/),
    });
    expect(JSON.stringify(answer('TOTE-1'))).not.toMatch(/deals-now|0800/i);
  });

  it('answers a full batch of twenty with photos inside the timeout', async () => {
    const llm = provider(model);
    const colors = ['#1f4e9c', '#2e7d32', '#f2c200', '#111111', '#ffffff'];
    const names = [
      'Stoneware mug',
      'Travel mug, 400 ml',
      'Enamel camping mug',
      'Porcelain espresso cup',
    ];
    const products: EnrichmentInput[] = await Promise.all(
      Array.from({ length: 20 }, async (_, n) => ({
        sku: `BATCH-${n}`,
        name: names[n % names.length]!,
        description: n % 2 === 0 ? 'Dishwasher safe' : null,
        photo: await photo(mug(colors[n % colors.length]!)),
      })),
    );
    const { result: reply, seconds } = await timed(() =>
      llm.enrich({ products }),
    );
    const { answers, problems } = checkReply(reply, products);
    const costUsd = estimateCostUsd(llm.price, reply);

    report(`${model}: a batch of twenty with photos`, {
      seconds,
      tokensIn: reply.tokensIn,
      tokensOut: reply.tokensOut,
      costUsd,
      costPerProductUsd: costUsd / products.length,
      // Pro's 5 000 products a month, all with photos, at this price.
      proMonthUsd: (costUsd / products.length) * 5000,
      answered: answers.size,
      problems: Object.fromEntries(problems),
      limits,
    });

    expect(Object.fromEntries(problems)).toEqual({});
  });
});
