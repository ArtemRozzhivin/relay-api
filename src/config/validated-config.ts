import { ConfigModule, type ConfigModuleOptions } from '@nestjs/config';

/**
 * The configuration a process reads: `.env` and the environment, validated by
 * `schema`, and read from the validated values only. Shared by the API, the
 * worker and the tests, so all three read a setting the same way.
 *
 * `skipProcessEnv`, because otherwise ConfigService answers a setting the
 * schema left unset from `process.env`: a blank `AI_DAILY_BUDGET_USD=` the
 * schema read as no budget came back as `''`, a budget of nothing, and a
 * blank Stripe key as a key. The validated values still hold every variable
 * the environment has, so nothing outside the schema is lost.
 *
 * @param options overrides, as a test needs: no `.env`, say.
 */
export const validatedConfig = (
  schema: NonNullable<ConfigModuleOptions['validationSchema']>,
  options: ConfigModuleOptions = {},
) =>
  ConfigModule.forRoot({
    isGlobal: true,
    cache: true,
    envFilePath: ['.env'],
    validationSchema: schema,
    skipProcessEnv: true,
    ...options,
  });
