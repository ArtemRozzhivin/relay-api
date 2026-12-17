import { describe, expect, it } from 'vitest';
import {
  checkReply,
  FIELD_MAX_LENGTH,
  REPLY_FIELDS,
} from './enrichment-reply.js';
import { REPLY_SCHEMA } from './enrichment-prompt.js';

const reply = (...items: unknown[]) => JSON.stringify({ items });

// What checkReply makes of `good`: the same, without its sku.
const answer = {
  category: 'kitchen',
  tags: ['mug', 'stoneware'],
  brand: 'Acme',
  color: 'blue',
  material: null,
  size: null,
  gender: null,
  ageGroup: null,
  seoTitle: 'Acme blue mug | kitchen',
  seoDescription: 'A blue mug by Acme.',
  generatedDescription: 'A blue mug by Acme, for coffee or tea.',
};

const good = (sku: string) => ({ sku, ...answer });

// Products without a description of their own, unless one is given.
const asked = (...skus: string[]) =>
  skus.map((sku) => ({ sku, name: 'Acme blue mug', description: null }));

// Every requested sku lands in exactly one of the two maps.
const verdicts = (text: string, skus: string[]) => {
  const { answers, problems } = checkReply({ text }, asked(...skus));

  return Object.fromEntries(
    skus.map((sku) => [
      sku,
      answers.get(sku) ?? { problem: problems.get(sku) },
    ]),
  );
};

// The fake never reads the schema the API holds Claude to: only this ties the
// two together.
describe('REPLY_SCHEMA', () => {
  it('asks for every field the check reads, and requires each', () => {
    const item = REPLY_SCHEMA.properties.items.items;

    expect(Object.keys(item.properties).sort()).toEqual(
      [...REPLY_FIELDS].sort(),
    );
    expect([...item.required].sort()).toEqual([...REPLY_FIELDS].sort());
  });
});

