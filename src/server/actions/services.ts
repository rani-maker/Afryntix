"use server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { auth, requireRole } from "@/auth";
import { generateReference } from "@/lib/utils";
import { revalidatePath } from "next/cache";
import { sendEmail, emailServiceReply, TEAM_EMAIL } from "@/lib/email";
import { SERVICE_TYPE_LABELS, serviceReplyTemplate } from "@/lib/service-labels";
import type { ServiceType, ServiceRequestStatus } from "@prisma/client";

type Result<T = unknown> = { success: true; data?: T } | { success: false; error: string };

const ServiceSchema = z.object({
  type: z.enum(["QUALITY_CONTROL", "PURCHASING", "VEHICLE_SALE", "BTP_SALE", "TRADING", "INTRODUCTION"]),
  clientName: z.string().min(2),
  clientEmail: z.string().email().optional().or(z.literal("")),
  clientPhone: z.string().min(6),
  message: z.string().min(5),
  budget: z.string().optional(),
});

export async function createServiceRequest(input: unknown): Promise<Result<{ reference: string }>> {
  const session = await auth();
  const parsed = ServiceSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: parsed.error.issues.map((i) => i.message).join(", ") };

  let reference = generateReference("SVC");
  for (let i = 0; i < 5; i++) {
    const exists = await prisma.serviceRequest.findUnique({ where: { reference } });
    if (!exists) break;
    reference = generateReference("SVC");
  }

  await prisma.serviceRequest.create({
    data: {
      reference,
      type: parsed.data.type as ServiceType,
      // Les coordonnées saisies dans le formulaire priment : le compte connecté
      // ne sert que si le champ est vide (avant, l'email tapé était ignoré et la
      // réponse partait vers l'adresse du compte).
      clientName: parsed.data.clientName.trim() || session?.user?.name || parsed.data.clientName,
      clientEmail: parsed.data.clientEmail?.trim().toLowerCase() || session?.user?.email || null,
      clientPhone: parsed.data.clientPhone,
      message: parsed.data.message,
      budget: parsed.data.budget,
    },
  });
  revalidatePath("/admin/services");
  revalidatePath("/staff/services");
  return { success: true, data: { reference } };
}

export async function updateServiceStatus(input: {
  id: string;
  status: ServiceRequestStatus;
  notes?: string;
}): Promise<Result> {
  const session = await requireRole("STAFF", "ADMIN");
  await prisma.serviceRequest.update({
    where: { id: input.id },
    data: {
      status: input.status,
      notes: input.notes,
      handledById: session.user.id,
    },
  });
  revalidateServices();
  return { success: true };
}

function revalidateServices() {
  revalidatePath("/admin/services");
  revalidatePath("/staff/services");
}

/** Première réponse à une demande nouvelle → elle passe « En cours ». */
async function markInProgress(id: string, staffId: string) {
  await prisma.serviceRequest.updateMany({
    where: { id, status: "REQUESTED" },
    data: { status: "IN_PROGRESS", handledById: staffId },
  });
}

/**
 * Répond au demandeur par email (STAFF + ADMIN). Le client peut répondre
 * directement : reply-to = boîte de l'équipe. La réponse est journalisée
 * (Notification, modèle `service_reply:<id>`) pour garder l'historique.
 */
export async function replyToServiceRequestByEmail(input: {
  id: string;
  message: string;
}): Promise<Result<{ status: "SENT" | "QUEUED" | "FAILED"; error?: string }>> {
  const session = await requireRole("STAFF", "ADMIN");
  const message = String(input.message ?? "").trim();
  if (message.length < 2) return { success: false, error: "Le message est vide." };
  if (message.length > 5000) return { success: false, error: "Message trop long (5 000 caractères max)." };

  const request = await prisma.serviceRequest.findUnique({ where: { id: input.id } });
  if (!request) return { success: false, error: "Demande introuvable." };
  if (!request.clientEmail) {
    return { success: false, error: "Ce client n'a pas laissé d'adresse email : répondez par WhatsApp." };
  }

  const mail = emailServiceReply({
    recipientName: request.clientName,
    reference: request.reference,
    serviceLabel: SERVICE_TYPE_LABELS[request.type] ?? request.type,
    message,
  });
  const notification = await sendEmail({
    to: request.clientEmail,
    subject: mail.subject,
    html: mail.html,
    text: mail.text,
    template: serviceReplyTemplate(request.id),
    replyTo: TEAM_EMAIL,
    // Copie cachée à l'équipe : un envoi SMTP n'apparaît pas dans « Envoyés ».
    bcc: TEAM_EMAIL,
  });
  // sendEmail renvoie la ligne créée (QUEUED) : on relit le statut final.
  const final = await prisma.notification.findUnique({ where: { id: notification.id } });
  const status = final?.status ?? "QUEUED";
  if (status === "FAILED") {
    return { success: true, data: { status, error: final?.error ?? "Erreur d'envoi inconnue." } };
  }
  await markInProgress(request.id, session.user.id);
  revalidateServices();
  return { success: true, data: { status: status as "SENT" | "QUEUED" } };
}

/**
 * Journalise une réponse faite par WhatsApp. L'envoi lui-même se fait depuis le
 * WhatsApp de l'équipe (lien wa.me pré-rempli) : un message libre envoyé par
 * l'API Twilio serait refusé hors de la fenêtre de 24 h ouverte par le client.
 */
export async function logServiceWhatsAppReply(input: { id: string; message: string }): Promise<Result> {
  const session = await requireRole("STAFF", "ADMIN");
  const request = await prisma.serviceRequest.findUnique({ where: { id: input.id } });
  if (!request) return { success: false, error: "Demande introuvable." };
  await prisma.notification.create({
    data: {
      to: request.clientPhone,
      body: String(input.message ?? "").slice(0, 5000),
      template: serviceReplyTemplate(request.id),
      channel: "WHATSAPP",
      status: "SENT",
      providerId: "wa.me",
      sentAt: new Date(),
    },
  });
  await markInProgress(request.id, session.user.id);
  revalidateServices();
  return { success: true };
}
