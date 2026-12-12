"use server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireRole, auth } from "@/auth";
import { generateTrackingNumber } from "@/lib/utils";
import { computePrice, trackingPrefix, TRANSPORT_MODE_LABELS, SHIPMENT_STATUS_LABELS } from "@/lib/pricing";
import {
  sendWhatsApp,
  shipmentAvailableTemplate,
  shipmentsAvailableTemplate,
} from "@/lib/whatsapp";
import {
  shipmentAvailableTwilioTemplate,
  shipmentsAvailableMultiTwilioTemplate,
  trackingListVariable,
} from "@/lib/whatsapp-templates";
import { sendEmail, emailShipmentAvailable } from "@/lib/email";
import {
  notifyInApp,
  inAppShipmentCreated,
  inAppShipmentAvailable,
  inAppShipmentStatus,
} from "@/lib/notifications";
import { upsertShippingMark } from "./shippingMarks";
import { getOrCreateFactureForShipments } from "./factures";
import { getClientContractPrice } from "./contractPricing";
import { getActivePricingGrid } from "./pricing";
import { syncCatalogOrderDelivered } from "@/lib/catalog-orders";
import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { emailReceptionForShipments, emailStatusChange, isAutoStatusEmail, usableEmail } from "@/lib/client-emails";
import type { TransportMode, CargoCategory, ShipmentStatus } from "@prisma/client";

type Result<T = unknown> = { success: true; data?: T } | { success: false; error: string };

const CreateShipmentSchema = z
  .object({
    clientId: z.string().optional(),
    clientName: z.string().optional(),
    clientPhone: z.string().optional(),
    mode: z.enum(["AIR_EXPRESS", "AIR_NORMAL", "SEA_LCL", "SEA_FCL", "VEHICLE", "BTP_EQUIPMENT", "STORAGE"]),
    category: z.enum(["ORDINARY", "BATTERY", "LIQUID", "COSMETIC", "POWDER", "PHONE", "COMPUTER", "VEHICLE", "BTP", "OTHER"]),
    description: z.string().optional(),
    pieces: z.coerce.number().int().min(1).default(1),
    weightKg: z.coerce.number().nonnegative().optional(),
    lengthCm: z.coerce.number().nonnegative().optional(),
    widthCm: z.coerce.number().nonnegative().optional(),
    heightCm: z.coerce.number().nonnegative().optional(),
    volumeCBM: z.coerce.number().nonnegative().optional(),
    destinationCity: z.string().optional(),
    destinationCountry: z.string().optional(),
    recipientName: z.string().optional(),
    recipientPhone: z.string().optional(),
    recipientAddress: z.string().optional(),
    overrideUnitPrice: z.coerce.number().nonnegative().optional(),
    reservationId: z.string().optional(),
    catalogOrderId: z.string().optional(),
    envoiId: z.string().optional(),
    containerId: z.string().optional(),
  })
  .refine((d) => !!d.clientId || (!!d.clientName && d.clientName.trim().length > 0), {
    message: "Sélectionnez un client enregistré ou saisissez le nom du client.",
    path: ["clientName"],
  });

