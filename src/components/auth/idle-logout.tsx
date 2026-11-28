"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { getSession, signOut } from "next-auth/react";
import { useLang } from "@/components/public/public-language-provider";

/**
 * Déconnexion automatique après une période d'inactivité.
 *
 * - L'activité (souris, clavier, toucher, défilement) est horodatée dans
 *   localStorage : tous les onglets ouverts partagent la même horloge, un
 *   utilisateur actif dans un onglet n'est pas déconnecté de l'autre.
 * - La vérification compare des horodatages (pas un seul setTimeout) : après
 *   une mise en veille de l'ordinateur ou un onglet en arrière-plan, la
 *   déconnexion a lieu dès le retour.
 * - Un avertissement s'affiche WARNING_MS avant la fin, avec « Rester connecté ».
 * - Tant que l'utilisateur est actif, la session serveur est prolongée
 *   (GET /api/auth/session) au plus toutes les KEEPALIVE_MS, pour que la
 *   durée de vie de 30 min côté serveur (`session.maxAge` dans src/auth.ts)
 *   ne coupe pas quelqu'un qui remplit un long formulaire sans requête.
 *
 * La cloche de notifications interroge le serveur toutes les 30 s : ces
 * requêtes ne comptent pas comme activité ici, seule l'action humaine compte.
 */

export const IDLE_TIMEOUT_MS = 30 * 60_000;
const WARNING_MS = 2 * 60_000;
const CHECK_EVERY_MS = 10_000;
const ACTIVITY_WRITE_THROTTLE_MS = 15_000;
const KEEPALIVE_MS = 5 * 60_000;
const STORAGE_KEY = "afx-last-activity";

const ACTIVITY_EVENTS = ["mousedown", "mousemove", "keydown", "touchstart", "wheel", "scroll"] as const;

function readLastActivity(fallback: number): number {
  try {
    const v = Number(localStorage.getItem(STORAGE_KEY));
    return Number.isFinite(v) && v > 0 ? Math.max(v, fallback) : fallback;
  } catch {
    return fallback;
  }
}

function writeLastActivity(ts: number) {
  try {
    localStorage.setItem(STORAGE_KEY, String(ts));
  } catch {
    // navigation privée / stockage bloqué : l'horloge reste locale à l'onglet
  }
}

export function IdleLogout() {
  const { t } = useLang();
  const lastActivity = useRef(Date.now());
  const lastWrite = useRef(0);
  const lastKeepAlive = useRef(Date.now());
  const loggingOut = useRef(false);
  const [remainingMs, setRemainingMs] = useState<number | null>(null);
  const remainingRef = useRef<number | null>(null);
  remainingRef.current = remainingMs;

  const logout = useCallback(() => {
    if (loggingOut.current) return;
    loggingOut.current = true;
    signOut({ callbackUrl: "/login?reason=idle" });
  }, []);

  const markActive = useCallback((force = false) => {
    const now = Date.now();
    lastActivity.current = now;
    if (force || now - lastWrite.current > ACTIVITY_WRITE_THROTTLE_MS) {
      lastWrite.current = now;
      writeLastActivity(now);
    }
    if (now - lastKeepAlive.current > KEEPALIVE_MS) {
      lastKeepAlive.current = now;
      getSession().catch(() => {});
    }
  }, []);

  const check = useCallback(() => {
    const last = readLastActivity(lastActivity.current);
    lastActivity.current = last;
    const left = IDLE_TIMEOUT_MS - (Date.now() - last);
    if (left <= 0) {
      logout();
      return;
    }
    setRemainingMs(left <= WARNING_MS ? left : null);
  }, [logout]);

  useEffect(() => {
    markActive(true);
    // Pendant l'avertissement, bouger la souris ne suffit pas : il faut
    // cliquer « Rester connecté » (évite qu'un geste involontaire prolonge).
    const onActivity = () => {
      if (remainingRef.current !== null) return;
      markActive();
    };
    for (const ev of ACTIVITY_EVENTS) {
      window.addEventListener(ev, onActivity, { passive: true, capture: true });
    }
    const onVisible = () => {
      if (document.visibilityState === "visible") check();
    };
    document.addEventListener("visibilitychange", onVisible);
    // Un autre onglet a enregistré de l'activité → on referme l'avertissement.
    const onStorage = (e: StorageEvent) => {
      if (e.key === STORAGE_KEY) check();
    };
    window.addEventListener("storage", onStorage);

    const id = window.setInterval(check, CHECK_EVERY_MS);
    return () => {
      for (const ev of ACTIVITY_EVENTS) {
        window.removeEventListener(ev, onActivity, { capture: true });
      }
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("storage", onStorage);
      window.clearInterval(id);
    };
  }, [check, markActive]);

  // Compte à rebours à la seconde pendant l'avertissement.
  useEffect(() => {
    if (remainingMs === null) return;
    const id = window.setInterval(check, 1000);
    return () => window.clearInterval(id);
  }, [remainingMs === null, check]); // eslint-disable-line react-hooks/exhaustive-deps

  if (remainingMs === null) return null;

  const totalSec = Math.max(0, Math.ceil(remainingMs / 1000));
  const mm = Math.floor(totalSec / 60);
  const ss = String(totalSec % 60).padStart(2, "0");

  return (
    <div
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="idle-logout-title"
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 p-4"
    >
      <div className="w-full max-w-sm rounded-xl border bg-background p-6 shadow-xl">
        <h2 id="idle-logout-title" className="text-lg font-semibold">
          {t("idle.title")}
        </h2>
        <p className="mt-2 text-sm text-muted-foreground">{t("idle.body")}</p>
        <p className="mt-4 text-center font-mono text-3xl font-semibold tabular-nums">
          {mm}:{ss}
        </p>
        <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <button
            type="button"
            onClick={logout}
            className="h-10 rounded-md border px-4 text-sm font-medium hover:bg-muted"
          >
            {t("idle.logout")}
          </button>
          <button
            type="button"
            autoFocus
            onClick={() => {
              lastKeepAlive.current = 0; // force la prolongation côté serveur
              markActive(true);
              setRemainingMs(null);
            }}
            className="h-10 rounded-md bg-primary px-4 text-sm font-semibold text-primary-foreground hover:bg-primary/90"
          >
            {t("idle.stay")}
          </button>
        </div>
      </div>
    </div>
  );
}