describe('checkReply', () => {
  it('accepts an item with a listed category and short tags', () => {
    expect(verdicts(reply(good('A')), ['A'])).toEqual({ A: answer });
  });

  it('fails every product when the reply is not JSON', () => {
    expect(
      verdicts('Sure! Here are the categories: {"items": [', ['A', 'B']),
    ).toEqual({
      A: { problem: 'The reply was not JSON' },
      B: { problem: 'The reply was not JSON' },
    });
  });

  it('fails every product when the JSON holds no list of items', () => {
    expect(verdicts(JSON.stringify([good('A')]), ['A'])).toEqual({
      A: { problem: 'The reply had no list of items' },
    });
  });

  it('refuses a category outside the list, naming it, and only for its product', () => {
    expect(
      verdicts(reply({ ...good('A'), category: 'gadgets' }, good('B')), [
        'A',
        'B',
      ]),
    ).toEqual({
      A: { problem: 'category: "gadgets" is not one of the categories' },
      B: answer,
    });
  });

  it('refuses a category in another case: the list is exact', () => {
    expect(
      verdicts(reply({ ...good('A'), category: 'Kitchen' }), ['A']).A,
    ).toEqual({ problem: 'category: "Kitchen" is not one of the categories' });
  });

  it('refuses a missing category', () => {
    // JSON leaves an undefined property out.
    expect(
      verdicts(reply({ ...good('A'), category: undefined }), ['A']).A,
    ).toEqual({
      problem: 'category: undefined is not one of the categories',
    });
  });

  it('refuses more than five tags', () => {
    expect(
      verdicts(reply({ ...good('A'), tags: ['a', 'b', 'c', 'd', 'e', 'f'] }), [
        'A',
      ]).A,
    ).toEqual({ problem: expect.stringMatching(/^tags: /) });
  });

  it('refuses a tag over 30 characters, a blank one and one Postgres cannot store', () => {
    for (const tag of ['x'.repeat(31), '   ', 'mug\u0000']) {
      expect(verdicts(reply({ ...good('A'), tags: [tag] }), ['A']).A).toEqual({
        problem: expect.stringMatching(/^tags\.0: /),
      });
    }
  });

  it('trims tags and accepts none', () => {
    expect(
      verdicts(
        reply({ ...good('A'), tags: ['  mug '] }, { ...good('B'), tags: [] }),
        ['A', 'B'],
      ),
    ).toEqual({
      A: { ...answer, tags: ['mug'] },
      B: { ...answer, tags: [] },
    });
  });

  it('says a product the reply left out was left out', () => {
    expect(verdicts(reply(good('A')), ['A', 'B']).B).toEqual({
      problem: 'The reply left this product out',
    });
  });

  // What a declining model sends may still read as JSON; none of it counts.
  it('answers no product of a reply the model declined', () => {
    const { answers, problems } = checkReply(
      { text: reply(good('A')), declined: 'general_harms' },
      asked('A', 'B'),
    );

    expect(answers.size).toBe(0);
    expect(Object.fromEntries(problems)).toEqual({
      A: 'The model declined to answer (general_harms)',
      B: 'The model declined to answer (general_harms)',
    });
  });

  // An answer for another sku — or another account's — has no product of this
  // request to be written to.
  it('drops an item about a sku the request did not name', () => {
    const { answers, problems } = checkReply(
      { text: reply(good('A'), good('Z')) },
      asked('A'),
    );

    expect([...answers.keys()]).toEqual(['A']);
    expect([...problems.keys()]).toEqual([]);
  });

  it('refuses a product answered twice, even when both answers are valid', () => {
    expect(verdicts(reply(good('A'), good('A')), ['A']).A).toEqual({
      problem: 'The reply answered this product more than once',
    });
  });

  it('ignores fields it did not ask for', () => {
    expect(verdicts(reply({ ...good('A'), confidence: 0.4 }), ['A']).A).toEqual(
      answer,
    );
  });

  it('shows at most 40 characters of a value the model chose', () => {
    const { problem } = verdicts(
      reply({ ...good('A'), category: 'k'.repeat(500) }),
      ['A'],
    ).A as { problem: string };

    expect(problem).toBe(
      `category: "${'k'.repeat(39)} is not one of the categories`,
    );
  });

  it('accepts null for an attribute and for the description, and reads an empty one as null', () => {
    expect(
      verdicts(
        reply({
          ...good('A'),
          brand: null,
          color: '',
          generatedDescription: ' ',
        }),
        ['A'],
      ).A,
    ).toEqual({
      ...answer,
      brand: null,
      color: null,
      generatedDescription: null,
    });
  });

  it('accepts a gender and an age group from their lists', () => {
    expect(
      verdicts(reply({ ...good('A'), gender: 'female', ageGroup: 'kids' }), [
        'A',
      ]).A,
    ).toEqual({ ...answer, gender: 'female', ageGroup: 'kids' });
  });

  it.each([
    ['gender', 'man', 'genders'],
    ['ageGroup', 'teen', 'age groups'],
  ])('refuses a %s outside its list, naming it', (field, value, list) => {
    expect(verdicts(reply({ ...good('A'), [field]: value }), ['A']).A).toEqual({
      problem: `${field}: "${value}" is not one of the ${list}`,
    });
  });

  it.each(Object.entries(FIELD_MAX_LENGTH))(
    'refuses a %s over %i characters',
    (field, max) => {
      expect(
        verdicts(reply({ ...good('A'), [field]: 'x'.repeat(max + 1) }), ['A'])
          .A,
      ).toEqual({ problem: expect.stringMatching(new RegExp(`^${field}: `)) });
    },
  );

  // A search result needs both: every product gets them.
  it.each([
    ['seoTitle', null],
    ['seoTitle', '  '],
    ['seoDescription', null],
  ])('refuses a %s of %j', (field, value) => {
    expect(verdicts(reply({ ...good('A'), [field]: value }), ['A']).A).toEqual({
      problem: expect.stringMatching(new RegExp(`^${field}: `)),
    });
  });

  // The seller's own text is theirs, and refusing the answer would pay for a
  // corrective request about something harmless.
  it('drops a description written for a product that has its own', () => {
    const { answers } = checkReply({ text: reply(good('A'), good('B')) }, [
      { sku: 'A', name: 'Acme blue mug', description: 'Hand-thrown in Devon.' },
      { sku: 'B', name: 'Acme blue mug', description: null },
    ]);

    expect(answers.get('A')).toEqual({ ...answer, generatedDescription: null });
    expect(answers.get('B')).toEqual(answer);
  });

  // Text printed in a photo would otherwise reach the seller's page (§6.3d).
  describe('a link, an email, a phone number or markup', () => {
    // No description of its own, so a generated one is kept and checked.
    const with_ = (
      fields: Record<string, unknown>,
      name = 'Acme blue mug, stoneware, 350 ml',
    ) =>
      checkReply({ text: reply({ ...good('A'), ...fields }) }, [
        { sku: 'A', name, description: null },
      ]);

    it.each([
      ['a link', { seoDescription: 'A blue mug. Order at acme-deals.example' }],
      ['a link', { generatedDescription: 'See https://x.example/a for more.' }],
      ['a link', { tags: ['mug', 'www.mugs.example'] }],
      ['an email', { seoDescription: 'Ask sales@acme.example for a quote.' }],
      ['a phone number', { brand: 'Call +1 555 123 4567' }],
      ['markup', { seoTitle: '<b>Acme</b> blue mug' }],
    ] as const)(
      "refuses %s the product's text does not give",
      (what, fields) => {
        const { answers, problems } = with_(fields);

        expect(answers.size).toBe(0);
        expect(problems.get('A')).toMatch(
          new RegExp(
            `^\\w+: holds ${what}, .* never copy text printed in a photo$`,
          ),
        );
      },
    );

    it("keeps one the product's own text gives, a phone number however spaced", () => {
      const { answers } = with_(
        {
          seoTitle: 'Acme mug from shop.example',
          seoDescription: 'A blue mug. Questions: 0800 123 456 789.',
        },
        'Acme mug from shop.example, 0800-123-456-789',
      );

      expect(answers.has('A')).toBe(true);
    });

    it('keeps ordinary copy: sizes, measures, abbreviations and model numbers', () => {
      const { answers } = with_({
        size: '350 ml',
        seoTitle: 'Acme WH-1000XM5 blue mug, 3.5 in.',
        generatedDescription:
          'A 350 ml mug, e.g. for tea. Fits a 3.5mm shelf; approx. 9 cm tall.',
      });

      expect(answers.has('A')).toBe(true);
    });
  });
});
