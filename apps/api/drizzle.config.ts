import { defineConfig } from 'drizzle-kit';

// Used only to *generate* SQL migrations from src/db/schema.ts. Migrations are applied at
// runtime by src/migrate.ts, so production images do not need drizzle-kit.
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.ts',
  out: './drizzle',
  strict: true,
});
