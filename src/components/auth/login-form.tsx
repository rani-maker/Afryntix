"use client";
import { useState } from "react";
import Link from "next/link";
import { signIn, getSession } from "next-auth/react";
import { useRouter, useSearchParams } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useLang } from "@/components/public/public-language-provider";
import { startLogin, verifyLoginCode, confirmTotpEnrollment } from "@/server/actions/two-factor";

/**
 * Valide une `callbackUrl` reçue en query string contre une open-redirect.
 * On n'accepte qu'un chemin RELATIF (commençant par `/`) interne à
 * l'application, et on rejette explicitement :
 *  - les URLs absolues (http://...) ou protocol-relative (`//evil.com`)
 *  - les ancrages JS (`javascript:`, `data:`)
 *  - les chemins backslash (`\evil.com`)
 */
function safeCallbackUrl(raw: string | null): string | null {
  if (!raw) return null;
  // Doit commencer par exactement un `/` et ne pas être protocol-relative.
  if (!raw.startsWith("/")) return null;
  if (raw.startsWith("//") || raw.startsWith("/\\")) return null;
  // Refuse les schémas dangereux qui auraient survécu à un encodage farfelu.
  const lower = raw.toLowerCase().trimStart();
  if (lower.startsWith("javascript:") || lower.startsWith("data:") || lower.startsWith("vbscript:")) {
    return null;
  }
  return raw;
}

type Step =
  | { kind: "password" }
  | { kind: "code"; challengeId: string }
  | { kind: "enroll"; challengeId: string; qrDataUrl: string; secret: string; accountName: string }
  | { kind: "recovery-codes"; codes: string[] };

const SESSION_ERROR = "Connexion impossible. Recommencez.";

