/**
 * The OpenAI-compatible route providers call for each reply.
 *
 * A new user turn starts one reply. Requests only listen to it: a provider's retry of the same
 * turn joins the reply that is being written, or gets one finished just now again, so the brain is
 * never asked twice for one turn.
 */
import { createHash, randomUUID } from 'node:crypto';
import { abortable, settledWithin } from './async';
import { BrainRuns, RETRY_WINDOW_MS } from './brain-runs';
import {
  admittedProvider,
  dispatchTranscript,
  FINALIZE_TIMEOUT_MS,
  Generation,
  type GenerationServices,
} from './generation';
import { logEvent } from './logging';
import {
  canonicalTurnText,
  cutPerception,
  findAllMarkers,
  isSilenceNotice,
  perceptionBlocks,
  stripNoise,
  type MarkerParts,
} from './marker';
import { transcriptTurn, type Message, type Session, type TranscriptTurn } from './models';
import { brainModeOf, withLanguage, type ProviderName } from './persona';
import { json } from './responses';
import { firstCharacters, isRecord, without } from './validate';

/** Anam answers silence with a request of its own that complains about the empty reply. */
const ANAM_COMPLAINT = 'Validation feedback:\n';
/** Longest user text of one turn, in characters: far beyond speech, but not unlimited. */
const MAX_USER_TEXT = 16_000;

/** What the brain route needs from the server. */
export interface BrainServices extends GenerationServices {
  runs: BrainRuns;
  keepaliveMs: number;
  /** Run work while holding the lock of a session. */
  hold: <T>(sessionId: string, work: () => Promise<T>) => Promise<T>;
  /** Use up the open commit for this text and return its turn id. */
  consumeCommit: (sessionId: string, textSha256: string) => Promise<string | null>;
}

/** Hash of a push-to-talk commit: SHA-256 of the canonical text. */
export function pttTextHash(text: string): string {
  return createHash('sha256').update(canonicalTurnText(text)).digest('hex');
}

/** A copy that later changes by the application do not reach. */
export function detached<T extends object>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    return { ...value }; // it holds something that cannot be copied, such as a function
  }
}

/** Tell the LLM about words of the avatar in a message of the user. */
function note(what: string, text: string): Message {
  return { role: 'user', content: `[${what}: ${JSON.stringify(text)}]` };
}

/**
 * The conversation for the brain. It always ends with the user turn to answer: a cut-off reply
 * followed by another one is left out, and a retry of the last turn drops the replies it got.
 */
export function brainHistory(
  history: readonly TranscriptTurn[],
  isRetryOfLastUser: boolean,
): Message[] {
  let turns = history.filter((turn) => turn.source === 'brain' || turn.saidBy === 'browser');
  if (isRetryOfLastUser)
    turns = turns.slice(0, turns.findLastIndex((turn) => turn.role === 'user') + 1);
  const messages: Message[] = [];
  for (const [index, turn] of turns.entries()) {
    const following = turns[index + 1];
    if (
      turn.role === 'assistant' &&
      turn.interrupted &&
      following?.role === 'assistant' &&
      following.saidBy === null
    )
      continue;
    const last = messages.at(-1);
    if (turn.saidBy === 'browser')
      // Anyone can make their own browser claim this. As words of the assistant the LLM would
      // stand by them, so it gets them with no more weight than what the user says.
      messages.push(note('The page had you say', turn.text));
    else if (turn.saidBy === 'server' && !last)
      // LLM services refuse a conversation that begins with the assistant.
      messages.push(note('You said', turn.text));
    else if (
      turn.role === 'assistant' &&
      last?.role === 'assistant' &&
      (turn.saidBy ?? turns[index - 1]?.saidBy)
    )
      last.content += `\n${turn.text}`;
    else messages.push({ role: turn.role, content: turn.text });
  }
  return messages;
}

interface ProviderRequest {
  model: string;
  isStreaming: boolean;
  markers: MarkerParts[];
  /** What the user said, turn by turn. */
  spoken: string[];
}

function readRequest(body: unknown): ProviderRequest | null {
  if (!isRecord(body) || !Array.isArray(body.messages)) return null;
  const contents = (role: string): string[] =>
    (body.messages as unknown[])
      .filter(isRecord)
      .filter((message) => message.role === role)
      .map((message) => message.content)
      .filter((content) => typeof content === 'string');
  const markers = new Map(
    contents('system')
      .flatMap(findAllMarkers)
      .map((marker) => [marker.join('.'), marker]),
  );
  return {
    model: typeof body.model === 'string' ? body.model : 'ixylor-persona-brain',
    isStreaming: body.stream === true,
    markers: [...markers.values()],
    spoken: contents('user'),
  };
}

