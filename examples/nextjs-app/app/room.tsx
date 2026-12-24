'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PersonaProvider, PersonaRoom, usePersonaSession } from '@ixylor/persona-react';
import type { PersonaClientOptions, SessionState, TranscriptEvent } from '@ixylor/persona';
import { activeFake, DemoAdapter } from './demo-adapter';

type Mode = 'fake' | 'real';
type Log = { at: number; text: string };

function Workspace({ mode, sessionId }: { mode: Mode; sessionId: string | null }) {
  const { session, state, provider, speaking, startedAt, end, switchProvider } =
    usePersonaSession();
  const [states, setStates] = useState<Log[]>([]);
  const [events, setEvents] = useState<Log[]>([]);
  const [now, setNow] = useState(Date.now());
  const started = useRef<number | null>(null);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(id);
  }, []);
  const stamp = useCallback(() => Date.now() - (started.current ?? Date.now()), []);
  const stateChange = useCallback(
    (value: SessionState) => {
      if (value === 'requesting_permissions') {
        started.current = Date.now();
        setStates([]);
        setEvents([]);
      }
      setStates((old) => [...old, { at: stamp(), text: value }]);
    },
    [stamp],
  );
  const log = useCallback(
    (text: string) => setEvents((old) => [...old, { at: stamp(), text }]),
    [stamp],
  );
  useEffect(() => {
    if (!session) return;
    // Push-to-talk latency: durations only, never the words.
    const offTurn = session.on('turn', (event) => {
      if (event.state !== 'committed' || !event.timing) return;
      console.info('[persona-demo] turn timing', { turn_id: event.turn_id, ...event.timing });
      log(
        `Turn ${event.turn_id}: release→commit ${event.timing.release_to_commit_ms} ms ` +
          `(commit round trip ${event.timing.commit_rtt_ms} ms)`,
      );
    });
    const offMetrics = session.on('metrics', (value) => {
      console.info('[persona-demo] turn metrics', value);
      log(
        `Turn ${value.turn_id}: release→speech signal ${value.release_to_first_audio_ms} ms (${value.source ?? 'unspecified'})`,
      );
    });
    const offEnd = session.on('end', (value) => {
      log(`Provider stop ${value.stop}`);
    });
    return () => {
      offTurn();
      offMetrics();
      offEnd();
    };
  }, [session, log]);
  const seconds = startedAt ? Math.floor((now - startedAt) / 1000) : 0;
  useEffect(() => {
    if (state !== 'live' && state !== 'failing_over' && state !== 'needs_user_gesture') return;
    if (seconds >= 300) void end();
  }, [state, seconds, end]);
  const onStartCapture = (event: React.MouseEvent) => {
    if (
      mode !== 'real' ||
      !(event.target instanceof HTMLButtonElement) ||
      !['Start', 'Start again', 'Retry'].includes(event.target.textContent)
    )
      return;
    if (
      !window.confirm(
        'REAL mode uses paid provider sessions. Start a session for up to 300 seconds?',
      )
    ) {
      event.stopPropagation();
      event.preventDefault();
    }
  };
  const firstLive = states.find((item) => item.text === 'live');
  return (
    <div className="layout">
      <div onClickCapture={onStartCapture}>
        <PersonaRoom
          persona="demo"
          camera="optional"
          onStateChange={stateChange}
          onFailover={(value) =>
            log(`Failover ${value.from} → ${value.to}: ${value.reason} (manual: ${value.manual})`)
          }
          onSpeaking={(value) => log(`${value.role} speaking: ${value.speaking}`)}
          onInterrupt={() => log('Interrupt clicked')}
          onError={(value) => log(`Error ${value.code}: ${value.message}`)}
          onTranscript={(value: TranscriptEvent) => {
            if (value.interrupted) log('Transcript interrupted');
          }}
        />
      </div>
      <aside className="panel" aria-label="Test panel">
        <h2>Test panel</h2>
        <p>
          <span className={`mode ${mode}`}>{mode.toUpperCase()}</span>{' '}
          {mode === 'real' && <strong>Costs money</strong>}
        </p>
        <p>
          Provider: <strong>{provider ?? '—'}</strong> · Session:{' '}
          <span data-testid="session-id">{sessionId ?? '—'}</span>
        </p>
        <p>
          State: <strong>{state}</strong> · Timer: {seconds}s · Auto-end in{' '}
          {Math.max(0, 300 - seconds)}s
        </p>
        <p>Time to live: {firstLive ? `${firstLive.at} ms` : '—'}</p>
        <h3>Actions</h3>
        <button
          type="button"
          disabled={!speaking}
          onClick={() => {
            session?.interrupt();
            log('Interrupt clicked');
          }}
        >
          Interrupt
        </button>
        <button
          type="button"
          disabled={state !== 'live'}
          onClick={() =>
            void switchProvider().catch((error: unknown) => log(`Switch error: ${String(error)}`))
          }
        >
          Switch provider
        </button>
        <button type="button" disabled={!session || state === 'ended'} onClick={() => void end()}>
          End session
        </button>
        {mode === 'fake' && (
          <>
            <button
              type="button"
              disabled={state !== 'live'}
              onClick={() => {
                activeFake.current?.echo('Hello from the test panel');
                log('Demo message sent');
              }}
            >
              Send demo message
            </button>
            <button
              type="button"
              disabled={state !== 'live'}
              onClick={() => {
                activeFake.current?.fail();
                log('Simulated provider failure');
              }}
            >
              Simulate provider failure
            </button>
          </>
        )}
        <h3>State timeline</h3>
        <ul aria-label="State timeline">
          {states.map((item, index) => (
            <li key={index}>
              +{item.at} ms — {item.text}
            </li>
          ))}
        </ul>
        <h3>Event log</h3>
        <ul aria-label="Event log">
          {events.map((item, index) => (
            <li key={index}>
              +{item.at} ms — {item.text}
            </li>
          ))}
        </ul>
      </aside>
    </div>
  );
}

