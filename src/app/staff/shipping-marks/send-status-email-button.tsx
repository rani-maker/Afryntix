"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Mail } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { sendShippingMarkStatusEmail } from "@/server/actions/shippingMarks";

/**
 * Envoie un email avec le statut actuel des colis en cours. L'adresse saisie est
 * gardée pour ce shipping mark : les emails de statut automatiques y partiront aussi.
 */
export function SendStatusEmailButton({
  shippingMarkId,
  count,
  statusEmail,
  accountEmail,
}: {
  shippingMarkId: string;
  count: number;
  /** Adresse déjà choisie pour les statuts de ce shipping mark */
  statusEmail: string | null;
  /** Email du compte lié (utilisé si aucune adresse n'est saisie) */
  accountEmail: string | null;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState(statusEmail ?? accountEmail ?? "");
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  async function handle(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    setMessage(null);
    try {
      const res = await sendShippingMarkStatusEmail(shippingMarkId, email);
      if (res.success) {
        setMessage({ ok: true, text: `Statut envoyé à ${res.data?.email} (${res.data?.count} colis) ✓` });
        setOpen(false);
        router.refresh();
      } else {
        setMessage({ ok: false, text: res.error });
      }
    } catch {
      setMessage({ ok: false, text: "Le site a été mis à jour ou la connexion a été coupée : rechargez la page." });
    } finally {
      setLoading(false);
    }
  }

  if (!open) {
    return (
      <div className="flex flex-col items-end gap-1">
        <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
          <Mail className="h-4 w-4 mr-1" />
          Statut par email ({count})
        </Button>
        {message && (
          <span className={`text-xs ${message.ok ? "text-emerald-600 font-medium" : "text-destructive"}`}>
            {message.text}
          </span>
        )}
      </div>
    );
  }

  return (
    <form onSubmit={handle} className="w-full sm:w-auto flex flex-col gap-1.5 rounded-md border bg-card p-3">
      <label htmlFor={`status-email-${shippingMarkId}`} className="text-xs font-medium">
        Envoyer le statut de {count} colis à :
      </label>
      <div className="flex gap-2">
        <Input
          id={`status-email-${shippingMarkId}`}
          type="email"
          required={!accountEmail}
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder={accountEmail ?? "client@exemple.com"}
          className="h-9 sm:w-64"
          autoFocus
        />
        <Button type="submit" size="sm" disabled={loading}>
          {loading ? "Envoi…" : "Envoyer"}
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)} disabled={loading}>
          Annuler
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        Cette adresse est gardée : les prochains changements de statut y seront aussi envoyés automatiquement.
        {accountEmail ? " Laisser vide pour utiliser l'email du compte." : ""}
      </p>
      {message && !message.ok && <span className="text-xs text-destructive">{message.text}</span>}
    </form>
  );
}
