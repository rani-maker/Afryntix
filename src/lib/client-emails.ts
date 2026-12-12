import { SHIPMENT_STATUS_LABELS, TRANSPORT_MODE_LABELS } from "./pricing";
import { prisma } from "./prisma";
import { emailInvoice, emailReception, emailShipmentStatus, sendEmail, TEAM_EMAIL } from "./email";
import { getInvoiceDoc } from "./facture-document";
import { getFacturePublicUrl } from "./facture-link";
import { getAppUrl } from "./utils";
import { COMPANY } from "./company";
import { ensureFactureForMark } from "./facture-ensure";
import type { EnvoiStatus, ShipmentStatus } from "@prisma/client";

/**
 * Emails automatiques aux clients qui ont un compte avec une adresse email :
 * avis de réception des colis et factures de voyage.
 *
 * Destinataire = l'email du compte du shipping mark, sinon celui du client du
 * colis. Pour les notifications de STATUT seulement, l'email saisi par l'équipe
 * sur le shipping mark (`ShippingMark.email`, bouton « Statut par email ») passe
 * en premier : il permet d'écrire à un client sans compte, ou à une autre adresse.
 * Sans aucune adresse, rien ne part.
 * Chaque email est journalisé dans Notification ; le n° de colis ou de facture
 * figure dans `template`, ce qui évite d'envoyer deux fois le même avis.
 */

export const RECEPTION_EMAIL_TEMPLATE = "reception_email:";
export const FACTURE_EMAIL_TEMPLATE = "facture_email:";

type Recipient = { userId?: string; email: string; name: string };

export function usableEmail(email: string | null | undefined): string | null {
  const e = email?.trim().toLowerCase();
  // Comptes créés sans adresse réelle (ex. revendeur : …@afryntix.local)
  if (!e || !e.includes("@") || e.endsWith(".local")) return null;
  return e;
}

type MarkForEmail = {
  name: string;
  email: string | null;
  user: { id: string; email: string; name: string } | null;
} | null;

function accountRecipient(
  s: {
    shippingMark: MarkForEmail;
    client: { id: string; email: string; name: string } | null;
  },
  opts: { statusEmail?: boolean } = {},
): Recipient | null {
  const user = s.shippingMark?.user ?? s.client;
  const markEmail = opts.statusEmail ? usableEmail(s.shippingMark?.email) : null;
  if (markEmail) {
    return { userId: user?.id, email: markEmail, name: s.shippingMark?.name || user?.name || "Client" };
  }
  const email = usableEmail(user?.email);
  if (!user || !email) return null;
  return { userId: user.id, email, name: s.shippingMark?.name || user.name };
}

/** Colis (parmi `ids`) dont l'avis de réception a déjà été envoyé par email. */
async function alreadyEmailed(ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await prisma.notification.findMany({
    where: {
      channel: "EMAIL",
      status: "SENT",
      OR: ids.map((id) => ({ template: { startsWith: RECEPTION_EMAIL_TEMPLATE, contains: id } })),
    },
    select: { template: true },
  });
  return new Set(ids.filter((id) => rows.some((r) => r.template.includes(id))));
}

/**
 * Avis de réception par email pour ces colis (un email par compte client).
 * Les colis déjà avisés par email sont ignorés. Ne lève jamais d'erreur.
 * Renvoie le nombre de colis couverts par un email réellement envoyé.
 */
