import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const components = ['package.json', 'npm-shrinkwrap.json', 'bin', 'lib', 'templates', 'schemas', 'assets', 'scripts'];
const digest = value => createHash('sha256').update(value).digest('hex');

// Compute the digest without loading modules from the installation being checked.
export function fixedRuntimeFingerprint(home) {
  if (!path.isAbsolute(home) || !lstatSync(home).isDirectory()) throw Error('Gate安装目录须为绝对路径和普通目录。');
  const files = {};
  const visit = relative => {
    const file = path.join(home, relative);
    const stat = lstatSync(file);
    if (stat.isSymbolicLink()) throw Error('Gate运行时不接受符号链接。');
    if (stat.isDirectory()) {
      for (const child of readdirSync(file)) visit(`${relative}/${child}`);
    } else {
      if (!stat.isFile()) throw Error('Gate运行时只接受普通文件。');
      files[relative] = digest(readFileSync(file));
    }
  };
  for (const component of components) visit(component);
  return digest(JSON.stringify(Object.fromEntries(Object.entries(files).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))));
}
