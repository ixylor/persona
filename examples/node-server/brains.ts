/** Local demo brain, used when PERSONA_BRAIN_ORDER is not set. */
import { setTimeout as sleep } from 'node:timers/promises';
import type { BrainContext, BrainFunction } from '@ixylor/persona-server';

/** Speaks a long answer on purpose, so that you can interrupt it. */
export async function* demoBrain(ctx: BrainContext): AsyncGenerator<string, void> {
  const last = ctx.messages.findLast(({ role }) => role === 'user')?.content ?? 'hello';
  const reply =
    `You said: "${last}". Thanks for sharing that with me. ` +
    'I am taking a moment to think through what you said and answer in a clear, ' +
    'friendly way. This demo speaks slowly on purpose, one word at a time, so you ' +
    'can try the Interrupt button while I am still speaking. You can also switch ' +
    'providers or simulate a failure and watch the same conversation continue. ' +
    'I hope this gives you a useful way to test the room controls.';
  for (const word of reply.split(' ')) {
    if (ctx.cancelled) return;
    yield `${word} `;
    await sleep(40);
  }
}

/** Choose the local brain. Built-in models are configured by `PersonaServer.fromEnv`. */
export function getBrain(name: string): BrainFunction {
  if (name === 'demo') return demoBrain;
  throw new Error(`Unknown PERSONA_BRAIN: ${name}`);
}
