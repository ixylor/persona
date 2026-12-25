'use client';

import { useState } from 'react';
import { ChoiceRow } from '@/components/choice-row';

const languages = [
  { name: 'Spanish', code: 'es', greeting: '¡Hola! ¿Qué te gustaría practicar?' },
  { name: 'French', code: 'fr', greeting: 'Bonjour ! Qu’aimeriez-vous travailler ?' },
  { name: 'German', code: 'de', greeting: 'Hallo! Was möchtest du üben?' },
  { name: 'Japanese', code: 'ja', greeting: 'こんにちは！何を練習しますか？' },
  { name: 'Hindi', code: 'hi', greeting: 'नमस्ते! आप क्या अभ्यास करना चाहेंगे?' },
] as const;

/** Choose a language and see the one setting it takes, and the greeting in that language. */
export function LanguageDemo() {
  const [active, setActive] = useState(0);
  const language = languages[active];
  return (
    <div className="grid items-center gap-x-16 gap-y-8 border-t pt-12 lg:grid-cols-2">
      <div>
        <h3 className="title-3">One setting for the language</h3>
        <p className="mt-2 text-muted-foreground">
          It holds in every turn, also after a change of provider or LLM. A built-in LLM translates
          your greeting.
        </p>
        <ChoiceRow
          label="Language"
          options={languages.map((item) => item.name)}
          active={active}
          onChoose={setActive}
          className="mt-5"
        />
      </div>
      <div aria-live="polite">
        <code className="font-mono text-[0.95em]">language=&quot;{language.code}&quot;</code>
        <p
          lang={language.code}
          className="mt-3 min-h-[2.4em] font-display text-[clamp(1.5rem,1rem+1.8vw,2.2rem)] leading-[1.2] font-semibold tracking-tight"
        >
          {language.greeting}
        </p>
      </div>
    </div>
  );
}
