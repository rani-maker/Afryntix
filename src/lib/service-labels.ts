import type { ServiceRequestStatus } from "@prisma/client";

export const SERVICE_TYPE_LABELS: Record<string, string> = {
  QUALITY_CONTROL: "Contrôle qualité",
  PURCHASING: "Achat / Sourcing",
  VEHICLE_SALE: "Achat véhicule",
  BTP_SALE: "Achat engin BTP",
  TRADING: "Paiement de facture",
  INTRODUCTION: "Négoce",
};

export const SERVICE_STATUS_LABELS: Record<ServiceRequestStatus, string> = {
  REQUESTED: "Nouvelle",
  IN_PROGRESS: "En cours",
  COMPLETED: "Terminée",
  CANCELLED: "Annulée",
};

export const SERVICE_STATUSES: ServiceRequestStatus[] = ["REQUESTED", "IN_PROGRESS", "COMPLETED", "CANCELLED"];

/** Les réponses sont journalisées dans Notification avec ce modèle (une par demande). */
export function serviceReplyTemplate(requestId: string): string {
  return `service_reply:${requestId}`;
}
