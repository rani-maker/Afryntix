import { createHash, createHmac, randomBytes, timingSafeEqual } from "crypto";
import { cookies } from "next/headers";
import type { Role } from "@prisma/client";
import { prisma } from "./prisma";
import { decryptTotpSecret, hashRecoveryCode, verifyTotp } from "./totp";

/**
 * Double authentification à la connexion, obligatoire pour tous les rôles,
 * par application d'authentification (TOTP).
 *
 * Étape 1 (`startLogin`, server/actions/two-factor.ts) : mot de passe vérifié →
 * défi `LoginChallenge` (10 min). Si le compte n'a pas encore d'application
 * configurée, l'étape 2 commence par l'enrôlement (QR code + confirmation).
 * Étape 2 (`verifyLoginCode` / `confirmTotpEnrollment`) : code à 6 chiffres de
 * l'application, ou code de secours → jeton à usage unique valable 2 min, que le
 * navigateur échange contre la session via `signIn("credentials", { ticket })`.
 * Le provider Credentials n'accepte que ce jeton : le mot de passe seul
 * n'ouvre jamais de session.
 *
 * Appareil de confiance : case « Ne plus demander de code sur cet appareil ».
 * Cookie httpOnly signé (HMAC AUTH_SECRET), lié au compte, à son mot de passe et
 * à son application actuelle : changer le mot de passe ou réinitialiser la 2FA
 * l'invalide.
 */

export const LOGIN_CHALLENGE_EXPIRY_MIN = 10;
export const LOGIN_CODE_MAX_ATTEMPTS = 5;
const TICKET_EXPIRY_MS = 2 * 60_000;

const TRUSTED_COOKIE = "afx_trusted_device";

