import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const ALLOWED_ROOT_DIRS = ['src', 'server', 'public'] as const;
const ALLOWED_ROOT_FILES = [
  'package.json',
  'bun.lock',
  'index.html',
  'vite.config.ts',
  'tsconfig.json',
  'render.yaml',
  '.npmrc',
  '.github/workflows/keep-alive.yml',
  '.env.example',
  'metadata.json',
  'firebase-applet-config.json',
  'firebase-blueprint.json',
  'firestore.rules',
  'eslint.config.mjs',
  'server.ts',
] as const;

interface ZipEntry {
  relPath: string;
  data: Buffer;
}

function collectSafeProjectEntries(rootDir: string): ZipEntry[] {
  const entries: ZipEntry[] = [];
  const resolvedRoot = path.resolve(rootDir);

  for (const fileName of ALLOWED_ROOT_FILES) {
    const absPath = path.resolve(resolvedRoot, fileName);
    if (!absPath.startsWith(resolvedRoot + path.sep)) continue;
    if (!fs.existsSync(absPath)) continue;
    const stat = fs.lstatSync(absPath);
    if (stat.isSymbolicLink() || !stat.isFile()) continue;
    entries.push({
      relPath: fileName,
      data: fs.readFileSync(absPath),
    });
  }

  const walkDir = (dirAbs: string, relPrefix: string) => {
    const items = fs.readdirSync(dirAbs);
    for (const item of items) {
      if (item.startsWith('.')) continue;
      if (item === 'node_modules' || item === 'dist') continue;
      const absChild = path.resolve(dirAbs, item);
      if (!absChild.startsWith(resolvedRoot + path.sep)) continue;
      const stat = fs.lstatSync(absChild);
      if (stat.isSymbolicLink()) continue;
      const relChild = `${relPrefix}/${item}`;
      if (stat.isDirectory()) {
        walkDir(absChild, relChild);
      } else if (stat.isFile()) {
        entries.push({
          relPath: relChild,
          data: fs.readFileSync(absChild),
        });
      }
    }
  };

  for (const dirName of ALLOWED_ROOT_DIRS) {
    const absDir = path.resolve(resolvedRoot, dirName);
    if (!absDir.startsWith(resolvedRoot + path.sep)) continue;
    if (!fs.existsSync(absDir)) continue;
    const stat = fs.lstatSync(absDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
    walkDir(absDir, dirName);
  }

  return entries;
}

export function buildProjectZipBuffer(rootDir = process.cwd()): Buffer {
  const entries = collectSafeProjectEntries(rootDir);
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  const now = new Date();
  const dosTime =
    ((now.getHours() & 0x1f) << 11) |
    ((now.getMinutes() & 0x3f) << 5) |
    ((now.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) |
    (((now.getMonth() + 1) & 0x0f) << 5) |
    (now.getDate() & 0x1f);

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.relPath, 'utf8');
    const uncompressed = entry.data;
    const compressed = zlib.deflateRawSync(uncompressed);
    const useDeflate = compressed.length < uncompressed.length;
    const payload = useDeflate ? compressed : uncompressed;
    const method = useDeflate ? 8 : 0;
    const crc = zlib.crc32(uncompressed) >>> 0;

    // Local File Header (30 bytes + filename)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // Version needed
    lfh.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(uncompressed.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBuf, payload);

    // Central Directory File Header (46 bytes + filename)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(uncompressed.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);

    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + payload.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}
