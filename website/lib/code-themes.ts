import type { ThemeRegistrationRaw } from 'shiki';

interface Tones {
  text: string;
  comment: string;
  keyword: string;
  string: string;
  callable: string;
  value: string;
}

/** Build a small TextMate theme from the site's own colours. Plain JSON, so it can be a loader option. */
function theme(name: string, type: 'light' | 'dark', tones: Tones): ThemeRegistrationRaw {
  const rule = (scope: string[], foreground: string, fontStyle = '') => ({
    scope,
    settings: { foreground, fontStyle },
  });
  const settings = [
    { settings: { foreground: tones.text } },
    rule(['comment', 'punctuation.definition.comment'], tones.comment),
    rule(
      ['keyword', 'storage', 'keyword.operator.logical', 'variable.language', 'constant.language'],
      tones.keyword,
    ),
    rule(
      ['keyword.operator', 'punctuation', 'meta.brace', 'keyword.operator.assignment'],
      tones.text,
    ),
    rule(['string', 'punctuation.definition.string', 'string.unquoted.plain'], tones.string),
    rule(
      [
        'entity.name.function',
        'support.function',
        'meta.function-call.generic',
        'entity.name.type',
        'entity.name.class',
        'support.class',
        'entity.name.tag',
      ],
      tones.callable,
    ),
    rule(
      [
        'constant.numeric',
        'entity.name.tag.yaml',
        'variable.other.env',
        'support.type.property-name',
      ],
      tones.value,
    ),
    rule(['entity.other.attribute-name', 'variable.parameter.function-call'], tones.value),
  ];
  return {
    name,
    type,
    colors: { 'editor.foreground': tones.text, 'editor.background': '#00000000' },
    settings,
  };
}

/** Code colours on light and dark surfaces. Every tone passes AA on its code background. */
export const codeThemes = {
  light: theme('persona-light', 'light', {
    text: '#17181c',
    comment: '#6b6e78',
    keyword: '#5f626b',
    string: '#2f4be0',
    callable: '#17181c',
    value: '#2f4be0',
  }),
  dark: theme('persona-dark', 'dark', {
    text: '#ededf0',
    comment: '#9195a0',
    keyword: '#a2a5ae',
    string: '#a5b2ff',
    callable: '#ededf0',
    value: '#a5b2ff',
  }),
};
