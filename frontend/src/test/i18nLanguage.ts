import { afterAll, beforeAll } from 'vitest';
import i18n from 'i18next';

/**
 * Render this test file's components in English. The suite's default UI
 * language is Italian (see setup.ts); tests that assert upstream's English
 * copy call this once at the top of the file.
 */
export function renderInEnglish(): void {
  beforeAll(async () => {
    await i18n.changeLanguage('en');
  });
  afterAll(async () => {
    await i18n.changeLanguage('it');
  });
}