/**
 * Answer a provider's request with the application's brain.
 *
 * It must carry exactly one marker that names the live attempt; anything else gets an empty reply
 * before anything is read or stored. In push to talk only a turn the browser committed reaches the
 * brain, and every other request gets silence.
 */
export async function handleBrain(
  body: unknown,
  gone: AbortSignal,
  services: BrainServices,
): Promise<Response> {
  const request = readRequest(body);
  if (!request) return json({ error: 'invalid_request' }, 400);
  const { logger } = services;
  const { markers } = request;
  const [marker] = markers;
  if (!marker) {
    logEvent(logger, 'warn', 'brain.marker_missing');
    return errorCompletion(request, 'session_not_found');
  }
  const [sessionId, key] = marker;
  if (markers.length > 1) {
    const isOneSession = markers.every(([id]) => id === sessionId);
    logEvent(logger, 'warn', 'brain.rejected_ambiguous', {
      session_id: isOneSession ? sessionId : null,
    });
    return emptyCompletion(request);
  }
  const admitted = await services.hold(sessionId, () => admit(request, sessionId, key, services));
  if (admitted instanceof Response) return admitted;
  return request.isStreaming
    ? streamed(admitted, request.model, gone, services)
    : await collected(admitted, request.model, gone, services);
}

/** Find or start the reply for a request, or answer it without one. Runs under the lock. */
async function admit(
  request: ProviderRequest,
  sessionId: string,
  key: string | null,
  services: BrainServices,
): Promise<Generation | Response> {
  const { store, runs, logger, hooks, onTranscript } = services;
  const session = await store.get(sessionId);
  if (!session) {
    logEvent(logger, 'warn', 'brain.session_unknown');
    return errorCompletion(request, 'session_not_found');
  }
  if (session.status === 'ended') return json({ error: 'session_ended' }, 410);
  const provider = admittedProvider(session, key);
  const about = {
    session_id: sessionId,
    provider: provider ?? session.provider,
    attempt: session.attempts.length,
  };
  if (!provider) {
    logEvent(logger, 'info', 'brain.rejected_stale', about);
    return emptyCompletion(request);
  }
  if (brainModeOf(session.persona, provider) === 'provider')
    return json({ error: 'provider_brain' }, 403);
  // The complaint is Anam's text, never something the user said.
  const isAnam = provider === 'anam';
  const isComplaint = isAnam && (request.spoken.at(-1)?.startsWith(ANAM_COMPLAINT) ?? false);
  const spoken = isComplaint
    ? request.spoken.filter((text) => !text.startsWith(ANAM_COMPLAINT))
    : request.spoken;
  const raw = spoken.at(-1);
  if (raw === undefined) return json({ error: 'missing_user_turn' }, 400);
  // Only Tavus puts perception blocks into user text. They go before any cut: half a block would
  // pass for something the user said.
  const heard = provider === 'tavus' ? cutPerception(raw) : raw.trim();
  const userText = firstCharacters(stripNoise(heard) || heard, MAX_USER_TEXT);
  if (!userText) return emptyCompletion(request); // only what the camera saw: nobody spoke

  const turn: NewTurn = { text: userText, turnId: null, isRepeated: false };
  let generation: Generation | null;
  if (session.inputMode === 'push_to_talk') {
    const found = await findTalkTurn(turn, session, heard, isComplaint, isAnam, services);
    if (found === 'overtaken') {
      // Keep what was said, but do not talk over what the user is saying now.
      const said = transcriptTurn({ role: 'user', text: userText, provider, source: 'brain' });
      await store.appendTurn(sessionId, said);
      dispatchTranscript(hooks, onTranscript, sessionId, said);
      return emptyCompletion(request);
    }
    if (found === 'suppressed') {
      logEvent(logger, 'info', 'ptt.suppressed', about);
      return emptyCompletion(request);
    }
    generation = found;
  } else generation = runs.inFlight(sessionId, userText) ?? runs.replay(sessionId, userText);

  if (generation) {
    logEvent(logger, 'info', 'brain.turn.retry_joined', {
      session_id: sessionId,
      provider: generation.provider,
      attempt: generation.attempt,
      generation_id: generation.context.generationId,
    });
    return generation;
  }
  return startTurn(turn, session, provider, key, raw, isComplaint, services);
}

/** A user turn that gets a reply of its own. */
interface NewTurn {
  text: string;
  /** Set when a push-to-talk commit admitted it. */
  turnId: string | null;
  /** True when the provider dropped the first request for it. */
  isRepeated: boolean;
}

/**
 * The commit gate of push to talk. A fresh commit always wins: it is a new hold, even with the
 * same words, and retires older replies. Without one, a provider's retry may join the reply to a
 * committed turn. Anything else is noise. Returns `null` for a turn that needs a new reply.
 */
