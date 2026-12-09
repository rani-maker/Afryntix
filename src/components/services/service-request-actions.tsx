"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import {
  logServiceWhatsAppReply,
  replyToServiceRequestByEmail,
  updateServiceStatus,
} from "@/server/actions/services";
import { SERVICE_STATUSES, SERVICE_STATUS_LABELS } from "@/lib/service-labels";
import type { ServiceRequestStatus } from "@prisma/client";

export type ServiceReplyLog = {
  id: string;
  channel: string;
  to: string;
  status: string;
  body: string;
  error: string | null;
  createdAt: string;
};

type Props = {
  request: {
    id: string;
    reference: string;
    typeLabel: string;
    clientName: string;
    clientEmail: string | null;
    clientPhone: string;
    message: string;
    budget: string | null;
    status: ServiceRequestStatus;
  };
  /** Numéro au format wa.me (chiffres, indicatif compris), null si inexploitable. */
  waNumber: string | null;
  replies: ServiceReplyLog[];
};

/**
 * Erreur levée par l'action serveur elle-même (et non un résultat d'échec).
 * Cas typique : la page était ouverte avant un nouveau déploiement.
 */
function actionErrorText(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  if (/Server Action|Failed to fetch|NetworkError|Load failed/i.test(raw)) {
    return "Le site a été mis à jour ou la connexion a été coupée : rechargez la page (Ctrl+F5 / Cmd+Maj+R) puis réessayez.";
  }
  if (/UNAUTHORIZED|FORBIDDEN/.test(raw)) {
    return "Session expirée ou droits insuffisants : reconnectez-vous puis réessayez.";
  }
  return `Erreur du serveur : ${raw || "inconnue"}. Rechargez la page et réessayez.`;
}

function defaultMessage(name: string, reference: string, typeLabel: string) {
  return `Bonjour ${name},\n\nMerci pour votre demande ${reference} (${typeLabel}).\n\n\n\nCordialement,\nL'équipe AFRYNTIX`;
}

