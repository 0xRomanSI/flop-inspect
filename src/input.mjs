import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

export function readBoundedDescriptor(fd, maxBytes) {
  const buffer = Buffer.alloc(maxBytes + 1);
  let used = 0;
  while (used <= maxBytes) {
    const count = readSync(fd, buffer, used, buffer.length - used, null);
    if (count === 0) return buffer.subarray(0, used).toString('utf8');
    used += count;
  }
  throw new Error('Input exceeded the size limit');
}

// Refuse devices, pipes and final-component symlinks for optional local input.
export function readBoundedFile(path, maxBytes) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('Expected a bounded regular file');
    return readBoundedDescriptor(fd, maxBytes);
  } finally {
    closeSync(fd);
  }
}