export function LoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const callbackUrl = safeCallbackUrl(searchParams.get("callbackUrl"));
  const idleLoggedOut = searchParams.get("reason") === "idle";
  const accountReady = searchParams.get("reason") === "account-ready";
  const { t } = useLang();

  const [step, setStep] = useState<Step>({ kind: "password" });
  const [email, setEmail] = useState(searchParams.get("email") ?? "");
  const [password, setPassword] = useState("");
  const [rememberDevice, setRememberDevice] = useState(false);
  const [code, setCode] = useState("");
  const [useRecovery, setUseRecovery] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  function backToPassword(message?: string) {
    setStep({ kind: "password" });
    setPassword("");
    setCode("");
    setUseRecovery(false);
    setInfo(null);
    setError(message ?? null);
  }

  /** Échange le jeton contre la session. */
  async function openSession(ticket: string): Promise<boolean> {
    const res = await signIn("credentials", { ticket, redirect: false });
    if (res?.error) {
      backToPassword(SESSION_ERROR);
      return false;
    }
    return true;
  }

  async function goToPortal() {
    const session = await getSession();
    const role = (session?.user as { role?: string })?.role;
    if (callbackUrl) router.push(callbackUrl);
    else if (role === "ADMIN") router.push("/admin");
    else if (role === "STAFF") router.push("/staff");
    else if (role === "PARTNER") router.push("/partner");
    else router.push("/dashboard");
    router.refresh();
  }

  async function handlePassword(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await startLogin({ email, password, rememberDevice });
      if (!res.success) {
        setError(res.error);
        return;
      }
      const d = res.data;
      if (d.step === "ticket") {
        if (await openSession(d.ticket)) await goToPortal();
      } else if (d.step === "code") {
        setCode("");
        setStep({ kind: "code", challengeId: d.challengeId });
      } else {
        setCode("");
        setStep({ kind: "enroll", ...d });
      }
    } finally {
      setLoading(false);
    }
  }

  async function handleCode(e: React.FormEvent) {
    e.preventDefault();
    if (step.kind !== "code") return;
    setError(null);
    setLoading(true);
    try {
      const res = await verifyLoginCode({ challengeId: step.challengeId, code });
      if (!res.success) {
        setError(res.error);
        if (/Reconnectez-vous/.test(res.error)) backToPassword(res.error);
        return;
      }
      if (!(await openSession(res.data.ticket))) return;
      if (res.data.usedRecoveryCode && res.data.recoveryCodesLeft <= 2) {
        // Laisse le temps de lire l'avertissement avant d'entrer dans le portail.
        setInfo(
          `Code de secours utilisé. Il vous en reste ${res.data.recoveryCodesLeft}. ` +
            "Demandez à un administrateur de réinitialiser votre double authentification pour en obtenir de nouveaux.",
        );
        setTimeout(goToPortal, 4000);
        return;
      }
      await goToPortal();
    } finally {
      setLoading(false);
    }
  }

  async function handleEnroll(e: React.FormEvent) {
    e.preventDefault();
    if (step.kind !== "enroll") return;
    setError(null);
    setLoading(true);
    try {
      const res = await confirmTotpEnrollment({ challengeId: step.challengeId, code });
      if (!res.success) {
        setError(res.error);
        if (/Reconnectez-vous/.test(res.error)) backToPassword(res.error);
        return;
      }
      // Session ouverte tout de suite (le jeton ne vit que 2 min), puis
      // affichage des codes de secours avant d'entrer dans le portail.
      if (!(await openSession(res.data.ticket))) return;
      setStep({ kind: "recovery-codes", codes: res.data.recoveryCodes });
    } finally {
      setLoading(false);
    }
  }

  const banner = (
    <>
      {idleLoggedOut && step.kind === "password" && (
        <p role="status" className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200">
          {t("auth.login.idle")}
        </p>
      )}
      {accountReady && step.kind === "password" && (
        <p role="status" className="rounded-md border border-mint-3/40 bg-mint-3/10 px-3 py-2 text-sm">
          Votre compte est prêt. Connectez-vous pour configurer votre application d&apos;authentification.
        </p>
      )}
    </>
  );

  if (step.kind === "recovery-codes") {
    return (
      <RecoveryCodes codes={step.codes} onContinue={goToPortal} />
    );
  }

  if (step.kind === "enroll") {
    return (
      <form onSubmit={handleEnroll} className="space-y-4">
        <div className="space-y-1">
          <h2 className="font-semibold">Activez la double authentification</h2>
          <p className="text-sm text-ink-2">
            Obligatoire pour tous les comptes AFRYNTIX. Installez une application d&apos;authentification
            (Google Authenticator, Microsoft Authenticator, Authy…) sur votre téléphone, puis :
          </p>
        </div>
        <ol className="list-decimal space-y-3 pl-5 text-sm">
          <li>
            Dans l&apos;application, ajoutez un compte et scannez ce QR code :
            <div className="mt-2 flex justify-center rounded-md border bg-white p-3">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={step.qrDataUrl} alt="QR code à scanner avec l'application d'authentification" width={200} height={200} />
            </div>
            <details className="mt-2 text-xs text-ink-2">
              <summary className="cursor-pointer">Impossible de scanner ? Saisissez la clé à la main</summary>
              <p className="mt-1">Compte : {step.accountName}</p>
              <p className="mt-1 select-all break-all font-mono text-sm tracking-wider text-foreground">{step.secret}</p>
              <p className="mt-1">Type : basé sur le temps (TOTP).</p>
            </details>
          </li>
          <li>Saisissez le code à 6 chiffres affiché par l&apos;application :</li>
        </ol>
        <CodeInput value={code} onChange={setCode} />
        {error && <p className="text-sm text-destructive">{error}</p>}
        <Button type="submit" className="w-full" disabled={loading || code.length !== 6}>
          {loading ? "Vérification…" : "Activer et me connecter"}
        </Button>
        <button type="button" onClick={() => backToPassword()} className="w-full text-sm text-ink-2 underline underline-offset-4">
          Annuler
        </button>
      </form>
    );
  }

  if (step.kind === "code") {
    return (
      <form onSubmit={handleCode} className="space-y-4">
        <div className="space-y-1">
          <h2 className="font-semibold">Double authentification</h2>
          <p className="text-sm text-ink-2">
            {useRecovery
              ? "Saisissez l'un de vos codes de secours (format XXXXX-XXXXX). Chaque code ne sert qu'une fois."
              : "Ouvrez votre application d'authentification et saisissez le code à 6 chiffres affiché pour AFRYNTIX."}
          </p>
        </div>
        {useRecovery ? (
          <div className="space-y-1.5">
            <Label htmlFor="recovery">Code de secours</Label>
            <Input
              id="recovery"
              required
              autoFocus
              autoComplete="off"
              value={code}
              onChange={(e) => setCode(e.target.value.toUpperCase())}
              className="text-center font-mono text-lg tracking-widest"
            />
          </div>
        ) : (
          <CodeInput value={code} onChange={setCode} />
        )}
        {error && <p className="text-sm text-destructive">{error}</p>}
        {info && <p role="status" className="text-sm text-amber-700">{info}</p>}
        <Button
          type="submit"
          className="w-full"
          disabled={loading || !!info || (useRecovery ? code.replace(/[^A-Z0-9]/gi, "").length !== 10 : code.length !== 6)}
        >
          {loading ? "Vérification…" : "Valider"}
        </Button>
        <div className="flex items-center justify-between text-sm">
          <button type="button" onClick={() => backToPassword()} className="text-ink-2 underline underline-offset-4">
            Retour
          </button>
          <button
            type="button"
            onClick={() => {
              setUseRecovery((v) => !v);
              setCode("");
              setError(null);
            }}
            className="font-semibold text-mint-3 underline underline-offset-4 hover:text-mint-2"
          >
            {useRecovery ? "Utiliser l'application" : "Téléphone perdu ? Code de secours"}
          </button>
        </div>
      </form>
    );
  }

  return (
    <form onSubmit={handlePassword} className="space-y-4">
      {banner}
      <div className="space-y-1.5">
        <Label htmlFor="email">Email</Label>
        <Input id="email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" />
      </div>
      <div className="space-y-1.5">
        <div className="flex items-center justify-between">
          <Label htmlFor="password">Mot de passe</Label>
          <Link
            href="/forgot-password"
            className="text-xs text-mint-3 font-semibold underline underline-offset-4 hover:text-mint-2"
          >
            Mot de passe oublié ?
          </Link>
        </div>
        <Input id="password" type="password" required value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
      </div>
      <label className="flex items-start gap-2 text-sm text-ink-2">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={rememberDevice}
          onChange={(e) => setRememberDevice(e.target.checked)}
        />
        <span>Ne plus demander le code de vérification sur cet appareil (appareil personnel uniquement)</span>
      </label>
      {error && <p className="text-sm text-destructive">{error}</p>}
      <Button type="submit" className="w-full" disabled={loading}>
        {loading ? "Connexion..." : "Se connecter"}
      </Button>
    </form>
  );
}

