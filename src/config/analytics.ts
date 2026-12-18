import type { Locale } from "../i18n/translations";
import { localePrivacyPath } from "../i18n/translations";

/**
 * Analytics configuration. The single place the Google Analytics 4 ID lives.
 *
 * The measurement ID is public: it ships in the page source of every site that
 * uses GA, so it is safe to commit. Setting it to an empty string removes the
 * consent banner, the cookie settings link and all analytics code from the
 * build.
 */
export const GA_MEASUREMENT_ID: string = "G-GJG1CC9MED";

/**
 * Privacy / cookie policy page, per locale. An empty string for a locale
 * makes the consent banner render no "Learn more" link in that locale, so
 * there is never a dead link.
 */
export const PRIVACY_POLICY_URL: Record<Locale, string> = {
  en: localePrivacyPath("en"),
  es: localePrivacyPath("es"),
};
