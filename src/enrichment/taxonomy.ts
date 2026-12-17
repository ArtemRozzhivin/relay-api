import {
  AgeGroup,
  Gender,
  ProductCategory,
} from '../generated/prisma/enums.js';

/**
 * The categories a product can be given (§6.3d), from the database's own enum,
 * so a list in code and a list in Postgres cannot drift apart. A model's
 * answer outside it is refused, however plausible it reads.
 */
export const CATEGORIES = Object.values(ProductCategory);

/** The genders a product can be given, Google Shopping's, from the database. */
export const GENDERS = Object.values(Gender);

/** The age groups a product can be given, Google Shopping's, from the database. */
export const AGE_GROUPS = Object.values(AgeGroup);