/** Durée de l'appareil de confiance : plus courte pour l'équipe, qui a accès à tout. */
export function trustedDeviceDays(role: Role): number {
  return role === "ADMIN" || role === "STAFF" ? 7 : 30;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/* ============== Défi de connexion ============== */

type ChallengeRow = Awaited<ReturnType<typeof prisma.loginChallenge.findUnique>>;

/**
 * Relit un défi encore ouvert et compte une tentative (atomiquement, pour que
 * des essais simultanés comptent tous). Renvoie le défi ou un message d'erreur.
 */
export async function takeChallengeAttempt(
  challengeId: string,
): Promise<{ ok: true; row: NonNullable<ChallengeRow> } | { ok: false; error: string }> {
  const row = challengeId ? await prisma.loginChallenge.findUnique({ where: { id: challengeId } }) : null;
  if (!row || row.usedAt || row.verifiedAt) {
    return { ok: false, error: "Session de connexion expirée. Reconnectez-vous." };
  }
  if (row.expiresAt < new Date()) return { ok: false, error: "Délai dépassé. Reconnectez-vous." };
  const counted = await prisma.loginChallenge.updateMany({
    where: { id: row.id, attempts: { lt: LOGIN_CODE_MAX_ATTEMPTS }, usedAt: null, verifiedAt: null },
    data: { attempts: { increment: 1 } },
  });
  if (counted.count === 0) return { ok: false, error: "Trop de tentatives. Reconnectez-vous." };
  return { ok: true, row };
}

export function wrongCodeMessage(attemptsBefore: number): string {
  const remaining = LOGIN_CODE_MAX_ATTEMPTS - attemptsBefore - 1;
  return remaining > 0
    ? `Code incorrect. ${remaining} tentative(s) restante(s).`
    : "Trop de tentatives. Reconnectez-vous.";
}

/** Marque le défi vérifié (une seule fois) ; false si un autre essai l'a déjà fait. */
export async function markChallengeVerified(challengeId: string): Promise<boolean> {
  const res = await prisma.loginChallenge.updateMany({
    where: { id: challengeId, verifiedAt: null, usedAt: null },
    data: { verifiedAt: new Date(), enrollSecret: null },
  });
  return res.count === 1;
}

/**
 * Vérifie un code de l'application (6 chiffres) ou un code de secours pour un
 * compte dont la 2FA est active. Le pas TOTP accepté est enregistré (un même
 * code ne sert qu'une fois) ; un code de secours est retiré de la liste.
 */
export async function checkSecondFactor(
  user: { id: string; totpSecret: string | null; totpLastStep: number | null; totpRecoveryCodes: string[] },
  rawCode: string,
): Promise<"totp" | "recovery" | null> {
  const digits = rawCode.replace(/\s/g, "");
  if (/^\d{6}$/.test(digits)) {
    if (!user.totpSecret) return null;
    let secret: string;
    try {
      secret = decryptTotpSecret(user.totpSecret);
    } catch {
      return null;
    }
    const step = verifyTotp(secret, digits, user.totpLastStep);
    if (step == null) return null;
    // Anti-rejeu : n'accepte que si personne n'a utilisé ce pas entre-temps.
    const saved = await prisma.user.updateMany({
      where: { id: user.id, OR: [{ totpLastStep: null }, { totpLastStep: { lt: step } }] },
      data: { totpLastStep: step },
    });
    return saved.count === 1 ? "totp" : null;
  }

  const hash = hashRecoveryCode(rawCode);
  if (!user.totpRecoveryCodes.includes(hash)) return null;
  const remaining = user.totpRecoveryCodes.filter((h) => h !== hash);
  // Condition sur la liste lue : si deux connexions utilisent le même code en
  // même temps, une seule réussit.
  const saved = await prisma.user.updateMany({
    where: { id: user.id, totpRecoveryCodes: { equals: user.totpRecoveryCodes } },
    data: { totpRecoveryCodes: remaining },
  });
  return saved.count === 1 ? "recovery" : null;
}

/* ============== Jeton d'ouverture de session ============== */

/** Remet un jeton à usage unique pour ouvrir la session. */
export async function issueLoginTicket(userId: string, challengeId?: string): Promise<string> {
  const ticket = randomBytes(32).toString("base64url");
  const data = { ticketHash: sha256(ticket), ticketExpires: new Date(Date.now() + TICKET_EXPIRY_MS) };
  if (challengeId) {
    await prisma.loginChallenge.update({ where: { id: challengeId }, data });
  } else {
    await prisma.loginChallenge.create({
      data: { userId, expiresAt: data.ticketExpires, verifiedAt: new Date(), ...data },
    });
  }
  return ticket;
}

/** Consomme le jeton (une seule fois) et renvoie l'id du compte, ou null. */
export async function consumeLoginTicket(ticket: string): Promise<string | null> {
  if (!ticket || ticket.length < 20) return null;
  const row = await prisma.loginChallenge.findUnique({ where: { ticketHash: sha256(ticket) } });
  if (!row || row.usedAt || !row.verifiedAt || !row.ticketExpires || row.ticketExpires < new Date()) return null;
  const used = await prisma.loginChallenge.updateMany({
    where: { id: row.id, usedAt: null },
    data: { usedAt: new Date() },
  });
  return used.count === 1 ? row.userId : null;
}

/* ============== Appareil de confiance ============== */

type TrustUser = { id: string; passwordHash: string | null; totpEnabledAt: Date | null };

function trustedSignature(user: TrustUser, exp: number): string | null {
  const secret = process.env.AUTH_SECRET;
  if (!secret || !user.passwordHash || !user.totpEnabledAt) return null;
  return createHmac("sha256", secret)
    .update(`trusted-device:${user.id}:${exp}:${user.passwordHash}:${user.totpEnabledAt.getTime()}`)
    .digest("base64url");
}

export async function setTrustedDevice(user: TrustUser & { role: Role }) {
  const days = trustedDeviceDays(user.role);
  const exp = Date.now() + days * 86_400_000;
  const sig = trustedSignature(user, exp);
  if (!sig) return;
  const store = await cookies();
  store.set(TRUSTED_COOKIE, `${user.id}.${exp}.${sig}`, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: days * 86_400,
  });
}

export async function isTrustedDevice(user: TrustUser): Promise<boolean> {
  const store = await cookies();
  const raw = store.get(TRUSTED_COOKIE)?.value;
  if (!raw) return false;
  const [userId, expRaw, sig] = raw.split(".");
  const exp = Number(expRaw);
  if (userId !== user.id || !Number.isFinite(exp) || exp < Date.now() || !sig) return false;
  const expected = trustedSignature(user, exp);
  if (!expected || expected.length !== sig.length) return false;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(sig));
}
