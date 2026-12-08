import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

for (const folder of ['src', 'scripts', 'tests']) {
  for (const file of readdirSync(folder, { recursive: true })) {
    if (file.endsWith('.js')) {
      const result = spawnSync(process.execPath, ['--check', join(folder, file)], { stdio: 'inherit' });
      if (result.error) {
        throw result.error;
      }
      if (result.status !== 0) {
        process.exit(result.status || 1);
      }
    }
  }
}

