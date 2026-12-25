/** The `ixylor-persona` command. */
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { exportContracts } from '../contracts';
import { ConfigError } from '../errors';
import { ProviderError } from '../http';
import { killAll, listCalls, status } from './calls';
import { check } from './check';
import { loadEnvFile } from './env-file';
import { CliError, type Io } from './io';
import { setup } from './setup';

const HELP = `Usage: ixylor-persona [--env-file PATH] COMMAND [options]

Commands:
  setup             Register this deployment with Anam and Tavus
    --public-base-url URL    Public HTTPS address of your server (required)
    --prefix PATH            Mount path of the SDK (default: /persona)
    --personas PATH          Persona file or folder
    --dry-run                Print the requests and send none
    --wait-seconds N         Wait this long for your server (default: 60)
    --replace                Update what is registered already
  check             Check the deployment without starting a call
    --public-base-url URL    Default: PERSONA_PUBLIC_BASE_URL
    --prefix PATH            Mount path of the SDK (default: /persona)
    --brain                  Also ask your first LLM for a word
    --verify-brain-secret    Also check the configured secret against your server
  list              List this SDK's open calls
  status            Count this SDK's open calls
  kill-all          End this SDK's open calls; asks first
    --yes                    Do not ask
  export-contracts DIRECTORY Write the JSON schemas

Environment variables are read from .env in the current folder, or from --env-file.`;

const text = { type: 'string' } as const;
const flag = { type: 'boolean' } as const;

const COMMANDS: Readonly<Record<string, NonNullable<ParseArgsConfig['options']>>> = {
  setup: {
    personas: text,
    'public-base-url': text,
    prefix: text,
    'dry-run': flag,
    'wait-seconds': text,
    replace: flag,
  },
  check: { 'public-base-url': text, prefix: text, brain: flag, 'verify-brain-secret': flag },
  list: {},
  status: {},
  'kill-all': { yes: flag },
  'export-contracts': {},
};
const COMMON = { 'env-file': text, help: { type: 'boolean', short: 'h' } } as const;

interface Arguments {
  command: string;
  positionals: string[];
  values: Record<string, unknown>;
}

function usageError(message: string): CliError {
  return new CliError(`ixylor-persona: ${message}\nRun "ixylor-persona --help" for help.`, 2);
}

function readArguments(argv: string[]): Arguments {
  const parse = (options: NonNullable<ParseArgsConfig['options']>, strict: boolean): Arguments => {
    const { positionals, values } = parseArgs({
      args: argv,
      options: { ...options, ...COMMON },
      allowPositionals: true,
      strict,
    });
    const [command = '', ...rest] = positionals;
    return { command, positionals: rest, values };
  };
  // Read loosely first: the options depend on the command, which may come after --env-file.
  const everyOption = Object.fromEntries(Object.values(COMMANDS).flatMap(Object.entries));
  const { command, values } = parse(everyOption, false);
  if (values.help) return { command: 'help', positionals: [], values };
  if (!command) throw usageError('a command is required');
  const options = COMMANDS[command];
  if (!options || !Object.hasOwn(COMMANDS, command))
    throw usageError(`unknown command '${command}'`);
  try {
    return parse(options, true);
  } catch (error) {
    throw usageError((error as Error).message);
  }
}

function loadEnvironment(io: Io, path: string | undefined): void {
  try {
    loadEnvFile(path ?? '.env', io.env);
  } catch (error) {
    const isMissing = (error as NodeJS.ErrnoException).code === 'ENOENT';
    if (isMissing && path === undefined) return;
    throw usageError((error as Error).message);
  }
}

async function execute(io: Io, { command, positionals, values }: Arguments): Promise<number> {
  const option = (name: string): string | undefined => values[name] as string | undefined;
  const isSet = (name: string): boolean => values[name] === true;
  const [directory, ...others] = positionals;
  if (others.length || (directory !== undefined && command !== 'export-contracts'))
    throw usageError(`unexpected argument '${others[0] ?? directory ?? ''}'`);
  switch (command) {
    case 'setup': {
      const publicBaseUrl = option('public-base-url');
      if (publicBaseUrl === undefined) throw usageError('setup needs --public-base-url');
      await setup(io, {
        publicBaseUrl,
        personas: option('personas'),
        prefix: option('prefix') ?? '/persona',
        dryRun: isSet('dry-run'),
        waitSeconds: Number(option('wait-seconds') ?? 60),
        replace: isSet('replace'),
      });
      return 0;
    }
    case 'check':
      return check(io, {
        publicBaseUrl: option('public-base-url'),
        prefix: option('prefix') ?? '/persona',
        brain: isSet('brain'),
        verifyBrainSecret: isSet('verify-brain-secret'),
      });
    case 'list':
      return listCalls(io);
    case 'status':
      return status(io);
    case 'kill-all':
      return killAll(io, isSet('yes'));
    default:
      if (directory === undefined) throw usageError('export-contracts needs a directory');
      exportContracts(directory);
      return 0;
  }
}

/** Run a command and return its exit code. */
export async function main(argv: string[], io: Io): Promise<number> {
  try {
    const given = readArguments(argv);
    if (given.command === 'help') {
      io.out(HELP);
      return 0;
    }
    loadEnvironment(io, given.values['env-file'] as string | undefined);
    return await execute(io, given);
  } catch (error) {
    if (error instanceof CliError) {
      io.err(error.message);
      return error.exitCode;
    }
    if (error instanceof ProviderError || error instanceof ConfigError) {
      io.err(error.message);
      return 2;
    }
    throw error;
  }
}
