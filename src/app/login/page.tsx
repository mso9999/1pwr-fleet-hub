"use client";

import { useEffect, useState } from "react";
import Image from "next/image";
import { useAuth } from "@/lib/auth-context";
import { useRouter } from "next/navigation";
import { useLocaleContext } from "@/i18n/locale-context";
import { LanguageToggle } from "@/components/LanguageToggle";

const PR_SYSTEM_URL = "https://pr.1pwrafrica.com";

export default function LoginPage() {
  const { signIn, isLoading, error } = useAuth();
  const { t } = useLocaleContext();
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [destination, setDestination] = useState<"fleet" | "pr">("fleet");
  // Centralized auth: the local form is an emergency fallback only
  // (?fallback=1, e.g. Nexus outage). Normal sign-in happens at Nexus,
  // which SSOs back via /sso.
  const [showFallbackForm, setShowFallbackForm] = useState(false);

  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("fallback") === "1") {
      setShowFallbackForm(true);
    } else {
      window.location.replace(
        "https://nexus.1pwrafrica.com/sso/authorize?tool=fm&redirect_uri=" +
          encodeURIComponent("https://fm.1pwrafrica.com/sso")
      );
    }
  }, []);

  if (!showFallbackForm) {
    return null;
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    try {
      await signIn(email, password);
      if (destination === "pr") {
        window.location.href = PR_SYSTEM_URL;
      } else {
        router.push("/");
      }
    } catch {
      // error is set in auth context
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-slate-50 p-4 relative">
      <div className="absolute top-4 right-4">
        <LanguageToggle />
      </div>
      <div className="w-full max-w-md">
        <div className="bg-white rounded-2xl shadow-lg p-8">
          <div className="text-center mb-8">
            <Image src="/brand/1pwr-logo.svg" alt="1PWR" width={180} height={48} className="mx-auto mb-3" unoptimized priority />
            <h1 className="text-3xl font-bold text-slate-900">1PWR</h1>
            <p className="text-slate-500 mt-1">{t("login.signInContinue")}</p>
          </div>

          {/* Destination Toggle */}
          <div className="flex rounded-xl bg-slate-100 p-1 mb-6">
            <button
              type="button"
              onClick={() => setDestination("fleet")}
              className={`flex-1 py-3 px-4 rounded-lg text-sm font-semibold transition-all ${
                destination === "fleet"
                  ? "bg-blue-600 text-white shadow-sm"
                  : "text-slate-600 hover:text-slate-800"
              }`}
            >
              🚛 {t("login.fleetManagement")}
            </button>
            <button
              type="button"
              onClick={() => setDestination("pr")}
              className={`flex-1 py-3 px-4 rounded-lg text-sm font-semibold transition-all ${
                destination === "pr"
                  ? "bg-emerald-600 text-white shadow-sm"
                  : "text-slate-600 hover:text-slate-800"
              }`}
            >
              📋 {t("login.prSystem")}
            </button>
          </div>

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">{t("login.email")}</label>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full px-4 py-3 rounded-xl border border-slate-200 focus:outline-none focus:ring-2 focus:ring-blue-500 text-lg"
                placeholder={t("login.emailPlaceholder")}
                required
                autoComplete="email"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">{t("login.password")}</label>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full px-4 py-3 rounded-xl border border-slate-200 focus:outline-none focus:ring-2 focus:ring-blue-500 text-lg"
                placeholder="••••••••"
                required
                autoComplete="current-password"
              />
            </div>

            {error && (
              <div className="bg-red-50 text-red-700 px-4 py-3 rounded-xl text-sm">
                {error}
              </div>
            )}

            <button
              type="submit"
              disabled={isLoading}
              className={`w-full py-3 px-4 rounded-xl text-white font-semibold text-lg transition-all ${
                destination === "fleet"
                  ? "bg-blue-600 hover:bg-blue-700"
                  : "bg-emerald-600 hover:bg-emerald-700"
              } disabled:opacity-50`}
            >
              {isLoading
                ? t("login.signingIn")
                : destination === "fleet"
                  ? t("login.openFleetHub")
                  : t("login.openPRSystem")}
            </button>
          </form>

          <p className="text-center text-xs text-slate-400 mt-6">{t("login.sameCredentials")}</p>
        </div>
      </div>
    </div>
  );
}