async function findTalkTurn(
  turn: NewTurn,
  session: Session,
  heard: string,
  isComplaint: boolean,
  isAnam: boolean,
  services: BrainServices,
): Promise<Generation | null | 'suppressed' | 'overtaken'> {
  const { runs } = services;
  const { id } = session;
  const asked = turn.text;
  const belongs = (reply: Generation): boolean =>
    reply.userText === asked || (isAnam && runs.belongs(asked, reply, isComplaint));
  // The browser committed the exact text it sent, which may still hold noise marks.
  turn.turnId = await services.consumeCommit(id, pttTextHash(heard));
  if (turn.turnId === null) {
    // A provider may drop a committed request and ask again, for example when its own end-of-turn
    // detection and the SDK's message both start one. The user is still owed the reply.
    const dropped = runs.takeDropped(id, belongs);
    if (dropped?.complete) return dropped; // say it again, do not make it up again
    if (!dropped) {
      const running = runs.inFlight(id, asked);
      // Anam speaks only the answer to its newest request. Its complaint, its late transcript of
      // the same words or the last sound before the button came up replaces the committed turn
      // there, and silence would silence that turn's reply: give them all the same one.
      const reply = isAnam ? runs.committed(id) : null;
      if (reply && runs.belongs(asked, reply, isComplaint)) return reply;
      return running?.committed ? running : 'suppressed';
    }
    turn.turnId = dropped.turnId;
    turn.text = dropped.userText;
    turn.isRepeated = true;
  }
  await runs.supersede(id);
  const isOvertaken = !turn.isRepeated && turn.turnId !== null && runs.isOvertaken(id, turn.turnId);
  return isOvertaken ? 'overtaken' : null;
}

/** Store a new user turn and prepare its reply. The brain starts once somebody listens. */
async function startTurn(
  turn: NewTurn,
  session: Session,
  provider: ProviderName,
  key: string | null,
  raw: string,
  isComplaint: boolean,
  services: BrainServices,
): Promise<Generation | Response> {
  const { store, runs, hooks, onTranscript, logger } = services;
  const sessionId = session.id;
  const isCommitted = session.inputMode === 'push_to_talk';
  if (!isCommitted) await runs.supersedeHandsFree(sessionId);
  const previous = session.history.findLast(
    (item) => item.role === 'user' && item.source === 'brain',
  );
  // A fresh commit is a new turn by definition, never a provider's retry.
  const isRetry =
    turn.isRepeated ||
    (!isCommitted &&
      previous?.text === turn.text &&
      (isComplaint || Date.now() - previous.ts.getTime() <= RETRY_WINDOW_MS));
  if (!isRetry) {
    const isNotice = provider === 'anam' && isSilenceNotice(turn.text);
    const said = transcriptTurn({
      role: 'user',
      text: turn.text,
      provider,
      source: 'brain',
      saidBy: isNotice ? 'provider' : null,
    });
    await store.appendTurn(sessionId, said);
    // Sent now: what the user said is final, whatever happens to the reply.
    if (!isNotice) dispatchTranscript(hooks, onTranscript, sessionId, said);
  }
  // A store may return copies: read again, so the new turn is included.
  const current = await store.get(sessionId);
  if (!current) return json({ error: 'session_not_found' }, 404);
  const { persona } = current;
  const metadata = without({ ...current.metadata, ...persona.metadata }, 'auth');
  const generation = new Generation(services, {
    context: {
      // Every brain reads its instructions here, so this one place covers them all.
      persona: { ...persona, prompt: withLanguage(persona, persona.prompt) },
      sessionId,
      messages: brainHistory(current.history, isRetry),
      metadata,
      provider,
      auth: current.auth === null ? null : Object.freeze(detached(current.auth)),
      perception:
        provider === 'tavus' && persona.input.perceptionToBrain ? perceptionBlocks(raw) : null,
      brainOrder: persona.brain.order,
      brainExhaustedLine: persona.brain.exhaustedLine,
    },
    userText: turn.text,
    attempt: current.attempts.length,
    attemptKey: key,
    created: runs.now(),
  });
  generation.committed = isCommitted;
  generation.turnId = turn.turnId;
  runs.register(generation);
  logEvent(logger, 'debug', 'brain.turn.started', {
    session_id: sessionId,
    provider: generation.provider,
    attempt: generation.attempt,
    generation_id: generation.context.generationId,
  });
  return generation;
}

/** A piece of an answer to one request. */
type Part = { kind: 'text'; text: string } | { kind: 'start' | 'keepalive' | 'stop' | 'done' };

