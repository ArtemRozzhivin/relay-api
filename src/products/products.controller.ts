import { pipeline } from 'node:stream/promises';
import { Controller, Get, Logger, Query, Res } from '@nestjs/common';
import { minutes } from '@nestjs/throttler';
import type { Response } from 'express';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import type { AuthenticatedUser } from '../auth/auth.types.js';
import { ProductsService } from './products.service.js';
import {
  exportProductsSchema,
  listProductsSchema,
  type ListProductsQuery,
  type ProductFilters,
} from './products.schema.js';
import { AllowApiKeys } from '../api-keys/allow-api-keys.decorator.js';
import {
  ApiOperation,
  ApiProduces,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { HttpStatus } from '@nestjs/common';
import { ApiData } from '../docs/openapi-schemas.js';
import { RateLimit } from '../common/rate-limit/rate-limit.js';
import { productPage } from './products.responses.js';
import {
  EXPORT_COLUMNS,
  TAG_SEPARATOR,
  exportCsv,
  exportFileName,
  exportRows,
} from './product-export.js';

@ApiTags('Products')
@AllowApiKeys()
@Controller('products')
export class ProductsController {
  private readonly logger = new Logger(ProductsController.name);

  constructor(private readonly products: ProductsService) {}

  @ApiOperation({ summary: "The account's catalog, by sku" })
  @ApiData(HttpStatus.OK, productPage, 'A page of products')
  @Get()
  findMany(
    @CurrentUser() user: AuthenticatedUser,
    @Query({ schema: listProductsSchema }) query: ListProductsQuery,
  ) {
    return this.products.findMany(user.id, query);
  }

  /**
   * The catalog as one CSV file, streamed as it is read (§6.3g). Written
   * straight to the response, not returned: a file is no JSON envelope, and
   * the stream has to be cut off, not ended, when a read fails part way.
   */
  @ApiOperation({
    summary: "The account's catalog as one CSV file, by sku",
    description: `Every product the filters match, as \`GET /products\` lists them, with no page size. Columns, in order: ${EXPORT_COLUMNS.map((column) => `\`${column}\``).join(', ')}. The first six are the import's, so the file imports back as it is. The enrichment's columns are empty unless \`enrichmentStatus\` is \`READY\`; \`tags\` are joined by \`${TAG_SEPARATOR}\`; \`imageStatus\` is empty for a product without an \`imageUrl\`. A cell starting with \`=\`, \`+\`, \`-\` or \`@\` is written with a \`'\` before it, so a spreadsheet does not run it as a formula; the import takes it off again.`,
  })
  @ApiProduces('text/csv')
  @ApiResponse({
    status: HttpStatus.OK,
    description:
      'The file: UTF-8 with a byte order mark, named `products-YYYY-MM-DD.csv` in `Content-Disposition`',
    content: { 'text/csv': { schema: { type: 'string' } } },
  })
  // A whole catalog per request, where a page of the list is a hundred.
  @RateLimit(10, minutes(1))
  @Get('export')
  async export(
    @CurrentUser() user: AuthenticatedUser,
    @Query({ schema: exportProductsSchema }) filters: ProductFilters,
    @Res() res: Response,
  ) {
    const rows = await exportRows(
      this.products.matchingInBatches(user.id, filters),
    );

    res.status(HttpStatus.OK);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${exportFileName(new Date())}"`,
    );

    try {
      await pipeline(rows, exportCsv(), res);
    } catch (error) {
      // The answer has started, so no error can be sent: the pipeline has
      // cut the connection off, which a client sees as a failed download
      // rather than a complete file. Or the client went away.
      this.logger.warn(
        `An export stopped before its end: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
