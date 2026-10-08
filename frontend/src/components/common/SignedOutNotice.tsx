/**
 * Shown in an editor whose browser was signed out while it held unsaved
 * changes. The page has stayed where it is; signing in again in another tab
 * shares the session with this one, so Save then works.
 */
import { Trans, useTranslation } from 'react-i18next';

export default function SignedOutNotice() {
  const { t } = useTranslation('common');
  return (
    <div role="alert" className="mb-4 bg-danger/10 border border-danger/30 rounded-lg p-4">
      <p className="text-sm text-danger font-medium">{t('signedOut.title')}</p>
      <p className="text-sm text-ink mt-1">
        <Trans
          t={t}
          i18nKey="signedOut.body"
          components={{ signIn: <a href="/auth/login" target="_blank" rel="noopener noreferrer" className="font-medium underline" /> }}
        />
      </p>
    </div>
  );
}