export async function createShipment(input: unknown): Promise<Result<{ trackingNumber: string; id: string }>> {
  await requireRole("STAFF", "ADMIN");
  const parsed = CreateShipmentSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: "Données invalides : " + parsed.error.issues.map((i) => i.message).join(", ") };

  const data = parsed.data;

  // Expédition créée depuis une commande catalogue : le devis doit être accepté
  // et le colis appartient forcément au client de la commande (s'il a un compte).
  let catalogOrder: { id: string; reference: string; status: string; clientId: string | null } | null = null;
  if (data.catalogOrderId) {
    catalogOrder = await prisma.catalogOrder.findUnique({
      where: { id: data.catalogOrderId },
      select: { id: true, reference: true, status: true, clientId: true },
    });
    if (!catalogOrder) return { success: false, error: "Commande catalogue introuvable." };
    if (!["CONFIRMED", "IN_PREPARATION", "SHIPPED"].includes(catalogOrder.status)) {
      return { success: false, error: "Le devis de cette commande doit être accepté avant de créer l'expédition." };
    }
    if (catalogOrder.clientId) data.clientId = catalogOrder.clientId;
  }

  const client = data.clientId
    ? await prisma.user.findUnique({ where: { id: data.clientId } })
    : null;
  if (data.clientId && !client) return { success: false, error: "Client introuvable." };

  let pricing;
  try {
    // Charge la grille effective (DEFAULT_PRICING + overrides admin DB).
    // Une modif de prix dans `/admin/pricing` prend ainsi effet immédiatement
    // sur les nouveaux colis sans toucher au code.
    const pricingGrid = await getActivePricingGrid();
    const baseInput = {
      mode: data.mode as TransportMode,
      category: data.category as CargoCategory,
      pieces: data.pieces,
      weightKg: data.weightKg,
      lengthCm: data.lengthCm,
      widthCm: data.widthCm,
      heightCm: data.heightCm,
      volumeCBM: data.volumeCBM,
      pricingGrid,
    };
    pricing = computePrice({ ...baseInput, overrideUnitPrice: data.overrideUnitPrice });
    // Si pas d'override staff explicite, chercher un tarif contractuel client
    if (data.overrideUnitPrice == null && data.clientId) {
      const contractPrice = await getClientContractPrice({
        clientId: data.clientId,
        mode: baseInput.mode,
        category: baseInput.category,
        unit: pricing.unit,
      });
      if (contractPrice != null) {
        pricing = computePrice({ ...baseInput, overrideUnitPrice: contractPrice });
      }
    }
  } catch (e: unknown) {
    return { success: false, error: e instanceof Error ? e.message : "Erreur de calcul." };
  }

  // Générer le numéro de suivi
  let trackingNumber = generateTrackingNumber(trackingPrefix(data.mode as TransportMode));
  for (let i = 0; i < 5; i++) {
    const exists = await prisma.shipment.findUnique({ where: { trackingNumber } });
    if (!exists) break;
    trackingNumber = generateTrackingNumber(trackingPrefix(data.mode as TransportMode));
  }

  // Upsert du ShippingMark — nom/téléphone du destinataire (physique sur les cartons)
  // Priorité : recipientName+recipientPhone si renseignés, sinon clientName+clientPhone.
  //
  // ⚠ Sémantique importante : `ShippingMark.userId` (contrainte @unique) désigne
  // l'utilisateur DONT LA MARK EST L'IDENTITÉ PERSONNELLE DE DESTINATAIRE, pas
  // le sender/payeur du colis. Un même client (payeur) peut envoyer à N tiers
  // différents (ami, partenaire, société), chacun avec sa propre mark — ces
  // marks NE DOIVENT PAS être reliées au userId du client, sinon la 2e mark
  // violerait l'unicité et bloquerait toute création de colis vers un
  // destinataire différent.
  const hasExplicitRecipient = !!(
    data.recipientName?.trim() && data.recipientPhone?.trim()
  );
  const markName = data.recipientName || (client ? client.name : data.clientName) || null;
  const markPhone =
    data.recipientPhone || (client ? client.whatsapp || client.phone : data.clientPhone) || null;

  let shippingMarkId: string | null = null;
  if (markName && markPhone) {
    const mark = await upsertShippingMark({ name: markName, phone: markPhone });
    if (mark) {
      shippingMarkId = mark.id;

      if (client && !mark.userId) {
        // La mark représente le client LUI-MÊME ("j'envoie à moi") uniquement si :
        //   - aucun destinataire explicite (fallback sur ses infos), OU
        //   - le couple name+phone saisi correspond à ses propres coordonnées.
        // Dans tous les autres cas, la mark est celle d'un TIERS et on la
        // laisse dissociée de tout compte utilisateur.
        const isSelfMark =
          !hasExplicitRecipient ||
          (markName === client.name &&
            (markPhone === client.phone || markPhone === client.whatsapp));

        if (isSelfMark) {
          try {
            await prisma.shippingMark.update({
              where: { id: mark.id },
              data: { userId: client.id },
            });
          } catch (err) {
            // Sécurité : si le client a déjà une mark personnelle liée à un
            // autre couple name+phone, on ne bloque pas la création du colis.
            // Le staff pourra relier manuellement via linkShippingMarkToUser.
            console.warn(
              `[shipments] Auto-liaison ShippingMark ${mark.id} → User ${client.id} ignorée : ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }
    }
  }

  const chargeableWeight = pricing.unit === "kg" ? pricing.chargeableQuantity : undefined;

  // Auto-attribution au partenaire qui a apporté ce client (si actif)
  let referredByPartnerId: string | null = null;
  if (client?.referredByPartnerId) {
    const refPartner = await prisma.partner.findUnique({
      where: { id: client.referredByPartnerId },
      select: { status: true },
    });
    if (refPartner && refPartner.status === "ACTIVE") {
      referredByPartnerId = client.referredByPartnerId;
    }
  }

  const shipment = await prisma.shipment.create({
    data: {
      trackingNumber,
      clientId: data.clientId || null,
      clientName: data.clientId ? null : data.clientName,
      clientPhone: data.clientId ? null : data.clientPhone,
      shippingMarkId,
      referredByPartnerId,
      mode: data.mode as TransportMode,
      category: data.category as CargoCategory,
      description: data.description,
      pieces: data.pieces,
      weightKg: data.weightKg,
      declaredWeightKg: data.weightKg,
      lengthCm: data.lengthCm,
      widthCm: data.widthCm,
      heightCm: data.heightCm,
      volumeCBM: data.volumeCBM ?? pricing.cbm,
      volumetricWeight: pricing.volumetricWeight,
      chargeableWeight,
      destinationCity: data.destinationCity,
      destinationCountry: data.destinationCountry,
      recipientName: data.recipientName,
      recipientPhone: data.recipientPhone,
      recipientAddress: data.recipientAddress,
      unitPrice: pricing.unitPrice,
      totalAmount: pricing.totalAmount,
      depositAmount: pricing.depositAmount,
      remainingAmount: pricing.remainingAmount,
      reservationId: data.reservationId,
      catalogOrderId: catalogOrder?.id ?? null,
      envoiId: data.envoiId || null,
      containerId: data.containerId || null,
      history: {
        create: [{ status: "REGISTERED", note: "Colis enregistré" }],
      },
    },
  });

  if (data.reservationId) {
    await prisma.reservation.update({
      where: { id: data.reservationId },
      data: { status: "RECEIVED" },
    });
  }

  // Pas de WhatsApp automatique à l'enregistrement.
  // Le staff envoie l'avis de réception manuellement depuis la page Shipping Mark
  // une fois tous les colis de la journée enregistrés (action sendReceptionNotice).
  // Les clients qui ont un compte avec email reçoivent l'avis par email tout de
  // suite, après la réponse (l'envoi SMTP ne ralentit pas l'enregistrement).
  after(() => emailReceptionForShipments([shipment.id]).then(() => undefined));

  if (catalogOrder) {
    // La commande passe en « Expédiée » dès le premier colis créé
    if (catalogOrder.status !== "SHIPPED") {
      await prisma.catalogOrder.update({ where: { id: catalogOrder.id }, data: { status: "SHIPPED" } });
    }
    // Demande passée sans compte puis expédiée à un client enregistré : on la
    // rattache à son espace (« Mes commandes »).
    const orderClientId = catalogOrder.clientId ?? client?.id ?? null;
    if (!catalogOrder.clientId && orderClientId) {
      await prisma.catalogOrder.update({ where: { id: catalogOrder.id }, data: { clientId: orderClientId } });
    }
    if (orderClientId) {
      await notifyInApp({
        userId: orderClientId,
        template: "catalog_order_shipped",
        title: "Votre commande est expédiée",
        body: `Commande ${catalogOrder.reference} : colis ${trackingNumber} enregistré. Suivez-le en temps réel.`,
        link: `/tracking/${trackingNumber}`,
      });
    }
    revalidatePath("/dashboard/orders");
    revalidatePath("/staff/orders");
    revalidatePath("/admin/orders");
    revalidatePath(`/staff/orders/${catalogOrder.id}`);
  } else if (client?.id) {
    const tpl = inAppShipmentCreated({
      trackingNumber,
      mode: TRANSPORT_MODE_LABELS[data.mode as TransportMode],
    });
    await notifyInApp({ userId: client.id, template: "shipment_created", ...tpl });
  }

  revalidatePath("/staff/shipments");
  revalidatePath("/admin/shipments");
  revalidatePath("/dashboard");
  // Un colis rattaché à un envoi consomme la capacité du calendrier d'envoi lié.
  // On rafraîchit les vues qui l'affichent.
  if (data.envoiId) {
    revalidatePath("/admin/schedules");
    revalidatePath("/staff/schedules");
    revalidatePath("/dashboard/schedules");
    revalidatePath("/dashboard/reservations/new");
  }
  return { success: true, data: { trackingNumber, id: shipment.id } };
}

export async function updateShipmentStatus(input: {
  shipmentId: string;
  status: ShipmentStatus;
  note?: string;
  location?: string;
}): Promise<Result> {
  const session = await requireRole("STAFF", "ADMIN");

  const shipment = await prisma.shipment.findUnique({
    where: { id: input.shipmentId },
    include: { client: true, shippingMark: true },
  });
  if (!shipment) return { success: false, error: "Expédition introuvable." };

  // Si on passe à AVAILABLE_FOR_DELIVERY pour la première fois, on enregistre la date de mise à disposition
  // (point de départ du free-time pour l'entreposage)
  const setAvailableSince =
    input.status === "AVAILABLE_FOR_DELIVERY" && !shipment.availableSinceAt ? new Date() : undefined;

  await prisma.shipment.update({
    where: { id: input.shipmentId },
    data: {
      status: input.status,
      ...(setAvailableSince ? { availableSinceAt: setAvailableSince } : {}),
      history: {
        create: {
          status: input.status,
          note: input.note,
          location: input.location,
          createdBy: session.user.id,
        },
      },
    },
  });

  if (input.status === "AVAILABLE_FOR_DELIVERY") {
    await handleAvailableForDelivery(shipment, input.location);
  }

  // Notification in-app pour le client
  if (shipment.clientId) {
    const tpl =
      input.status === "AVAILABLE_FOR_DELIVERY"
        ? inAppShipmentAvailable({ trackingNumber: shipment.trackingNumber })
        : inAppShipmentStatus({
            trackingNumber: shipment.trackingNumber,
            status: input.status,
            statusLabel: SHIPMENT_STATUS_LABELS[input.status] ?? input.status,
          });
    await notifyInApp({
      userId: shipment.clientId,
      template:
        input.status === "AVAILABLE_FOR_DELIVERY"
          ? "available_for_delivery"
          : `shipment_status_${input.status.toLowerCase()}`,
      ...tpl,
    });
  }

  if (input.status === "DELIVERED") await syncCatalogOrderDelivered(shipment.id);

  // Email automatique du nouveau statut au compte client (si email renseigné)
  if (input.status !== shipment.status && isAutoStatusEmail(input.status)) {
    const status = input.status;
    after(() => emailStatusChange([shipment.id], status).then(() => undefined));
  }

  revalidatePath(`/tracking/${shipment.trackingNumber}`);
  revalidatePath("/staff/shipments");
  revalidatePath("/admin/shipments");
  return { success: true };
}

async function handleAvailableForDelivery(
  shipment: {
    id: string;
    trackingNumber: string;
    shippingMarkId: string | null;
    clientId: string | null;
    clientName: string | null;
    clientPhone: string | null;
    recipientName: string | null;
    recipientPhone: string | null;
    envoiId: string | null;
    totalAmount: number;
    depositAmount: number;
    amountPaid: number;
    remainingAmount: number;
    mode: TransportMode;
    description: string | null;
    destinationCity: string | null;
    shippingMark: { id: string; name: string; phone: string; whatsapp: string | null; email: string | null } | null;
    client: { name: string; whatsapp: string | null; phone: string | null; email: string } | null;
  },
  location?: string,
) {
  const recipientPhone =
    shipment.recipientPhone ||
    (shipment.client ? shipment.client.whatsapp || shipment.client.phone : shipment.clientPhone);
  const recipientName =
    shipment.recipientName || shipment.shippingMark?.name || shipment.client?.name || shipment.clientName || "Destinataire";

  if (!recipientPhone) return;

  // Chercher les autres colis disponibles du même ShippingMark + même Envoi
  const groupedShipments = shipment.shippingMarkId && shipment.envoiId
    ? await prisma.shipment.findMany({
        where: {
          shippingMarkId: shipment.shippingMarkId,
          envoiId: shipment.envoiId,
          status: "AVAILABLE_FOR_DELIVERY",
          id: { not: shipment.id },
        },
        select: { id: true, trackingNumber: true, totalAmount: true, depositAmount: true, amountPaid: true, remainingAmount: true, description: true, mode: true },
      })
    : [];

  // Tous les colis de ce ShippingMark encore en transit (pour informer le client)
  const enTransitShipments = shipment.shippingMarkId
    ? await prisma.shipment.findMany({
        where: {
          shippingMarkId: shipment.shippingMarkId,
          status: { in: ["REGISTERED", "RECEIVED_CHINA", "IN_TRANSIT", "CUSTOMS_CLEARANCE"] },
        },
        select: { trackingNumber: true, envoi: { select: { reference: true } } },
      })
    : [];

  const allAvailableForThisMark = [shipment, ...groupedShipments];
  const allIds = allAvailableForThisMark.map((s) => s.id);

  // Créer/mettre à jour la Facture groupée
  const facture = await getOrCreateFactureForShipments({
    shipmentIds: allIds,
    shippingMarkId: shipment.shippingMarkId ?? undefined,
    clientId: shipment.clientId ?? undefined,
    envoiId: shipment.envoiId ?? undefined,
  });

  const totalPaid = allAvailableForThisMark.reduce((sum, s) => sum + s.amountPaid, 0);
  const totalAmount = allAvailableForThisMark.reduce((sum, s) => sum + s.totalAmount, 0);
  const totalDeposit = allAvailableForThisMark.reduce((sum, s) => sum + s.depositAmount, 0);
  const totalRemaining = Math.max(0, totalAmount - totalPaid);
  const depositPaid = totalPaid >= totalDeposit;

  // Email parallèle au client — un seul email récapitulatif. « Disponible » est un
  // statut : l'adresse des notifications de statut du shipping mark passe en premier.
  const availableEmail = usableEmail(shipment.shippingMark?.email) ?? usableEmail(shipment.client?.email);
  if (availableEmail) {
    const tpl = emailShipmentAvailable({
      recipientName,
      trackingNumber: shipment.trackingNumber,
      totalAmount,
      remainingAmount: totalRemaining,
      pickupAddress: location,
    });
    await sendEmail({
      to: availableEmail,
      subject: tpl.subject,
      html: tpl.html,
      template: "available_for_delivery",
      userId: shipment.clientId ?? undefined,
    });
  }

  if (allAvailableForThisMark.length > 1) {
    // Template multi-colis
    await sendWhatsApp({
      to: recipientPhone,
      body: shipmentsAvailableTemplate({
        recipientName,
        colis: allAvailableForThisMark.map((s) => ({
          trackingNumber: s.trackingNumber,
          description: s.description,
          mode: TRANSPORT_MODE_LABELS[s.mode],
          modeKey: s.mode,
        })),
        factureReference: facture.reference,
        totalAmount,
        amountPaid: totalPaid,
        remainingAmount: totalRemaining,
        depositPaid,
        enTransit: enTransitShipments.map((s) => ({
          trackingNumber: s.trackingNumber,
          envoiReference: s.envoi?.reference ?? null,
        })),
        destinationCity: shipment.destinationCity ?? undefined,
      }),
      template: "available_for_delivery",
      userId: shipment.clientId ?? undefined,
      twilioTemplate: shipmentsAvailableMultiTwilioTemplate({
        recipientName,
        count: allAvailableForThisMark.length,
        factureReference: facture.reference,
        trackingList: trackingListVariable(allAvailableForThisMark.map((s) => s.trackingNumber)),
        totalAmount,
        remainingAmount: totalRemaining,
      }),
    });
  } else {
    // Template colis unique (avec référence facture en note)
    const depositPaidSingle = shipment.amountPaid >= shipment.depositAmount;
    const remainingSingle = Math.max(0, shipment.totalAmount - shipment.amountPaid);
    await sendWhatsApp({
      to: recipientPhone,
      body: shipmentAvailableTemplate({
        recipientName,
        trackingNumber: shipment.trackingNumber,
        remainingAmount: remainingSingle,
        totalAmount: shipment.totalAmount,
        depositPaid: depositPaidSingle,
        pickupAddress: location,
        destinationCity: shipment.destinationCity ?? undefined,
        factureReference: facture.reference,
        enTransit: enTransitShipments.map((s) => ({
          trackingNumber: s.trackingNumber,
          envoiReference: s.envoi?.reference ?? null,
        })),
      }),
      template: "available_for_delivery",
      userId: shipment.clientId ?? undefined,
      twilioTemplate: shipmentAvailableTwilioTemplate({
        recipientName,
        trackingNumber: shipment.trackingNumber,
        factureReference: facture.reference,
        remainingAmount: remainingSingle,
      }),
    });
  }
}

/**
 * Enregistre la pesée vérifiée d'un colis à l'entrepôt Chine.
 * - Si les dimensions sont fournies, recalcule aussi le volumique et le CBM.
 * - Recalcule le prix selon le mode + catégorie et met à jour totals + facture liée.
 * - Trace dans l'historique avec l'écart vs déclaré.
 */
const VerifyWeightSchema = z.object({
  shipmentId: z.string().min(1),
  verifiedWeightKg: z.coerce.number().positive(),
  lengthCm: z.coerce.number().nonnegative().optional(),
  widthCm: z.coerce.number().nonnegative().optional(),
  heightCm: z.coerce.number().nonnegative().optional(),
  volumeCBM: z.coerce.number().nonnegative().optional(),
  note: z.string().max(300).optional(),
});

export async function recordVerifiedWeight(input: unknown): Promise<Result<{ delta: number; newTotal: number }>> {
  const session = await requireRole("STAFF", "ADMIN");
  const parsed = VerifyWeightSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: parsed.error.issues.map((i) => i.message).join(", ") };
  const data = parsed.data;

  const shipment = await prisma.shipment.findUnique({
    where: { id: data.shipmentId },
    include: { facture: true },
  });
  if (!shipment) return { success: false, error: "Colis introuvable." };

  // Si pas de poids déclaré, on enregistre celui actuel comme déclaré pour conserver la trace
  const declaredKg = shipment.declaredWeightKg ?? shipment.weightKg ?? null;

  // Recalcul du prix avec le poids vérifié
  let pricing;
  try {
    pricing = computePrice({
      mode: shipment.mode,
      category: shipment.category,
      pieces: shipment.pieces,
      weightKg: data.verifiedWeightKg,
      lengthCm: data.lengthCm ?? shipment.lengthCm ?? undefined,
      widthCm: data.widthCm ?? shipment.widthCm ?? undefined,
      heightCm: data.heightCm ?? shipment.heightCm ?? undefined,
      volumeCBM: data.volumeCBM ?? shipment.volumeCBM ?? undefined,
      overrideUnitPrice: shipment.unitPrice ?? undefined,
    });
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : "Erreur de calcul." };
  }

  const oldTotal = shipment.totalAmount;
  const newTotal = pricing.totalAmount;
  const delta = newTotal - oldTotal;

  // Le solde restant doit refléter le nouveau total moins ce qui a déjà été encaissé
  const newRemaining = Math.max(0, newTotal - shipment.amountPaid);
  // L'acompte (théorique 50%) suit le nouveau total, mais on conserve celui déjà payé
  const newDeposit = pricing.depositAmount;

  // Statut paiement après recalcul
  let paymentStatus: "UNPAID" | "DEPOSIT_PAID" | "FULLY_PAID" | "REFUNDED" = shipment.paymentStatus;
  if (shipment.amountPaid >= newTotal) paymentStatus = "FULLY_PAID";
  else if (shipment.amountPaid >= newDeposit) paymentStatus = "DEPOSIT_PAID";
  else paymentStatus = "UNPAID";

  const chargeableWeight = pricing.unit === "kg" ? pricing.chargeableQuantity : undefined;

  await prisma.shipment.update({
    where: { id: shipment.id },
    data: {
      declaredWeightKg: declaredKg,
      verifiedWeightKg: data.verifiedWeightKg,
      weightKg: data.verifiedWeightKg,
      weightVerifiedAt: new Date(),
      weightVerifiedById: session.user.id,
      lengthCm: data.lengthCm ?? shipment.lengthCm,
      widthCm: data.widthCm ?? shipment.widthCm,
      heightCm: data.heightCm ?? shipment.heightCm,
      volumeCBM: data.volumeCBM ?? pricing.cbm ?? shipment.volumeCBM,
      volumetricWeight: pricing.volumetricWeight,
      chargeableWeight,
      unitPrice: pricing.unitPrice,
      totalAmount: newTotal,
      depositAmount: newDeposit,
      remainingAmount: newRemaining,
      paymentStatus,
      history: {
        create: {
          status: shipment.status,
          note:
            `Pesée vérifiée : ${data.verifiedWeightKg} kg` +
            (declaredKg != null ? ` (déclaré ${declaredKg} kg, écart ${(data.verifiedWeightKg - declaredKg).toFixed(2)} kg)` : "") +
            (Math.abs(delta) > 0.5
              ? ` · ${delta > 0 ? "+" : ""}${Math.round(delta).toLocaleString("fr-FR")} FCFA`
              : "") +
            (data.note ? ` — ${data.note}` : ""),
          createdBy: session.user.id,
        },
      },
    },
  });

  // Mise à jour de la facture liée si présente
  if (shipment.factureId) {
    const allShipments = await prisma.shipment.findMany({
      where: { factureId: shipment.factureId },
      select: { totalAmount: true, amountPaid: true, depositAmount: true },
    });
    const factTotal = allShipments.reduce((s, x) => s + x.totalAmount, 0);
    const factPaid = allShipments.reduce((s, x) => s + x.amountPaid, 0);
    const factDeposit = allShipments.reduce((s, x) => s + x.depositAmount, 0);
    const factRemaining = Math.max(0, factTotal - factPaid);
    let factStatus: "UNPAID" | "DEPOSIT_PAID" | "FULLY_PAID" | "REFUNDED" = "UNPAID";
    if (factPaid >= factTotal) factStatus = "FULLY_PAID";
    else if (factPaid >= factDeposit) factStatus = "DEPOSIT_PAID";
    await prisma.facture.update({
      where: { id: shipment.factureId },
      data: {
        totalAmount: factTotal,
        depositAmount: factDeposit,
        amountPaid: factPaid,
        remainingAmount: factRemaining,
        status: factStatus,
      },
    });
  }

  revalidatePath(`/staff/shipments/${shipment.id}`);
  revalidatePath(`/admin/shipments/${shipment.id}`);
  revalidatePath("/staff/shipments");
  revalidatePath("/admin/shipments");

  return { success: true, data: { delta, newTotal } };
}

export async function recordShipmentPayment(input: {
  shipmentId: string;
  amount: number;
}): Promise<Result> {
  await requireRole("STAFF", "ADMIN");
  const shipment = await prisma.shipment.findUnique({ where: { id: input.shipmentId } });
  if (!shipment) return { success: false, error: "Expédition introuvable." };

  const newPaid = shipment.amountPaid + input.amount;
  let paymentStatus = shipment.paymentStatus;
  if (newPaid >= shipment.totalAmount) paymentStatus = "FULLY_PAID";
  else if (newPaid >= shipment.depositAmount) paymentStatus = "DEPOSIT_PAID";

  const becameFullyPaid =
    shipment.paymentStatus !== "FULLY_PAID" && paymentStatus === "FULLY_PAID";

  await prisma.shipment.update({
    where: { id: input.shipmentId },
    data: { amountPaid: newPaid, paymentStatus },
  });

  // Crédit auto de la commission partenaire si le colis vient d'être soldé
  if (becameFullyPaid && shipment.referredByPartnerId) {
    try {
      const { creditPartnerCommission } = await import("./partners");
      await creditPartnerCommission(input.shipmentId);
    } catch (err) {
      console.error("[Partner] Erreur crédit commission:", err);
    }
  }

  // Mettre à jour la facture liée si elle existe
  if (shipment.factureId) {
    const facture = await prisma.facture.findUnique({
      where: { id: shipment.factureId },
      select: { amountPaid: true, totalAmount: true, depositAmount: true },
    });
    if (facture) {
      const newFacturePaid = facture.amountPaid + input.amount;
      const newFactureRemaining = Math.max(0, facture.totalAmount - newFacturePaid);
      let factureStatus: "UNPAID" | "DEPOSIT_PAID" | "FULLY_PAID" | "REFUNDED" = "UNPAID";
      if (newFacturePaid >= facture.totalAmount) factureStatus = "FULLY_PAID";
      else if (newFacturePaid >= facture.depositAmount) factureStatus = "DEPOSIT_PAID";
      await prisma.facture.update({
        where: { id: shipment.factureId },
        data: { amountPaid: newFacturePaid, remainingAmount: newFactureRemaining, status: factureStatus },
      });
    }
  }

  revalidatePath("/staff/shipments");
  revalidatePath("/admin/shipments");
  return { success: true };
}

const CustomsSchema = z.object({
  shipmentId: z.string().min(1),
  hsCode: z.string().max(20).optional().nullable(),
  incoterm: z.string().max(10).optional().nullable(),
  countryOfOrigin: z.string().max(2).optional().nullable(),
  declaredCustomsValue: z.coerce.number().nonnegative().optional().nullable(),
});

/**
 * Met à jour les informations douanières d'un colis (HS code, incoterm, origine, valeur douanière).
 */
export async function updateCustomsInfo(input: unknown): Promise<Result> {
  await requireRole("STAFF", "ADMIN");
  const parsed = CustomsSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: parsed.error.issues.map((i) => i.message).join(", ") };

  await prisma.shipment.update({
    where: { id: parsed.data.shipmentId },
    data: {
      hsCode: parsed.data.hsCode ?? null,
      incoterm: parsed.data.incoterm ? parsed.data.incoterm.toUpperCase() : null,
      countryOfOrigin: parsed.data.countryOfOrigin ? parsed.data.countryOfOrigin.toUpperCase() : null,
      declaredCustomsValue: parsed.data.declaredCustomsValue ?? null,
    },
  });

  revalidatePath(`/staff/shipments/${parsed.data.shipmentId}`);
  revalidatePath(`/admin/shipments/${parsed.data.shipmentId}`);
  return { success: true };
}

/**
 * Édition d'un colis après création (correction d'une erreur de saisie).
 *
 * Règles :
 *  - Champs descriptifs (description, pieces, destination*, recipient*)
 *    toujours modifiables tant que le colis existe.
 *  - Champs « pricing-sensitive » (mode, category, weight*, dims, volume) :
 *    modifiables UNIQUEMENT si aucun paiement n'a été reçu (`amountPaid === 0`)
 *    ET si le statut est encore au début (REGISTERED ou RECEIVED). Au-delà,
 *    on bloque pour ne pas perturber la facturation / un envoi déjà parti.
 *  - Si le `mode` change et que le colis est rattaché à un Envoi/Container,
 *    on refuse (le mode du contenant doit rester cohérent ; détachez d'abord).
 *  - Si un champ pricing-sensitive a effectivement bougé, on recalcule
 *    prix unitaire / total / acompte / solde et on met à jour la facture liée.
 *  - Trace systématique dans l'historique avec le diff résumé.
 *
 * Le `trackingNumber` n'est jamais modifié (déjà imprimé sur les étiquettes,
 * QR codes, notifications). Pareil pour `clientId` (changement de propriétaire
 * trop dangereux — passer par suppression + recréation si besoin).
 */
const UpdateShipmentInfoSchema = z.object({
  shipmentId: z.string().min(1),
  // Descriptifs
  description: z.string().max(500).nullable().optional(),
  pieces: z.coerce.number().int().min(1).optional(),
  destinationCity: z.string().max(120).nullable().optional(),
  destinationCountry: z.string().max(120).nullable().optional(),
  recipientName: z.string().max(120).nullable().optional(),
  recipientPhone: z.string().max(40).nullable().optional(),
  recipientAddress: z.string().max(300).nullable().optional(),
  // Pricing-sensitive
  mode: z
    .enum(["AIR_EXPRESS", "AIR_NORMAL", "SEA_LCL", "SEA_FCL", "VEHICLE", "BTP_EQUIPMENT", "STORAGE"])
    .optional(),
  category: z
    .enum(["ORDINARY", "BATTERY", "LIQUID", "COSMETIC", "POWDER", "PHONE", "COMPUTER", "VEHICLE", "BTP", "OTHER"])
    .optional(),
  weightKg: z.coerce.number().nonnegative().nullable().optional(),
  lengthCm: z.coerce.number().nonnegative().nullable().optional(),
  widthCm: z.coerce.number().nonnegative().nullable().optional(),
  heightCm: z.coerce.number().nonnegative().nullable().optional(),
  volumeCBM: z.coerce.number().nonnegative().nullable().optional(),
});

const ALLOW_PRICING_EDIT_STATUSES: ShipmentStatus[] = ["REGISTERED", "RECEIVED_CHINA"];

export async function updateShipmentInfo(input: unknown): Promise<Result<{ recomputed: boolean; newTotal: number }>> {
  const session = await requireRole("STAFF", "ADMIN");
  const parsed = UpdateShipmentInfoSchema.safeParse(input);
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues.map((i) => i.message).join(", ") };
  }
  const data = parsed.data;

  const shipment = await prisma.shipment.findUnique({
    where: { id: data.shipmentId },
    include: { facture: true },
  });
  if (!shipment) return { success: false, error: "Colis introuvable." };

  // Détecte si un champ pricing-sensitive a effectivement changé.
  const pricingChanged =
    (data.mode !== undefined && data.mode !== shipment.mode) ||
    (data.category !== undefined && data.category !== shipment.category) ||
    (data.weightKg !== undefined && data.weightKg !== shipment.declaredWeightKg) ||
    (data.lengthCm !== undefined && data.lengthCm !== shipment.lengthCm) ||
    (data.widthCm !== undefined && data.widthCm !== shipment.widthCm) ||
    (data.heightCm !== undefined && data.heightCm !== shipment.heightCm) ||
    (data.volumeCBM !== undefined && data.volumeCBM !== shipment.volumeCBM) ||
    (data.pieces !== undefined && data.pieces !== shipment.pieces);

  if (pricingChanged) {
    if (shipment.amountPaid > 0) {
      return {
        success: false,
        error:
          "Impossible de modifier le poids/dimensions/mode : un paiement a déjà été enregistré. Annulez le paiement ou passez par une réclamation.",
      };
    }
    if (!ALLOW_PRICING_EDIT_STATUSES.includes(shipment.status)) {
      return {
        success: false,
        error: `Modification du poids/dimensions/mode interdite au statut « ${SHIPMENT_STATUS_LABELS[shipment.status]} ». Repassez le colis en « Reçu en entrepôt » ou enregistrez une réclamation.`,
      };
    }
    if (data.mode !== undefined && data.mode !== shipment.mode && (shipment.envoiId || shipment.containerId)) {
      return {
        success: false,
        error: "Le colis est rattaché à un envoi/conteneur — détachez-le avant de changer le mode de transport.",
      };
    }
  }

  // Recalcul prix si pricing-sensitive a bougé.
  const newMode = (data.mode ?? shipment.mode) as TransportMode;
  const newCategory = (data.category ?? shipment.category) as CargoCategory;
  const newPieces = data.pieces ?? shipment.pieces;
  const newWeight = data.weightKg ?? shipment.declaredWeightKg ?? shipment.weightKg ?? undefined;
  const newLength = data.lengthCm ?? shipment.lengthCm ?? undefined;
  const newWidth = data.widthCm ?? shipment.widthCm ?? undefined;
  const newHeight = data.heightCm ?? shipment.heightCm ?? undefined;
  const newVolume = data.volumeCBM ?? shipment.volumeCBM ?? undefined;

  let pricing: ReturnType<typeof computePrice> | null = null;
  if (pricingChanged) {
    try {
      pricing = computePrice({
        mode: newMode,
        category: newCategory,
        pieces: newPieces,
        weightKg: newWeight ?? undefined,
        lengthCm: newLength ?? undefined,
        widthCm: newWidth ?? undefined,
        heightCm: newHeight ?? undefined,
        volumeCBM: newVolume ?? undefined,
        overrideUnitPrice: shipment.unitPrice ?? undefined,
      });
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : "Erreur de calcul du prix." };
    }
  }

  // Compose un résumé du diff pour l'historique (clarté audit).
  const diffParts: string[] = [];
  if (data.mode !== undefined && data.mode !== shipment.mode) {
    diffParts.push(`mode ${TRANSPORT_MODE_LABELS[shipment.mode]} → ${TRANSPORT_MODE_LABELS[data.mode]}`);
  }
  if (data.category !== undefined && data.category !== shipment.category) {
    diffParts.push(`catégorie ${shipment.category} → ${data.category}`);
  }
  if (data.pieces !== undefined && data.pieces !== shipment.pieces) {
    diffParts.push(`pièces ${shipment.pieces} → ${data.pieces}`);
  }
  if (data.weightKg !== undefined && data.weightKg !== shipment.declaredWeightKg) {
    diffParts.push(`poids ${shipment.declaredWeightKg ?? "—"} → ${data.weightKg ?? "—"} kg`);
  }
  if (data.lengthCm !== undefined && data.lengthCm !== shipment.lengthCm) {
    diffParts.push(`L ${shipment.lengthCm ?? "—"} → ${data.lengthCm ?? "—"}`);
  }
  if (data.widthCm !== undefined && data.widthCm !== shipment.widthCm) {
    diffParts.push(`l ${shipment.widthCm ?? "—"} → ${data.widthCm ?? "—"}`);
  }
  if (data.heightCm !== undefined && data.heightCm !== shipment.heightCm) {
    diffParts.push(`H ${shipment.heightCm ?? "—"} → ${data.heightCm ?? "—"}`);
  }
  if (data.description !== undefined && data.description !== shipment.description) {
    diffParts.push("description modifiée");
  }
  if (data.destinationCity !== undefined && data.destinationCity !== shipment.destinationCity) {
    diffParts.push(`destination ${shipment.destinationCity ?? "—"} → ${data.destinationCity ?? "—"}`);
  }
  if (data.recipientName !== undefined && data.recipientName !== shipment.recipientName) {
    diffParts.push("destinataire modifié");
  }
  if (data.recipientPhone !== undefined && data.recipientPhone !== shipment.recipientPhone) {
    diffParts.push("téléphone destinataire modifié");
  }

  if (diffParts.length === 0) {
    return { success: true, data: { recomputed: false, newTotal: shipment.totalAmount } };
  }

  // Status paiement après recalcul éventuel.
  const newTotal = pricing ? pricing.totalAmount : shipment.totalAmount;
  const newDeposit = pricing ? pricing.depositAmount : shipment.depositAmount;
  const newRemaining = pricing ? Math.max(0, pricing.totalAmount - shipment.amountPaid) : shipment.remainingAmount;
  let paymentStatus: "UNPAID" | "DEPOSIT_PAID" | "FULLY_PAID" | "REFUNDED" = shipment.paymentStatus;
  if (pricing) {
    if (shipment.amountPaid >= newTotal) paymentStatus = "FULLY_PAID";
    else if (shipment.amountPaid >= newDeposit) paymentStatus = "DEPOSIT_PAID";
    else paymentStatus = "UNPAID";
  }
  const chargeableWeight = pricing && pricing.unit === "kg" ? pricing.chargeableQuantity : shipment.chargeableWeight;

  await prisma.shipment.update({
    where: { id: shipment.id },
    data: {
      // Descriptifs (undefined = on ne touche pas ; null OK pour effacer un champ optionnel)
      ...(data.description !== undefined ? { description: data.description } : {}),
      ...(data.pieces !== undefined ? { pieces: data.pieces } : {}),
      ...(data.destinationCity !== undefined ? { destinationCity: data.destinationCity } : {}),
      ...(data.destinationCountry !== undefined ? { destinationCountry: data.destinationCountry } : {}),
      ...(data.recipientName !== undefined ? { recipientName: data.recipientName } : {}),
      ...(data.recipientPhone !== undefined ? { recipientPhone: data.recipientPhone } : {}),
      ...(data.recipientAddress !== undefined ? { recipientAddress: data.recipientAddress } : {}),
      // Pricing-sensitive — appliqués seulement si pricingChanged a passé les gardes ci-dessus.
      ...(pricingChanged
        ? {
            mode: newMode,
            category: newCategory,
            weightKg: newWeight ?? null,
            declaredWeightKg: data.weightKg ?? shipment.declaredWeightKg,
            lengthCm: newLength ?? null,
            widthCm: newWidth ?? null,
            heightCm: newHeight ?? null,
            volumeCBM: pricing?.cbm ?? newVolume ?? null,
            volumetricWeight: pricing?.volumetricWeight ?? shipment.volumetricWeight,
            chargeableWeight,
            unitPrice: pricing?.unitPrice ?? shipment.unitPrice,
            totalAmount: newTotal,
            depositAmount: newDeposit,
            remainingAmount: newRemaining,
            paymentStatus,
          }
        : {}),
      history: {
        create: {
          status: shipment.status,
          note: `Édition : ${diffParts.join(" · ")}`,
          createdBy: session.user.id,
        },
      },
    },
  });

  // Si recalcul + facture liée, on resync la facture.
  if (pricing && shipment.factureId) {
    const all = await prisma.shipment.findMany({
      where: { factureId: shipment.factureId },
      select: { totalAmount: true, amountPaid: true, depositAmount: true },
    });
    const factTotal = all.reduce((s, x) => s + x.totalAmount, 0);
    const factPaid = all.reduce((s, x) => s + x.amountPaid, 0);
    const factDeposit = all.reduce((s, x) => s + x.depositAmount, 0);
    const factRemaining = Math.max(0, factTotal - factPaid);
    let factStatus: "UNPAID" | "DEPOSIT_PAID" | "FULLY_PAID" | "REFUNDED" = "UNPAID";
    if (factPaid >= factTotal) factStatus = "FULLY_PAID";
    else if (factPaid >= factDeposit) factStatus = "DEPOSIT_PAID";
    await prisma.facture.update({
      where: { id: shipment.factureId },
      data: {
        totalAmount: factTotal,
        depositAmount: factDeposit,
        remainingAmount: factRemaining,
        status: factStatus,
      },
    });
  }

  revalidatePath(`/staff/shipments/${shipment.id}`);
  revalidatePath(`/admin/shipments/${shipment.id}`);
  revalidatePath("/staff/shipments");
  revalidatePath("/admin/shipments");
  return { success: true, data: { recomputed: !!pricing, newTotal } };
}

/**
 * Supprime un colis.
 *
 * Deux modes d'appel :
 *  - `deleteShipment(id)`            : compat historique (corbeille rapide depuis la liste)
 *  - `deleteShipment({ id, confirmTrackingNumber })` : confirmation explicite
 *    via saisie du numéro de suivi (utilisé depuis la page détail).
 *
 * Garde-fous :
 *  - réservé STAFF + ADMIN
 *  - refus si le colis est rattaché à un envoi (à détacher d'abord)
 *  - refus si le colis est livré (`DELIVERED`)
 *  - refus si un paiement a déjà été encaissé sur ce colis (`amountPaid > 0`)
 *
 * Effets de bord :
 *  - si le colis fait partie d'une facture, ses montants sont retirés du total
 *    de la facture (le statut de paiement est recalculé). La facture n'est
 *    PAS supprimée même si elle se retrouve à 0 colis — à archiver manuellement.
 *  - l'historique et les documents liés sont supprimés en cascade Prisma.
 */
export async function deleteShipment(
  input: string | { id: string; confirmTrackingNumber?: string },
): Promise<Result> {
  await requireRole("STAFF", "ADMIN");

  const id = typeof input === "string" ? input : input.id;
  const confirmTn = typeof input === "string" ? null : input.confirmTrackingNumber ?? null;

  const shipment = await prisma.shipment.findUnique({
    where: { id },
    select: {
      id: true,
      trackingNumber: true,
      status: true,
      envoiId: true,
      amountPaid: true,
      factureId: true,
      totalAmount: true,
      depositAmount: true,
    },
  });
  if (!shipment) return { success: false, error: "Colis introuvable." };

  if (confirmTn != null && confirmTn.trim().toUpperCase() !== shipment.trackingNumber.toUpperCase()) {
    return {
      success: false,
      error: `Le numéro saisi ne correspond pas. Saisis exactement « ${shipment.trackingNumber} » pour confirmer.`,
    };
  }

  if (shipment.envoiId) {
    return { success: false, error: "Ce colis est rattaché à un envoi. Détachez-le d'abord." };
  }
  if (shipment.status === "DELIVERED") {
    return { success: false, error: "Ce colis est marqué comme livré et ne peut pas être supprimé." };
  }
  if (shipment.amountPaid > 0) {
    return {
      success: false,
      error: `Impossible de supprimer : ${Math.round(shipment.amountPaid).toLocaleString("fr-FR")} FCFA déjà encaissés sur ce colis. Rembourse d'abord.`,
    };
  }

  const factureId = shipment.factureId;

  await prisma.$transaction(async (tx) => {
    await tx.shipment.delete({ where: { id } });

    // Recalcul de la facture liée si présente (ce colis n'est plus dedans)
    if (factureId) {
      const remaining = await tx.shipment.findMany({
        where: { factureId },
        select: { totalAmount: true, amountPaid: true, depositAmount: true },
      });
      const total = remaining.reduce((s, x) => s + x.totalAmount, 0);
      const paid = remaining.reduce((s, x) => s + x.amountPaid, 0);
      const deposit = remaining.reduce((s, x) => s + x.depositAmount, 0);
      let status: "UNPAID" | "DEPOSIT_PAID" | "FULLY_PAID" | "REFUNDED" = "UNPAID";
      if (total > 0 && paid >= total) status = "FULLY_PAID";
      else if (paid >= deposit && deposit > 0) status = "DEPOSIT_PAID";
      await tx.facture.update({
        where: { id: factureId },
        data: { totalAmount: total, depositAmount: deposit, remainingAmount: Math.max(0, total - paid), status },
      });
    }
  });

  revalidatePath("/staff/shipments");
  revalidatePath("/admin/shipments");
  revalidatePath("/dashboard");
  revalidatePath("/staff/shipping-marks");
  return { success: true };
}
