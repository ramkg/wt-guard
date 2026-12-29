import fs from 'node:fs';
import path from 'node:path';

// Git only lists worktrees belonging to one repository. An ignored directory
// may contain a checkout from a different repo, even when status is clean.
export function canRemoveCheckout(root) {
  const pending = [root];
  try {
    while (pending.length) {
      const dir = pending.pop();
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.toLowerCase() === '.git') {
          if (dir === root) continue;
          process.stderr.write('Refusing to remove a nested Git checkout.\n');
          return false;
        }
        if (entry.isDirectory() && !entry.isSymbolicLink()) {
          pending.push(path.join(dir, entry.name));
        }
      }
    }
    return true;
  } catch (err) {
    process.stderr.write(`Unable to check for nested Git checkouts: ${err.message}\n`);
    return false;
  }
}
