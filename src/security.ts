const encoder = new TextEncoder();
export const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
export const randomSecret = () => hex(crypto.getRandomValues(new Uint8Array(32)));
export async function digest(value: string) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value))));
}
export async function secureEqual(expected: string, actual: string): Promise<boolean> {
  if (actual.length > 512) return false;
  const key = await crypto.subtle.importKey('raw', encoder.encode(expected), {name:'HMAC', hash:'SHA-256'}, false, ['sign', 'verify']);
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(expected));
  return crypto.subtle.verify('HMAC', key, mac, encoder.encode(actual));
}
export async function readBody(request: Request, max = 262144): Promise<Uint8Array> {
  if (Number(request.headers.get('Content-Length')) > max) throw new RangeError('body_too_large');
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader(); const chunks: Uint8Array[] = []; let length = 0;
  try {
    while (true) {
      const {value, done} = await reader.read(); if (done) break;
      length += value.length;
      if (length > max) {await reader.cancel(); throw new RangeError('body_too_large')}
      chunks.push(value);
    }
  } finally {reader.releaseLock()}
  const result = new Uint8Array(length); let offset = 0;
  for (const part of chunks) {result.set(part, offset); offset += part.length}
  return result;
}
function aesKey(secret: string, usage: Array<'encrypt'|'decrypt'>) {
  if (!/^[a-f0-9]{64}$/i.test(secret)) throw new Error('Invalid encryption key');
  const bytes = new Uint8Array(secret.match(/../g)!.map(b => parseInt(b, 16)));
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, usage);
}
export async function encryptToken(token: string, secret: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({name:'AES-GCM', iv}, await aesKey(secret, ['encrypt']), encoder.encode(token));
  return hex(iv) + ':' + hex(new Uint8Array(encrypted));
}
export async function decryptToken(cipher: string, secret: string) {
  const [iv, body] = cipher.split(':').map(v => new Uint8Array(v.match(/../g)!.map(b => parseInt(b, 16))));
  return new TextDecoder().decode(await crypto.subtle.decrypt({name:'AES-GCM', iv}, await aesKey(secret, ['decrypt']), body));
}
