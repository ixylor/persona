'use client';

import { useSyncExternalStore } from 'react';

/** The languages the server SDK exists in. */
export type ServerLanguage = 'python' | 'node';

const KEY = 'server-language';
const CHANGED = 'server-language-changed';

/** Runs before the page is painted, so that the reader's choice shows without a flicker. */
export const languageScript = `try{if(localStorage.getItem('${KEY}')==='node')document.documentElement.dataset.server='node'}catch{}`;

function current(): ServerLanguage {
  return document.documentElement.dataset.server === 'node' ? 'node' : 'python';
}

function subscribe(onChange: () => void) {
  window.addEventListener(CHANGED, onChange);
  return () => {
    window.removeEventListener(CHANGED, onChange);
  };
}

/** Show the examples of one language on every page, now and on the next visit. */
export function chooseServerLanguage(language: ServerLanguage): void {
  document.documentElement.dataset.server = language;
  try {
    localStorage.setItem(KEY, language);
  } catch {
    // Without storage the choice lasts until the page is left.
  }
  window.dispatchEvent(new Event(CHANGED));
}

/** The language the reader chose; Python during server rendering. */
export function useServerLanguage(): ServerLanguage {
  return useSyncExternalStore(subscribe, current, () => 'python');
}
