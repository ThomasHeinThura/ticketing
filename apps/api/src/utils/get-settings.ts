import { config } from "dotenv-mono";
import {
  agentLocalAuthMethods,
  configuredAgentSocialProviders,
  isEmailOtpSignInDisabledByEnvironment,
} from "../auth";
import { staffSelfRegistrationEnabled } from "../auth/staff-registration";
import {
  buildBrandingLogoUrl,
  findCurrentInstanceBrandingLogoId,
} from "../instance/branding/repository";
import { findInstanceTimezone } from "../instance/settings/repository";
import { isRuntimeSmtpConfigured } from "../notification-provider/runtime";

config();

async function getSettings() {
  const providers = configuredAgentSocialProviders();
  return {
    disableRegistration: !staffSelfRegistrationEnabled(),
    disablePasswordRegistration:
      process.env.DISABLE_PASSWORD_REGISTRATION === "true",
    // Off when the environment switches it off or God Mode turned staff email code off: the
    // staff sign-in page then shows the password form instead of an unmounted send-code form.
    disableEmailOtpSignIn:
      isEmailOtpSignInDisabledByEnvironment() ||
      !agentLocalAuthMethods().emailOtp,
    disableWorkspaceCreation: process.env.DISABLE_WORKSPACE_CREATION === "true",
    hasSmtp: await isRuntimeSmtpConfigured(),
    hasGithubSignIn: Boolean(providers.github),
    hasGoogleSignIn: Boolean(providers.google),
    hasDiscordSignIn: Boolean(providers.discord),
    hasCustomOAuth:
      Boolean(process.env.CUSTOM_OAUTH_CLIENT_ID) &&
      Boolean(process.env.CUSTOM_OAUTH_CLIENT_SECRET),
    disableLoginForm: process.env.DISABLE_LOGIN_FORM === "true",
    customOAuthAutoLogin: process.env.CUSTOM_OAUTH_AUTO_LOGIN === "true",
    customOAuthLogoutUrl: process.env.CUSTOM_OAUTH_LOGOUT_URL || null,
    brandingLogoUrl: buildBrandingLogoUrl(
      await findCurrentInstanceBrandingLogoId(),
    ),
    timezone: await findInstanceTimezone(),
  };
}

export default getSettings;
