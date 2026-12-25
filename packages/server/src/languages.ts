/** Conversation languages: names for the LLM and the codes each provider documents. */

const NAMES = {
  af: 'Afrikaans',
  ar: 'Arabic',
  az: 'Azerbaijani',
  be: 'Belarusian',
  bg: 'Bulgarian',
  bn: 'Bengali',
  bs: 'Bosnian',
  ca: 'Catalan',
  cs: 'Czech',
  cy: 'Welsh',
  da: 'Danish',
  de: 'German',
  el: 'Greek',
  en: 'English',
  es: 'Spanish',
  et: 'Estonian',
  fa: 'Persian',
  fi: 'Finnish',
  fr: 'French',
  gl: 'Galician',
  gu: 'Gujarati',
  ha: 'Hausa',
  he: 'Hebrew',
  hi: 'Hindi',
  hr: 'Croatian',
  hu: 'Hungarian',
  hy: 'Armenian',
  id: 'Indonesian',
  is: 'Icelandic',
  it: 'Italian',
  ja: 'Japanese',
  ka: 'Georgian',
  kk: 'Kazakh',
  kn: 'Kannada',
  ko: 'Korean',
  ln: 'Lingala',
  lt: 'Lithuanian',
  lv: 'Latvian',
  mi: 'Maori',
  mk: 'Macedonian',
  ml: 'Malayalam',
  mr: 'Marathi',
  ms: 'Malay',
  mt: 'Maltese',
  ne: 'Nepali',
  nl: 'Dutch',
  no: 'Norwegian',
  oc: 'Occitan',
  pa: 'Punjabi',
  pl: 'Polish',
  pt: 'Portuguese',
  ro: 'Romanian',
  ru: 'Russian',
  sk: 'Slovak',
  sl: 'Slovenian',
  sr: 'Serbian',
  sv: 'Swedish',
  sw: 'Swahili',
  ta: 'Tamil',
  te: 'Telugu',
  tg: 'Tajik',
  th: 'Thai',
  tl: 'Tagalog',
  tr: 'Turkish',
  uk: 'Ukrainian',
  ur: 'Urdu',
  vi: 'Vietnamese',
  yue: 'Cantonese',
  zh: 'Chinese',
} as const;

const LANGUAGES: ReadonlyMap<string, string> = new Map(Object.entries(NAMES));

function allExcept(...left: (keyof typeof NAMES)[]): ReadonlySet<string> {
  const out = new Set<string>(left);
  return new Set([...LANGUAGES.keys()].filter((code) => !out.has(code)));
}

// Each provider's documented list, written as what it leaves out.
/** https://anam.ai/docs/personas/voices/multilingual */
export const ANAM_LANGUAGES = allExcept('ka', 'ml', 'pa');
/** https://docs.tavus.io/sections/conversational-video-interface/language-support */
// prettier-ignore
export const TAVUS_LANGUAGES = allExcept(
  'af', 'az', 'be', 'bs', 'ca', 'cy', 'et', 'fa', 'gl', 'ha', 'hy', 'is', 'kk',
  'ln', 'lt', 'lv', 'mi', 'mk', 'mt', 'ne', 'oc', 'sl', 'sr', 'sw', 'tg', 'yue',
);

const TAG = /^([a-z]{2,3})(-[a-z]{4})?(-(?:[a-z]{2}|[0-9]{3}))?$/;

/** Return a known language tag in its usual spelling, such as `es` or `pt-BR`. */
export function normalizeLanguage(value: string): string {
  const given = value.trim().toLowerCase();
  for (const [code, name] of LANGUAGES)
    if (given === name.toLowerCase())
      throw new Error(`language: use the code "${code}" for ${name}`);
  const match = TAG.exec(given);
  if (!match) throw new Error('language: expected a language code such as "es" or "pt-BR"');
  const [, code = '', script = '', region = ''] = match;
  if (!LANGUAGES.has(code))
    throw new Error(
      `language: unknown language "${code}"; use one of ${[...LANGUAGES.keys()].join(', ')}`,
    );
  const titled = script && `-${script.charAt(1).toUpperCase()}${script.slice(2)}`;
  return code + titled + region.toUpperCase();
}

/** The code without script and region: the only form both providers accept. */
export function baseLanguage(tag: string): string {
  return tag.split('-', 1)[0] ?? tag;
}

/** Name a language for an LLM, for example `Portuguese (pt-BR)`. */
export function languageLabel(tag: string): string {
  const code = baseLanguage(tag);
  const name = LANGUAGES.get(code) ?? code;
  return tag === code ? name : `${name} (${tag})`;
}
