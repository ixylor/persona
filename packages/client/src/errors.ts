/** A stable error returned by the browser client. */
export class PersonaError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly provider?: string,
    public readonly cause?: unknown,
    /** HTTP status when the error came from the SDK server. */
    public readonly status?: number,
  ) {
    super(message);
    this.name = 'PersonaError';
  }
}
