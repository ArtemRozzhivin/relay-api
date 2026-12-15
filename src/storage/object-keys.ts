import { createHash, randomUUID } from 'node:crypto';
import { RENDERED_FORMAT } from '../images/image-output.js';
import type { StorageService } from './storage.service.js';

// Every key the bucket holds is built here, each under its account's id, so
// what belongs to whom is readable from the key alone.

/**
 * Where a user's uploads live. One prefix per account, so whether a key is the
 * caller's own is a string comparison rather than a lookup.
 */
export const uploadPrefix = (userId: string) => `uploads/${userId}/`;

/**
 * Whether a key names one of the account's own uploads that is still in the
 * bucket: what a job or a pipeline that reads a file must name. A client that
 * submits before S3 has answered its upload learns so at once, not from a
 * dead letter.
 */
export const isOwnUpload = async (
  storage: Pick<StorageService, 'exists'>,
  userId: string,
  key: string,
) => key.startsWith(uploadPrefix(userId)) && (await storage.exists(key));

/** A fresh key for one upload, minted by the server and never by the client. */
export const mintUploadKey = (userId: string) =>
  `${uploadPrefix(userId)}${randomUUID()}.csv`;

/** The shape {@link mintUploadKey} produces, and so the only shape an upload key can have. */
export const UPLOAD_KEY_PATTERN =
  /^uploads\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.csv$/;

/** Where every account's product images live. */
export const PRODUCT_IMAGES_ROOT = 'products/';

/** Where every image made for an account's products lives. */
export const productImagesPrefix = (userId: string) =>
  `${PRODUCT_IMAGES_ROOT}${userId}/`;

/** The folder name the sizes made from one source URL share. */
export const imageSourceHash = (sourceUrl: string) =>
  createHash('sha256').update(sourceUrl).digest('hex').slice(0, 16);

/**
 * Where one size of a product's image lives. Under the URL it was made from as
 * well as the product: a slow job still working on a URL the seller has since
 * replaced writes beside the new image rather than over it, and the product
 * row says which one is current. Deterministic, so a re-run overwrites its own
 * files with the same bytes.
 */
export const productImageKey = (
  userId: string,
  productId: string,
  sourceUrl: string,
  size: string,
) =>
  `${productImagesPrefix(userId)}${productId}/${imageSourceHash(sourceUrl)}/${size}.${RENDERED_FORMAT.extension}`;

const PRODUCT_IMAGE_KEY =
  /^products\/([0-9a-f-]{36})\/([0-9a-f-]{36})\/([0-9a-f]{16})\/[^/]+$/;

/**
 * What a key {@link productImageKey} built names: the account, the product,
 * and the folder of one source URL's sizes.
 *
 * @returns `null` for a key of any other shape, which nothing here wrote.
 */
export const readProductImageKey = (key: string) => {
  const match = PRODUCT_IMAGE_KEY.exec(key);

  if (!match) {
    return null;
  }

  // Three groups, none optional, so a match has all three.
  const [userId, productId, sourceHash] = match.slice(1) as [
    string,
    string,
    string,
  ];

  return {
    userId,
    productId,
    sourceHash,
    folder: `${productImagesPrefix(userId)}${productId}/${sourceHash}/`,
  };
};

/**
 * Where an import's error report lives: one per job, so a re-run overwrites
 * the report rather than adding a second.
 */
export const errorReportKey = (userId: string, jobId: string) =>
  `reports/${userId}/${jobId}.csv`;
