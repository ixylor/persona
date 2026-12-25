import { EventLine } from '@/components/event-line';
import { highlight } from '@/lib/highlight';

/** Events of one call, in the order they could come. `tone` is the colour of the dot. */
const events = [
  {
    name: 'started',
    tone: 'plain',
    title: 'The call is being set up',
    body: 'The server gave the browser its access. Video may still be connecting.',
    code: 'print(session_id)',
  },
  {
    name: 'live',
    tone: 'plain',
    title: 'The avatar is on screen',
    body: 'Comes once in each call.',
    code: 'print(event.provider)  # "anam"',
  },
  {
    name: 'network_lost',
    tone: 'trouble',
    title: 'The user’s connection dropped',
    body: 'The server stops the provider, so it does not go on billing, and holds the call for 60 seconds.',
    code: 'print(event.ends_in_seconds)',
  },
  {
    name: 'network_back',
    tone: 'plain',
    title: 'The user is back',
    body: 'The browser is in touch again. It rejoins the same provider with the same history.',
    code: 'print("back in the call")',
  },
  {
    name: 'failover',
    tone: 'change',
    title: 'The call got a new connection',
    body: 'It rejoined, or it moved to the next provider. The reason says which.',
    code: 'print(event.from_provider, event.provider, event.reason)',
  },
  {
    name: 'idle',
    tone: 'trouble',
    title: 'Nobody has spoken for a while',
    body: 'Off until you turn it on. Ask if the user is still there, or let the call end.',
    code: 'await server.say(session_id, "Are you still there?")',
  },
  {
    name: 'active',
    tone: 'plain',
    title: 'Somebody spoke again',
    body: 'The clock for silence starts anew.',
    code: 'print("still here")',
  },
  {
    name: 'ending_soon',
    tone: 'change',
    title: 'The time limit is near',
    body: 'Off until you choose how many seconds ahead you want to hear it.',
    code: 'await server.say(session_id, "We have one minute left.")',
  },
  {
    name: 'ended',
    tone: 'plain',
    title: 'The call is over',
    body: 'You get the reason, the time it was live and the providers it used. Every finished turn has reached you before this.',
    code: 'print(event.reason, event.seconds, event.providers)',
  },
] as const;

/** One call as a line of events, with the code that hears each one. Sits on the cobalt field. */
export async function CallEvents() {
  const items = await Promise.all(
    events.map(async ({ code, ...event }) => ({
      ...event,
      html: await highlight(
        `async def on_session_event(session_id, event):\n    if event == "${event.name}":\n        ${code}`,
        'python',
      ),
    })),
  );
  return <EventLine events={items} />;
}
