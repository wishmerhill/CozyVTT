// Extend Vitest's expect with jest-dom matchers (toBeInTheDocument, etc.)
import '@testing-library/jest-dom';
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import character from '../../public/locales/it/character.json';
import common from '../../public/locales/it/common.json';
import campaign from '../../public/locales/it/campaign.json';
import gameSystems from '../../public/locales/it/game-systems.json';
import auth from '../../public/locales/it/auth.json';
import admin from '../../public/locales/it/admin.json';
import errors from '../../public/locales/it/errors.json';
import validation from '../../public/locales/it/validation.json';
import setup from '../../public/locales/it/setup.json';
import assets from '../../public/locales/it/assets.json';
import characterEn from '../../public/locales/en/character.json';
import commonEn from '../../public/locales/en/common.json';
import campaignEn from '../../public/locales/en/campaign.json';
import gamesystemsEn from '../../public/locales/en/game-systems.json';
import authEn from '../../public/locales/en/auth.json';
import adminEn from '../../public/locales/en/admin.json';
import errorsEn from '../../public/locales/en/errors.json';
import validationEn from '../../public/locales/en/validation.json';
import setupEn from '../../public/locales/en/setup.json';
import assetsEn from '../../public/locales/en/assets.json';

// Initialize i18n for all tests. Italian is the default; English is loaded
// too, so a test written against the English UI can switch with
// `renderInEnglish()` from ./i18nLanguage.
i18n.use(initReactI18next).init({
  lng: 'it',
  fallbackLng: 'it',
  resources: {
    it: {
      character,
      common,
      campaign,
      'game-systems': gameSystems,
      auth,
      admin,
      errors,
      validation,
      setup,
      assets,
    },
    en: {
      'character': characterEn,
      'common': commonEn,
      'campaign': campaignEn,
      'game-systems': gamesystemsEn,
      'auth': authEn,
      'admin': adminEn,
      'errors': errorsEn,
      'validation': validationEn,
      'setup': setupEn,
      'assets': assetsEn,
    },
  },
  interpolation: {
    escapeValue: false,
  },
});