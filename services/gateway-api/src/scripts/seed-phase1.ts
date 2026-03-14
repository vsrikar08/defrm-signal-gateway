import { loadAppConfig } from "../config/app-config.js";
import { createDbClient } from "../db/client.js";
import { DrizzleApiKeyRepository, DrizzleTenantRepository } from "../db/repositories/index.js";
import { generateApiKey, hashApiKey } from "../lib/api-key.js";

const DEFAULT_TENANT_NAME = "Local Test Tenant";

async function run(): Promise<void> {
  const config = loadAppConfig(process.env);
  const tenantName = process.env.SEED_TENANT_NAME?.trim() || DEFAULT_TENANT_NAME;
  const pepper = config.apiKeyPepper ?? "";

  const dbClient = createDbClient(config.databaseUrl);
  const tenantRepository = new DrizzleTenantRepository(dbClient.db);
  const apiKeyRepository = new DrizzleApiKeyRepository(dbClient.db);

  try {
    const tenant = await tenantRepository.create({ name: tenantName });
    const generated = generateApiKey();
    const keyHash = hashApiKey(generated.rawKey, pepper);

    const apiKey = await apiKeyRepository.create({
      tenantId: tenant.id,
      keyPrefix: generated.keyPrefix,
      keyHash,
      status: "active"
    });

    process.stdout.write("Phase 1 seed complete.\n");
    process.stdout.write(`tenantId=${tenant.id}\n`);
    process.stdout.write(`apiKeyId=${apiKey.id}\n`);
    process.stdout.write(`apiKey=${generated.rawKey}\n`);
    process.stdout.write("Store the API key now; it will not be shown again by this tool.\n");
  } finally {
    await dbClient.close();
  }
}

run().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Phase 1 seed failed: ${message}\n`);
  process.exit(1);
});
