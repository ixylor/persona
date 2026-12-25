/** The public address providers call. */
import { ConfigError } from './errors';

/** The mount address below a public base URL, as registered with the providers. */
export function mountUrl(publicBaseUrl: string, prefix: string): string {
  return publicBaseUrl.replace(/[:/]+$/, '') + prefix;
}

/** {@link mountUrl} for a URL that must be public HTTPS; throws {@link ConfigError} otherwise. */
export function httpsMountUrl(publicBaseUrl: string, prefix: string): string {
  const parsed = URL.canParse(publicBaseUrl) ? new URL(publicBaseUrl) : null;
  if (parsed && (parsed.username || parsed.password))
    throw new ConfigError('Public base URL must not contain credentials');
  if (
    !parsed ||
    !/^https:\/\/[^/]/i.test(publicBaseUrl) ||
    /[?#]/.test(publicBaseUrl) ||
    parsed.port === '0'
  )
    throw new ConfigError(
      `Public base URL must be an HTTPS URL with a host, got '${publicBaseUrl}'`,
    );
  return publicBaseUrl.replace(/\/+$/, '') + prefix;
}
