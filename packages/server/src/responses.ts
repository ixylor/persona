/** Answers of the HTTP routes. */
import type { HttpError } from './errors';

/** Answer with JSON. */
export function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

/** Answer with an error in the form `{"detail": ...}`. */
export function errorResponse({ detail, status }: HttpError): Response {
  return json({ detail }, status);
}