export async function emailReceptionForShipments(shipmentIds: string[]): Promise<{ emailed: number; emails: string[] }> {
  try {
    const skip = await alreadyEmailed(shipmentIds);
    const ships = await prisma.shipment.findMany({
      where: { id: { in: shipmentIds.filter((id) => !skip.has(id)) }, status: { not: "CANCELLED" } },
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        trackingNumber: true,
        description: true,
        mode: true,
        totalAmount: true,
        shippingMark: { select: { name: true, email: true, user: { select: { id: true, email: true, name: true } } } },
        client: { select: { id: true, email: true, name: true } },
      },
    });

    const byRecipient = new Map<string, { to: Recipient; ships: typeof ships }>();
    for (const s of ships) {
      const to = accountRecipient(s);
      if (!to) continue;
      const group = byRecipient.get(to.email) ?? { to, ships: [] };
      group.ships.push(s);
      byRecipient.set(to.email, group);
    }

    let emailed = 0;
    const emails: string[] = [];
    const appUrl = getAppUrl();
    for (const { to, ships: group } of byRecipient.values()) {
      const mail = emailReception({
        recipientName: to.name,
        colis: group.map((s) => ({
          trackingNumber: s.trackingNumber,
          description: s.description,
          modeLabel: TRANSPORT_MODE_LABELS[s.mode],
          totalAmount: s.totalAmount,
        })),
        trackingBaseUrl: `${appUrl}/tracking`,
        accountUrl: `${appUrl}/dashboard/shipments`,
      });
      const sent = await sendEmail({
        to: to.email,
        subject: mail.subject,
        html: mail.html,
        text: mail.text,
        template: RECEPTION_EMAIL_TEMPLATE + group.map((s) => s.id).join(","),
        userId: to.userId,
        replyTo: TEAM_EMAIL,
      });
      const status = await prisma.notification.findUnique({ where: { id: sent.id }, select: { status: true } });
      if (status?.status === "SENT") {
        emailed += group.length;
        emails.push(to.email);
      }
    }
    return { emailed, emails };
  } catch (err) {
    console.error("[Email] avis de réception :", err);
    return { emailed: 0, emails: [] };
  }
}

/**
 * Envoie la facture par email au compte client, une seule fois par facture
 * (sauf `force`). Ne lève jamais d'erreur.
 */
export async function emailFactureToClient(factureId: string, opts: { force?: boolean } = {}): Promise<boolean> {
  try {
    const template = FACTURE_EMAIL_TEMPLATE + factureId;
    if (!opts.force) {
      const done = await prisma.notification.findFirst({
        where: { channel: "EMAIL", status: "SENT", template },
        select: { id: true },
      });
      if (done) return false;
    }
    const doc = await getInvoiceDoc(factureId);
    const link = getFacturePublicUrl(factureId);
    if (!doc || !link || doc.lines.length === 0) return false;

    const facture = await prisma.facture.findUnique({
      where: { id: factureId },
      select: {
        shippingMark: { select: { name: true, email: true, user: { select: { id: true, email: true, name: true } } } },
        client: { select: { id: true, email: true, name: true } },
      },
    });
    const to = facture ? accountRecipient(facture) : null;
    if (!to) return false;

    const mail = emailInvoice({
      recipientName: doc.billTo.name,
      reference: doc.reference,
      voyageReference: doc.voyage?.reference ?? null,
      packagesCount: doc.lines.length,
      totalAmount: doc.totals.total,
      remainingAmount: doc.totals.remaining,
      link,
    });
    const sent = await sendEmail({
      to: to.email,
      subject: mail.subject,
      html: mail.html,
      text: mail.text,
      template,
      userId: to.userId,
      replyTo: TEAM_EMAIL,
    });
    const status = await prisma.notification.findUnique({ where: { id: sent.id }, select: { status: true } });
    return status?.status === "SENT";
  } catch (err) {
    console.error("[Email] facture :", err);
    return false;
  }
}

/** Statuts d'envoi à partir desquels la facture du voyage part par email (le voyage a quitté la Chine). */
export const INVOICE_EMAIL_STATUSES: readonly EnvoiStatus[] = ["DEPARTED", "IN_TRANSIT", "ARRIVED", "CLEARED", "DELIVERED"];

/**
 * Facture de chaque client (shipping mark) d'un envoi : créée si besoin puis envoyée
 * par email aux comptes clients avec email, une fois par facture. Ne lève jamais d'erreur.
 */
