import { closeSync, openSync, readSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

/**
 * Every non-blank line of each file in turn, holding one chunk at a time so a
 * whole log corpus never sits in memory. An unreadable file is reported and
 * skipped.
 */
export function* readLines(
  files: Iterable<string>,
  onError: (file: string, err: unknown) => void,
  chunkBytes = 1 << 20,
): Generator<string> {
  const chunk = Buffer.alloc(chunkBytes);
  for (const file of files) {
    let fd: number | null = null;
    try {
      fd = openSync(file, 'r');
      const decoder = new StringDecoder('utf8');
      let rest = '';
      for (;;) {
        const n = readSync(fd, chunk, 0, chunkBytes, null);
        const lines = (rest + (n > 0 ? decoder.write(chunk.subarray(0, n)) : decoder.end())).split(
          '\n',
        );
        rest = n > 0 ? (lines.pop() ?? '') : '';
        for (const line of lines) if (line.trim().length > 0) yield line;
        if (n === 0) break;
      }
    } catch (err) {
      onError(file, err);
    } finally {
      if (fd !== null) closeSync(fd);
    }
  }
}
