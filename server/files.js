import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const MAX_UPLOAD = 10 * 1024 * 1024;
const MAX_PREVIEW = 128 * 1024;
const previewExtensions = new Set(['.txt', '.md', '.csv', '.tsv', '.json', '.js', '.mjs', '.ts',
  '.html', '.css', '.py', '.sh', '.yaml', '.yml', '.svg', '.xml', '.log', '.sql', '.toml']);

export function workspace(root, id) {
  return path.join(root, 'sessions', id, 'workspace');
}

export function ensureWorkspace(dir) {
  for (const group of ['inputs', 'outputs']) fs.mkdirSync(path.join(dir, group), { recursive: true, mode: 0o700 });
}

export function inputName(value) {
  const name = value?.normalize('NFC');
  if (!name || name.startsWith('.') || Buffer.byteLength(name) > 210 || /[/\\\u0000-\u001f\u007f]/u.test(name)) {
    throw Object.assign(new Error('文件名无效，请重命名后重试。'), { status: 400 });
  }
  return name;
}

export function saveInput(root, name, contents) {
  const dir = path.join(root, 'inputs');
  if (fs.lstatSync(dir).isSymbolicLink() || fs.realpathSync(dir) !== dir) {
    throw Object.assign(new Error('上传目录不可用。'), { status: 409 });
  }
  const temporary = path.join(dir, '.' + randomUUID());
  try {
    fs.writeFileSync(temporary, contents, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, path.join(dir, name));
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function safeParts(relative) {
  return relative && !relative.includes('\\') && relative.split('/').every(part => part && !part.startsWith('.'));
}

export function listFiles(root, group) {
  const base = path.join(root, group);
  const files = [];
  function walk(dir, prefix, depth) {
    if (depth > 8 || files.length >= 250) return;
    let entries;
    try {
      if (fs.realpathSync(dir) !== dir) return;
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.length >= 250) break;
      const relative = prefix + entry.name;
      if (!safeParts(relative)) continue;
      const filename = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(filename, relative + '/', depth + 1);
      } else if (entry.isFile()) {
        const info = fs.lstatSync(filename, { throwIfNoEntry: false });
        if (info?.isFile() && info.nlink === 1) {
          files.push({ path: relative, size: info.size, updated_at: info.mtimeMs,
            previewable: info.size <= MAX_PREVIEW && previewExtensions.has(path.extname(relative).toLowerCase()) });
        }
      }
    }
  }
  walk(base, '', 0);
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

export function openFile(root, group, relative) {
  if (!safeParts(relative) || !['inputs', 'outputs'].includes(group)) return null;
  const base = path.join(root, group);
  const filename = path.resolve(base, relative);
  if (!filename.startsWith(base + path.sep)) return null;
  let fd;
  try {
    if (fs.realpathSync(filename) !== filename || !fs.lstatSync(filename).isFile()) return null;
    fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1) {
      fs.closeSync(fd);
      return null;
    }
    return {
      fd, size: info.size, name: path.basename(filename),
      previewable: info.size <= MAX_PREVIEW && previewExtensions.has(path.extname(filename).toLowerCase())
    };
  } catch {
    if (fd !== undefined) fs.closeSync(fd);
    return null;
  }
}