export async function emailEnvoiInvoices(envoiId: string): Promise<number> {
  let sent = 0;
  try {
    const marks = await prisma.shipment.findMany({
      where: { envoiId, status: { not: "CANCELLED" }, shippingMarkId: { not: null } },
      distinct: ["shippingMarkId"],
      select: {
        shippingMarkId: true,
        shippingMark: { select: { name: true, email: true, user: { select: { id: true, email: true, name: true } } } },
        client: { select: { id: true, email: true, name: true } },
      },
    });
    for (const m of marks) {
      // Pas de compte avec email : inutile de créer la facture ici
      if (!m.shippingMarkId || !accountRecipient(m)) continue;
      const ensured = await prisma.$transaction((tx) => ensureFactureForMark(tx, { envoiId, markId: m.shippingMarkId! }));
      if (ensured.ok && (await emailFactureToClient(ensured.factureId))) sent += 1;
    }
  } catch (err) {
    console.error("[Email] factures de l'envoi :", err);
  }
  return sent;
}

/**
 * Statuts annoncés automatiquement par email, avec la phrase d'introduction.
 * Absents : REGISTERED (avis de réception) et AVAILABLE_FOR_DELIVERY (email
 * « disponible » existant, avec les montants).
 */
const STATUS_EMAIL_INTRO: Partial<Record<ShipmentStatus, [one: string, many: string]>> = {
  RECEIVED_CHINA: ["Votre colis a été reçu dans notre entrepôt en Chine.", "Vos colis ont été reçus dans notre entrepôt en Chine."],
  IN_TRANSIT: ["Votre colis a quitté la Chine : il est en transit.", "Vos colis ont quitté la Chine : ils sont en transit."],
  ARRIVED_DESTINATION: ["Votre colis est arrivé à destination.", "Vos colis sont arrivés à destination."],
  CUSTOMS_CLEARANCE: ["Votre colis est en cours de dédouanement.", "Vos colis sont en cours de dédouanement."],
  DELIVERED: ["Votre colis vous a été remis. Merci de votre confiance !", "Vos colis vous ont été remis. Merci de votre confiance !"],
  CANCELLED: [
    `Votre colis a été annulé. Pour toute question, répondez simplement à cet email ou contactez-nous au ${COMPANY.phone}.`,
    `Vos colis ont été annulés. Pour toute question, répondez simplement à cet email ou contactez-nous au ${COMPANY.phone}.`,
  ],
};

export function isAutoStatusEmail(status: ShipmentStatus): boolean {
  return status in STATUS_EMAIL_INTRO;
}

const recipientSelect = {
  shippingMark: { select: { name: true, email: true, user: { select: { id: true, email: true, name: true } } } },
  client: { select: { id: true, email: true, name: true } },
} as const;

/**
 * Email automatique après un changement de statut : un email par compte client,
 * listant ses colis passés à ce statut. Ne lève jamais d'erreur.
 */
export async function emailStatusChange(shipmentIds: string[], status: ShipmentStatus): Promise<number> {
  const intro = STATUS_EMAIL_INTRO[status];
  if (!intro || shipmentIds.length === 0) return 0;
  let sent = 0;
  try {
    const ships = await prisma.shipment.findMany({
      where: { id: { in: shipmentIds }, status },
      orderBy: { trackingNumber: "asc" },
      select: { id: true, trackingNumber: true, description: true, ...recipientSelect },
    });
    const groups = new Map<string, { to: Recipient; ships: typeof ships }>();
    for (const s of ships) {
      const to = accountRecipient(s, { statusEmail: true });
      if (!to) continue;
      const g = groups.get(to.email) ?? { to, ships: [] };
      g.ships.push(s);
      groups.set(to.email, g);
    }
    const appUrl = getAppUrl();
    const label = SHIPMENT_STATUS_LABELS[status];
    for (const { to, ships: group } of groups.values()) {
      const n = group.length;
      const mail = emailShipmentStatus({
        recipientName: to.name,
        subject:
          n === 1
            ? `[AFRYNTIX] Colis ${group[0]!.trackingNumber} : ${label}`
            : `[AFRYNTIX] ${n} colis : ${label}`,
        intro: n === 1 ? intro[0] : intro[1],
        colis: group.map((s) => ({ trackingNumber: s.trackingNumber, description: s.description, statusLabel: label })),
        trackingBaseUrl: `${appUrl}/tracking`,
        accountUrl: `${appUrl}/dashboard/shipments`,
      });
      const res = await sendEmail({
        to: to.email,
        subject: mail.subject,
        html: mail.html,
        text: mail.text,
        template: `status_email:${status}:${group.map((s) => s.id).join(",")}`,
        userId: to.userId,
        replyTo: TEAM_EMAIL,
      });
      const row = await prisma.notification.findUnique({ where: { id: res.id }, select: { status: true } });
      if (row?.status === "SENT") sent += 1;
    }
  } catch (err) {
    console.error("[Email] statut des colis :", err);
  }
  return sent;
}

