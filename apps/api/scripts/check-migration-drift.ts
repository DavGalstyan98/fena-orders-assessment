/**
 * Fails if src/db/schema.ts has changes not captured in a committed migration.
 * Runs `drizzle-kit generate` against a temporary copy of the migrations folder, so the real
 * folder (including the journal) is never modified.
 *
 * drizzle-kit can print an error and still exit 0 (e.g. it mangles absolute --out paths), so the
 * check requires a positive signal: either the explicit "no changes" message or a new file.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, readdirSync, rmSync } from 'node:fs';

const SCRATCH = '.drift-check'; // relative on purpose; gitignored
const list = (dir: string) => readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort();

rmSync(SCRATCH, { recursive: true, force: true });
try {
  cpSync('drizzle', SCRATCH, { recursive: true });
  const before = new Set(list(SCRATCH));
  const output = execFileSync(
    'npx',
    [
      'drizzle-kit',
      'generate',
      '--dialect',
      'postgresql',
      '--schema',
      './src/db/schema.ts',
      '--out',
      SCRATCH,
      '--name',
      'drift',
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const created = list(SCRATCH).filter((file) => !before.has(file));

  if (created.length > 0) {
    console.error(
      `Migration drift: schema.ts changes need a migration (would create ${created.join(', ')}).`,
    );
    process.exitCode = 1;
  } else if (output.includes('No schema changes')) {
    console.info('No migration drift.');
  } else {
    console.error('drizzle-kit did not confirm the schema state:\n' + output);
    process.exitCode = 1;
  }
} finally {
  rmSync(SCRATCH, { recursive: true, force: true });
}