export default function Demo() {
  const [mode, setMode] = useState<Mode | null>(null);
  const [configError, setConfigError] = useState(false);
  const [accessKey, setAccessKey] = useState('');
  const [sessionId, setSessionId] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    fetch('/persona-example/config')
      .then((response) => {
        if (!response.ok) throw new Error(`config ${response.status}`);
        return response.json();
      })
      .then((data: unknown) => {
        if (!active) return;
        // Fail closed: an unknown answer never turns into fake (or real) mode.
        if (
          typeof data === 'object' &&
          data !== null &&
          'mode' in data &&
          (data.mode === 'fake' || data.mode === 'real')
        )
          setMode(data.mode);
        else setConfigError(true);
      })
      .catch(() => {
        if (active) setConfigError(true);
      });
    return () => {
      active = false;
    };
  }, []);
  const clientOptions = useMemo<Partial<PersonaClientOptions>>(
    () => ({
      // The server checks both: it refuses a page that expects another mode, and real mode
      // needs the demo access key.
      headers: () => ({
        'X-Demo-Expected-Mode': mode ?? 'unknown',
        ...(mode === 'real' ? { 'X-Demo-Access-Key': accessKey } : {}),
      }),
      fetch: async (input, init) => {
        const response = await fetch(input, init);
        if (
          response.ok &&
          (typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url
          ).endsWith('/sessions') &&
          init?.method === 'POST'
        ) {
          const body: unknown = await response.clone().json();
          if (
            typeof body === 'object' &&
            body !== null &&
            'session_id' in body &&
            typeof body.session_id === 'string'
          )
            setSessionId(body.session_id);
        }
        return response;
      },
      ...(mode === 'fake'
        ? {
            adapterFactories: {
              anam: () => new DemoAdapter('anam'),
              tavus: () => new DemoAdapter('tavus'),
            },
          }
        : {}),
    }),
    [mode, accessKey],
  );
  return (
    <main data-theme="dark">
      <h1>Ixylor Persona</h1>
      <p className="intro">Try an avatar conversation, interrupt a reply, or switch providers.</p>
      {mode === 'real' && (
        <label className="access">
          Demo access key{' '}
          <input
            type="password"
            autoComplete="off"
            value={accessKey}
            onChange={(event) => setAccessKey(event.target.value)}
          />
        </label>
      )}
      {mode ? (
        <PersonaProvider clientOptions={clientOptions}>
          <Workspace mode={mode} sessionId={sessionId} />
        </PersonaProvider>
      ) : configError ? (
        <p role="alert">
          Could not load the server configuration. Start the example server and reload.
        </p>
      ) : (
        <p>Loading server configuration…</p>
      )}
    </main>
  );
}