function CodeInput({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor="totp">Code à 6 chiffres</Label>
      <Input
        id="totp"
        type="text"
        inputMode="numeric"
        pattern="\d{6}"
        maxLength={6}
        required
        autoFocus
        autoComplete="one-time-code"
        value={value}
        onChange={(e) => onChange(e.target.value.replace(/\D/g, ""))}
        className="text-center text-2xl tracking-[0.6em] font-mono"
      />
    </div>
  );
}

function RecoveryCodes({ codes, onContinue }: { codes: string[]; onContinue: () => void }) {
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const text = `AFRYNTIX — codes de secours (chacun ne sert qu'une fois)\n\n${codes.join("\n")}\n`;

  function download() {
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = "afryntix-codes-de-secours.txt";
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <h2 className="font-semibold">Double authentification activée ✅</h2>
        <p className="text-sm text-ink-2">
          Gardez ces <strong>codes de secours</strong> en lieu sûr. Ils permettent de vous connecter si vous perdez
          votre téléphone. Chaque code ne sert qu&apos;une fois et <strong>ils ne seront plus affichés</strong>.
        </p>
      </div>
      <ul className="grid grid-cols-2 gap-2 rounded-md border bg-muted/40 p-3 font-mono text-sm">
        {codes.map((c) => (
          <li key={c} className="text-center select-all">{c}</li>
        ))}
      </ul>
      <div className="flex gap-2">
        <Button type="button" variant="outline" className="flex-1" onClick={download}>
          Télécharger
        </Button>
        <Button
          type="button"
          variant="outline"
          className="flex-1"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(text);
              setCopied(true);
            } catch {}
          }}
        >
          {copied ? "Copié ✓" : "Copier"}
        </Button>
      </div>
      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" className="mt-0.5" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
        <span>J&apos;ai enregistré mes codes de secours</span>
      </label>
      <Button type="button" className="w-full" disabled={!saved} onClick={onContinue}>
        Continuer vers mon espace
      </Button>
    </div>
  );
}