export type MarkStatusEmailResult =
  | { ok: true; email: string; count: number }
  | { ok: false; error: string };

/**
 * Point manuel (bouton de la page Shipping Mark) : statut actuel de tous les colis
 * en cours du shipping mark, envoyé au compte client.
 */
export async function emailShippingMarkStatus(
  markId: string,
  overrideEmail?: string | null,
): Promise<MarkStatusEmailResult> {
  const mark = await prisma.shippingMark.findUnique({
    where: { id: markId },
    select: {
      name: true,
      email: true,
      user: { select: { id: true, email: true, name: true } },
      shipments: {
        where: { status: { notIn: ["DELIVERED", "CANCELLED"] } },
        orderBy: { createdAt: "asc" },
        select: { trackingNumber: true, description: true, status: true, client: recipientSelect.client },
      },
    },
  });
  if (!mark) return { ok: false, error: "Shipping mark introuvable." };
  if (mark.shipments.length === 0) return { ok: false, error: "Aucun colis en cours pour ce shipping mark." };
  const to =
    accountRecipient(
      { shippingMark: { name: mark.name, email: overrideEmail ?? mark.email, user: mark.user }, client: null },
      { statusEmail: true },
    ) ??
    mark.shipments
      .map((s) => accountRecipient({ shippingMark: { name: mark.name, email: null, user: null }, client: s.client }))
      .find(Boolean) ??
    null;
  if (!to) {
    return {
      ok: false,
      error: "Aucune adresse email pour ce shipping mark : saisissez-en une.",
    };
  }

  const appUrl = getAppUrl();
  const n = mark.shipments.length;
  const mail = emailShipmentStatus({
    recipientName: to.name,
    subject: `[AFRYNTIX] Point sur vos colis (${n})`,
    intro: n === 1 ? "Voici où en est votre colis :" : `Voici où en sont vos ${n} colis en cours :`,
    colis: mark.shipments.map((s) => ({
      trackingNumber: s.trackingNumber,
      description: s.description,
      statusLabel: SHIPMENT_STATUS_LABELS[s.status],
    })),
    trackingBaseUrl: `${appUrl}/tracking`,
    accountUrl: `${appUrl}/dashboard/shipments`,
  });
  const res = await sendEmail({
    to: to.email,
    subject: mail.subject,
    html: mail.html,
    text: mail.text,
    template: `status_summary_email:${markId}`,
    userId: to.userId,
    replyTo: TEAM_EMAIL,
  });
  const row = await prisma.notification.findUnique({ where: { id: res.id }, select: { status: true, error: true } });
  if (row?.status === "SENT") return { ok: true, email: to.email, count: n };
  if (row?.status === "QUEUED") return { ok: false, error: "Email non configuré sur le serveur (SMTP ou Resend)." };
  return { ok: false, error: `Échec de l'envoi${row?.error ? ` : ${row.error}` : ""}.` };
}
