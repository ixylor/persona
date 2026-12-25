/** Puts the fixed lines the avatar speaks into the language of the call. */
import { randomUUID } from 'node:crypto';
import { errorClass, withTimeout } from '../async';
import { EXHAUSTED_LINE, FallbackBrain } from '../brains/fallback';
import type { Brain } from '../brains/types';
import { languageLabel } from '../languages';
import { BrainContext, type Session } from '../models';
import { languageCode, usesSdkBrain } from '../persona';
import { dropOldest } from '../store';
import type { CallCore } from './core';

/** Longest a start waits for the translated lines. */
const TRANSLATION_MS = 4000;
const MAX_TRANSLATIONS = 256;

export class Translator {
  /** Lines by language and original text, so each is translated once. */
  private readonly known = new Map<string, string>();

  constructor(
    private readonly core: CallCore,
    private readonly brain: Brain | null,
  ) {}

  /**
   * Translate the greeting and the final line of a session's persona.
   *
   * Only a built-in LLM can do this: an application's own brain function expects a user turn and
   * may act on it. Without one, or when it fails, the lines are spoken as written.
   */
  async translateLines(session: Session): Promise<void> {
    const { persona } = session;
    if (persona.language === null || persona.languageInstruction === '') return;
    const { brain } = this;
    const chain = brain instanceof FallbackBrain ? brain : null;
    const models = chain?.modelsIn(persona.brain.order ?? chain.order) ?? [];
    if (!chain || models.length === 0) {
      if (persona.greeting) this.core.log('info', 'language.not_translated', session);
      return;
    }
    const line = persona.brain.exhaustedLine ?? chain.exhaustedLine;
    const isUnused =
      !usesSdkBrain(persona) || (line === EXHAUSTED_LINE && languageCode(persona) === 'en');
    const [greeting, exhaustedLine] = await Promise.all([
      this.translate(session, chain, models, persona.greeting ?? ''),
      this.translate(session, chain, models, isUnused ? '' : line),
    ]);
    if (greeting !== null) persona.greeting = greeting;
    if (exhaustedLine !== null) persona.brain.exhaustedLine = exhaustedLine;
  }

  /** The text in the persona's language, or `null` to keep it as it is. */
  private async translate(
    session: Session,
    chain: FallbackBrain,
    models: readonly string[],
    text: string,
  ): Promise<string | null> {
    const { persona } = session;
    if (persona.language === null || !text.trim()) return null;
    const key = JSON.stringify([persona.language, text]);
    const known = this.known.get(key);
    if (known !== undefined) {
      this.known.delete(key);
      this.known.set(key, known); // used just now
      return known;
    }
    const name = languageLabel(persona.language);
    const prompt =
      `Translate the user's message into ${name}. A voice avatar will say it to the person ` +
      'it is talking to. Reply with the translation only, as plain text. If the message is ' +
      `already in ${name}, repeat it exactly. Never answer the message.`;
    const stop = new AbortController();
    const context = new BrainContext({
      persona: { ...persona, prompt },
      sessionId: `translate-${randomUUID()}`,
      messages: [{ role: 'user', content: text }],
      metadata: {},
      provider: session.provider,
      signal: stop.signal,
      brainOrder: models,
      brainExhaustedLine: '',
    });
    const collect = async (): Promise<string> => {
      let translated = '';
      for await (const piece of chain.respond(context)) translated += piece;
      return translated.trim();
    };
    try {
      const translated = await withTimeout(collect(), TRANSLATION_MS);
      this.known.set(key, translated);
      dropOldest(this.known, MAX_TRANSLATIONS);
      return translated;
    } catch (error) {
      // The call starts whatever the LLM does.
      this.core.log('warn', 'language.translation_failed', session, {
        error_class: errorClass(error),
      });
      return null;
    } finally {
      stop.abort();
      chain.forget(context.sessionId);
    }
  }
}
