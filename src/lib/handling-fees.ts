import type { TransportMode } from "@prisma/client";
import { formatXOF } from "./utils";

/**
 * Frais de magasinage portés sur les factures (reçus) :
 * - maritime (groupage LCL) : 2 000 FCFA par m³ ;
 * - aérien (express et normal) : 1 000 FCFA par colis (un colis = un n° de suivi).
 * Les autres modes (FCL, véhicule, équipement BTP, entreposage) n'en ont pas.
 * Ils s'ajoutent au montant du transport sur la facture, sans être stockés sur le colis.
 */
export const SEA_HANDLING_PER_CBM = 2000;
export const AIR_HANDLING_PER_PARCEL = 1000;

export function shipmentHandlingFee(s: {
  mode: TransportMode;
  volumeCBM: number | null;
}): { amount: number; label: string } | null {
  switch (s.mode) {
    case "SEA_LCL": {
      const cbm = s.volumeCBM ?? 0;
      if (cbm <= 0) return null;
      return {
        amount: Math.round(cbm * SEA_HANDLING_PER_CBM),
        label: `${cbm.toLocaleString("fr-FR", { maximumFractionDigits: 3 })} m³ × ${formatXOF(SEA_HANDLING_PER_CBM)}`,
      };
    }
    case "AIR_EXPRESS":
    case "AIR_NORMAL":
      return { amount: AIR_HANDLING_PER_PARCEL, label: `1 colis × ${formatXOF(AIR_HANDLING_PER_PARCEL)}` };
    default:
      return null;
  }
}
