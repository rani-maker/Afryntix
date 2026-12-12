import { TRANSPORT_MODE_LABELS } from "./pricing";
import { prisma } from "./prisma";
import { emailInvoice, emailReception, sendEmail, TEAM_EMAIL } from "./email";
import { getInvoiceDoc } from "./facture-document";
import { getFacturePublicUrl } from "./facture-link";
import { getAppUrl } from "./utils";
import { ensureFactureForMark } from "./facture-ensure";
import type { EnvoiStatus } from "@prisma/client";

/**
 * Emails automatiques aux clients qui ont un compte avec une adresse email :
 * avis de réception des colis et factures de voyage.
 *
 * Destinataire = le compte du shipping mark, sinon le client du colis. Les colis
 * sans compte (client « sans compte ») ne reçoivent rien par email.
 * Chaque email est journalisé dans Notification ; le n° de colis ou de facture
 * figure dans `template`, ce qui évite d'envoyer deux fois le même avis.
 */

export const RECEPTION_EMAIL_TEMPLATE = "reception_email:";
export const FACTURE_EMAIL_TEMPLATE = "facture_email:";

type Recipient = { userId: string; email: string; name: string };

function usableEmail(email: string | null | undefined): string | null {
  const e = email?.trim().toLowerCase();
  // Comptes créés sans adresse réelle (ex. revendeur : …@afryntix.local)
  if (!e || !e.includes("@") || e.endsWith(".local")) return null;
  return e;
}

function accountRecipient(s: {
  shippingMark: { name: string; user: { id: string; email: string; name: string } | null } | null;
  client: { id: string; email: string; name: string } | null;
}): Recipient | null {
  const user = s.shippingMark?.user ?? s.client;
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
        shippingMark: { select: { name: true, user: { select: { id: true, email: true, name: true } } } },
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
        shippingMark: { select: { name: true, user: { select: { id: true, email: true, name: true } } } },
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
        shippingMark: { select: { name: true, user: { select: { id: true, email: true, name: true } } } },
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
