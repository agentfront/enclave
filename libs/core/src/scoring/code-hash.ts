import { createHash } from 'crypto';

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
