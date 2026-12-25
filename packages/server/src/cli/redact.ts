/** Showing a provider's error without any secret of this deployment. */
import { HttpStatusError } from '../http';
import { isRecord } from '../validate';

const MAX_PREVIEW_BYTES = 1024;
const SECRET_NAME = /authorization|apikey|secret|token|password|credential/;

/** Every way a secret may be written in an answer, longest first. */
function writtenForms(secrets: readonly string[]): string[] {
  const forms = secrets.filter(Boolean).flatMap((secret) => {
    const json = JSON.stringify(secret).slice(1, -1);
    const ascii = json.replace(
      /[\u007f-\uffff]/g,
      (letter) => `\\u${letter.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
    const url = encodeURIComponent(secret);
    const strict = url.replace(
      /[!'()*]/g,
      (letter) => `%${letter.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    const encoded = [secret, url, strict, strict.replaceAll('%20', '+'), json, ascii];
    return encoded.flatMap((form) => [form, form.replaceAll('/', '\\/')]);
  });
  return [...new Set(forms)].sort((a, b) => b.length - a.length);
}

function mask(text: string, forms: readonly string[]): string {
  return forms.reduce((masked, form) => masked.replaceAll(form, '***'), text);
}

function maskJson(value: unknown, forms: readonly string[]): unknown {
  if (typeof value === 'string') return mask(value, forms);
  if (Array.isArray(value)) return value.map((item) => maskJson(item, forms));
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      mask(key, forms),
      SECRET_NAME.test(key.toLowerCase().replace(/[^a-z]/g, '')) ? '***' : maskJson(item, forms),
    ]),
  );
}

/** One line about a request that a provider refused, safe to print. */
export function describeRefusal(error: HttpStatusError, secrets: readonly string[]): string {
  const forms = writtenForms(secrets);
  const { method, url, response } = error;
  const provider = new URL(url).host === 'api.anam.ai' ? 'Anam LLM' : 'Tavus PAL';
  const operation = method === 'POST' ? 'create' : method === 'GET' ? 'ownership lookup' : 'update';
  const id = mask(decodeURIComponent(new URL(url).pathname.split('/').pop() ?? ''), forms);
  let body: string;
  try {
    body = JSON.stringify(maskJson(response.json(), forms));
  } catch {
    body = mask(response.text, forms);
  }
  const bytes = Buffer.from(body.replace(/[\p{C}\p{Z}]/gu, ' ').trim());
  const preview = new TextDecoder('utf-8')
    .decode(bytes.subarray(0, MAX_PREVIEW_BYTES))
    .replace(/\ufffd+$/, '');
  const subject = operation === 'create' ? '' : ` '${id}'`;
  const more = bytes.length > MAX_PREVIEW_BYTES ? '…' : '';
  return `${provider} ${operation}${subject} failed with HTTP ${error.status}. ${preview}${more}`.trimEnd();
}
