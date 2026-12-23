"use client";

import { usePathname } from "next/navigation";
import { AuthProvider, useAuth } from "@/lib/auth-context";
import { AppShell } from "@/components/AppShell";
import { TutorialProvider } from "@/components/tutorial/TutorialProvider";
import { AppVersionConsole } from "@/components/AppVersionConsole";
import { ServiceWorkerRegister } from "@/components/ServiceWorkerRegister";
import { AIAssistantWidget } from "@/components/AIAssistantWidget";
import { LocaleProvider, useLocaleContext } from "@/i18n/locale-context";
import { LocaleHtmlLang } from "@/components/LocaleHtmlLang";
import { nexusSignInUrl } from "@/lib/safe-return";
import { auth } from "@/lib/firebase";
import { installFleetApiBearer } from "@/lib/fetch-bearer";

// Internal /api routes require a signed-in Fleet user; add the ID token to same-origin
// API calls before any page effect runs (child effects run before parent effects).
installFleetApiBearer(async () => (await auth.currentUser?.getIdToken()) ?? null);

function AuthLoadingScreen(): React.ReactElement {
  const { t } = useLocaleContext();
  return (
    <div className="flex h-screen items-center justify-center bg-slate-50">
      <div className="text-center">
        <div className="h-8 w-8 animate-spin rounded-full border-4 border-blue-600 border-t-transparent mx-auto mb-3" />
        <p className="text-slate-500 text-sm">{t("common.loading")}</p>
      </div>
    </div>
  );
}

function AuthGate({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const { user, isLoading } = useAuth();

  if (pathname === "/login" || pathname === "/sso") {
    return <>{children}</>;
  }

  if (isLoading) {
    return <AuthLoadingScreen />;
  }

  if (!user) {
    if (typeof window !== "undefined") {
      // Emergency fallback (?fallback=1) keeps the local login form reachable
      // (e.g. Nexus outage). Normal path is centralized auth at Nexus, which
      // SSOs back to /sso (signInWithCustomToken receiver).
      const params = new URLSearchParams(window.location.search);
      if (params.get("fallback") === "1") {
        window.location.href = "/login?fallback=1";
      } else {
        // Keep the page the user asked for (path, query, hash) through sign-in.
        window.location.replace(
          nexusSignInUrl(window.location.pathname + window.location.search + window.location.hash)
        );
      }
    }
    return null;
  }

  return (
    <TutorialProvider>
      <AppShell>{children}</AppShell>
    </TutorialProvider>
  );
}

export function Providers({ children }: { children: React.ReactNode }) {
  return (
    <LocaleProvider>
      <LocaleHtmlLang />
      <AuthProvider>
        <AppVersionConsole />
        <ServiceWorkerRegister />
        <AIAssistantWidget />
        <AuthGate>{children}</AuthGate>
      </AuthProvider>
    </LocaleProvider>
  );
}