/** Listen to a reply for one request, until it ends or the provider goes away. */
async function* listen(
  reply: Generation,
  gone: AbortSignal,
  services: BrainServices,
): AsyncGenerator<Part, void> {
  const { runs, keepaliveMs } = services;
  reply.subscribers += 1;
  let index = 0;
  let isAnswered = false;
  try {
    yield { kind: 'start' };
    for (;;) {
      const { changed } = reply;
      const piece = reply.chunks[index];
      if (piece !== undefined) {
        index += 1;
        yield { kind: 'text', text: piece };
        continue;
      }
      if (reply.done || reply.answerClosed) break;
      if (gone.aborted) return;
      reply.ensureStarted(runs.finished);
      reply.requestMore();
      if (!(await settledWithin(abortable(changed, gone), keepaliveMs)))
        yield { kind: 'keepalive' };
    }
    yield { kind: 'stop' };
    isAnswered = true;
    yield { kind: 'done' };
  } finally {
    reply.subscribers -= 1;
    if (!isAnswered && reply.subscribers === 0) await abandon(reply, runs);
  }
}

/** Nobody listens to a reply any more. */
async function abandon(reply: Generation, runs: BrainRuns): Promise<void> {
  runs.dropped(reply);
  if (!reply.started) {
    runs.discard(reply);
    return;
  }
  if (!reply.complete) reply.cancel();
  await reply.waitFinished(FINALIZE_TIMEOUT_MS);
}

function chunkFrame(
  id: string,
  model: string,
  delta: Record<string, string>,
  finishReason: string | null = null,
): string {
  const chunk = {
    id,
    object: 'chat.completion.chunk',
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  return `data: ${JSON.stringify(chunk)}\n\n`;
}

const DONE_FRAME = 'data: [DONE]\n\n';

function frame(id: string, model: string, part: Part): string {
  switch (part.kind) {
    case 'start':
      return chunkFrame(id, model, { role: 'assistant' });
    case 'text':
      return chunkFrame(id, model, { content: part.text });
    case 'keepalive':
      return ': keepalive\n\n';
    case 'stop':
      return chunkFrame(id, model, {}, 'stop');
    case 'done':
      return DONE_FRAME;
  }
}

function newCompletionId(): string {
  return `chatcmpl-${randomUUID().replaceAll('-', '')}`;
}

function eventStream(body: BodyInit, status = 200): Response {
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      // Compression or caching on the way would hold words back.
      'cache-control': 'no-cache, no-transform',
    },
  });
}

/** Keep Node's request signal alive until the answer stream settles. */
export function retainBrainRequest(answer: Response, request: Request): Response {
  if (!answer.body) return answer;
  const reader = answer.body.getReader();
  const retained = new Set([request]);
  const release = (): void => {
    retained.clear();
  };
  void reader.closed.then(release, release);
  return new Response(
    new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          const next = await reader.read();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        },
        cancel: (reason: unknown) => reader.cancel(reason),
      },
      { highWaterMark: 0 },
    ),
    answer,
  );
}

function streamed(
  reply: Generation,
  model: string,
  gone: AbortSignal,
  services: BrainServices,
): Response {
  const id = newCompletionId();
  const closed = new AbortController();
  const signal = AbortSignal.any([gone, closed.signal]);
  const parts = listen(reply, signal, services);
  const encoder = new TextEncoder();
  // Also ends a stream that waits because the provider stopped reading.
  signal.addEventListener('abort', () => void parts.return().catch(() => undefined), {
    once: true,
  });
  return eventStream(
    new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          const next = await parts.next();
          if (next.done) controller.close();
          else controller.enqueue(encoder.encode(frame(id, model, next.value)));
        },
        async cancel() {
          closed.abort();
          await parts.return();
        },
      },
      { highWaterMark: 0 },
    ),
  );
}

function completion(id: string, model: string, content: string): Response {
  return json({
    id,
    object: 'chat.completion',
    model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  });
}

async function collected(
  reply: Generation,
  model: string,
  gone: AbortSignal,
  services: BrainServices,
): Promise<Response> {
  let content = '';
  for await (const part of listen(reply, gone, services))
    if (part.kind === 'text') content += part.text;
  return completion(newCompletionId(), model, content);
}

/** A valid reply that says nothing: the avatar stays silent and nothing is stored. */
function emptyCompletion({ model, isStreaming }: ProviderRequest): Response {
  const id = newCompletionId();
  if (!isStreaming) return completion(id, model, '');
  const parts: Part[] = [{ kind: 'start' }, { kind: 'stop' }, { kind: 'done' }];
  return eventStream(parts.map((part) => frame(id, model, part)).join(''));
}

function errorCompletion({ isStreaming }: ProviderRequest, code: string): Response {
  if (!isStreaming) return json({ error: code }, 404);
  const error = `data: ${JSON.stringify({ error: { code, message: code } })}\n\n`;
  return eventStream(error + DONE_FRAME, 404);
}
