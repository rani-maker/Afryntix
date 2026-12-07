"use client";
import { useState, useTransition } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { resetUserTwoFactor } from "@/server/actions/two-factor";

/**
 * Statut de la double authentification d'un compte + réinitialisation (ADMIN).
 * Après réinitialisation, la personne reconfigure son application à sa
 * prochaine connexion (téléphone perdu, codes de secours épuisés).
 */
export function TwoFactorCell({
  userId,
  userName,
  enabledAt,
  canReset,
}: {
  userId: string;
  userName: string;
  enabledAt: Date | string | null;
  canReset: boolean;
}) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);

  return (
    <div className="flex flex-col items-start gap-1">
      {enabledAt ? (
        <Badge variant="success">2FA active</Badge>
      ) : (
        <Badge variant="warning">À configurer</Badge>
      )}
      {enabledAt && canReset && (
        <Button
          size="sm"
          variant="ghost"
          className="h-7 px-2 text-xs"
          disabled={pending}
          onClick={() => {
            if (
              !confirm(
                `Réinitialiser la double authentification de ${userName} ?\n\n` +
                  "Son application actuelle cessera de fonctionner et ses codes de secours seront annulés. " +
                  "Il/elle devra scanner un nouveau QR code à sa prochaine connexion. " +
                  "Vérifiez d'abord son identité (appel, WhatsApp).",
              )
            )
              return;
            setError(null);
            start(async () => {
              const res = await resetUserTwoFactor(userId);
              if (!res.success) setError(res.error);
            });
          }}
        >
          {pending ? "…" : "Réinitialiser"}
        </Button>
      )}
      {error && <span className="text-xs text-destructive">{error}</span>}
    </div>
  );
}