export function ServiceRequestActions({ request, waNumber, replies }: Props) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [statusPending, startStatus] = useTransition();
  const [sending, startSend] = useTransition();
  const [message, setMessage] = useState(() =>
    defaultMessage(request.clientName, request.reference, request.typeLabel),
  );
  const [feedback, setFeedback] = useState<{ tone: "ok" | "warn" | "error"; text: string } | null>(null);

  function sendEmail() {
    setFeedback(null);
    setFeedback({ tone: "warn", text: "Envoi en cours… (jusqu'à une minute si le serveur mail répond lentement)" });
    startSend(async () => {
      let res: Awaited<ReturnType<typeof replyToServiceRequestByEmail>>;
      try {
        res = await replyToServiceRequestByEmail({ id: request.id, message });
      } catch (e) {
        setFeedback({ tone: "error", text: actionErrorText(e) });
        return;
      }
      if (!res.success) {
        setFeedback({ tone: "error", text: res.error });
        return;
      }
      const { status, error } = res.data!;
      if (status === "SENT") setFeedback({ tone: "ok", text: `Email envoyé à ${request.clientEmail}.` });
      else if (status === "QUEUED")
        setFeedback({
          tone: "warn",
          text: "Email enregistré mais NON envoyé : aucun service d'envoi n'est configuré sur le serveur (SMTP ou Resend).",
        });
      else setFeedback({ tone: "error", text: `L'email n'est pas parti : ${error}` });
      router.refresh();
    });
  }

  function openWhatsApp() {
    if (!waNumber) return;
    // Ouvre le WhatsApp de l'équipe avec le message pré-rempli : l'envoi se fait de là.
    window.open(`https://wa.me/${waNumber}?text=${encodeURIComponent(message)}`, "_blank", "noopener");
    startSend(async () => {
      try {
        await logServiceWhatsAppReply({ id: request.id, message });
      } catch (e) {
        setFeedback({ tone: "error", text: actionErrorText(e) });
        return;
      }
      setFeedback({ tone: "ok", text: "WhatsApp ouvert avec votre message : appuyez sur Envoyer dans WhatsApp." });
      router.refresh();
    });
  }

  return (
    <div className="flex items-center justify-end gap-2">
      <Button size="sm" onClick={() => setOpen(true)}>
        Répondre{replies.length > 0 ? ` (${replies.length})` : ""}
      </Button>
      <Select
        className="h-8 w-32 text-xs"
        disabled={statusPending}
        value={request.status}
        onChange={(e) => {
          const next = e.target.value as ServiceRequestStatus;
          startStatus(async () => {
            await updateServiceStatus({ id: request.id, status: next });
            router.refresh();
          });
        }}
        aria-label="Statut de la demande"
      >
        {SERVICE_STATUSES.map((s) => (
          <option key={s} value={s}>
            {SERVICE_STATUS_LABELS[s]}
          </option>
        ))}
      </Select>

      {open && (
        <div
          className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/50 p-4 text-left"
          onClick={(e) => {
            if (e.target === e.currentTarget) setOpen(false);
          }}
        >
          <div role="dialog" aria-modal="true" className="my-8 w-full max-w-2xl space-y-4 rounded-lg bg-background p-5 shadow-xl">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="text-lg font-semibold">Répondre à {request.clientName}</h2>
                <p className="text-xs text-muted-foreground">
                  {request.reference} · {request.typeLabel}
                </p>
              </div>
              <button type="button" onClick={() => setOpen(false)} className="text-xl leading-none text-muted-foreground" aria-label="Fermer">
                ×
              </button>
            </div>

            <div className="space-y-1 rounded-md border bg-muted/40 p-3 text-sm">
              <div className="text-xs text-muted-foreground">
                {request.clientPhone}
                {request.clientEmail ? ` • ${request.clientEmail}` : " • pas d'email"}
                {request.budget ? ` • Budget : ${request.budget}` : ""}
              </div>
              <p className="whitespace-pre-wrap">{request.message}</p>
            </div>

            {replies.length > 0 && (
              <div className="space-y-2">
                <p className="text-xs font-semibold uppercase text-muted-foreground">Réponses déjà envoyées</p>
                <ul className="max-h-80 space-y-2 overflow-y-auto">
                  {replies.map((r) => (
                    <li key={r.id} className="rounded-md border p-2 text-xs">
                      <div className="mb-1 text-muted-foreground">
                        {r.channel === "EMAIL" ? "Email" : "WhatsApp"} à {r.to} ·{" "}
                        {new Date(r.createdAt).toLocaleString("fr-FR")} ·{" "}
                        {r.status === "SENT" ? "envoyé" : r.status === "QUEUED" ? "non envoyé (en attente)" : `échec : ${r.error ?? ""}`}
                      </div>
                      <p className="whitespace-pre-wrap break-words text-sm">{r.body.replace(/^\[AFRYNTIX\][^\n]*\n\n/, "")}</p>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div className="space-y-1.5">
              <label htmlFor={`reply-${request.id}`} className="text-sm font-medium">
                Votre réponse
              </label>
              <Textarea
                id={`reply-${request.id}`}
                rows={9}
                value={message}
                onChange={(e) => setMessage(e.target.value)}
              />
            </div>

            {feedback && (
              <p
                role="status"
                className={
                  feedback.tone === "ok"
                    ? "text-sm text-emerald-700"
                    : feedback.tone === "warn"
                      ? "text-sm text-amber-700"
                      : "text-sm text-destructive"
                }
              >
                {feedback.text}
              </p>
            )}

            <div className="flex flex-col gap-2 sm:flex-row">
              <Button
                type="button"
                className="flex-1"
                disabled={sending || !request.clientEmail || message.trim().length < 2}
                onClick={sendEmail}
                title={request.clientEmail ? undefined : "Pas d'adresse email pour ce client"}
              >
                {sending ? "Envoi…" : request.clientEmail ? "Envoyer par email" : "Pas d'email"}
              </Button>
              <Button
                type="button"
                variant="outline"
                className="flex-1"
                disabled={sending || !waNumber || message.trim().length < 2}
                onClick={openWhatsApp}
                title={waNumber ? undefined : "Numéro de téléphone inexploitable"}
              >
                Répondre sur WhatsApp
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              WhatsApp s&apos;ouvre avec le message déjà écrit, depuis le compte WhatsApp de ce poste : il ne reste qu&apos;à
              appuyer sur Envoyer. L&apos;email part de la boîte AFRYNTIX, avec une copie dans cette boîte ; le client peut y répondre directement.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
