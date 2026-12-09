"use server";
import bcrypt from "bcryptjs";
import QRCode from "qrcode";
import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { requireRole } from "@/auth";
import { rateLimit, ipFromHeaders } from "@/lib/rate-limit";
import {
  decryptTotpSecret,
  encryptTotpSecret,
  formatSecretForDisplay,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  totpUri,
  verifyTotp,
} from "@/lib/totp";
import {
  LOGIN_CHALLENGE_EXPIRY_MIN,
  checkSecondFactor,
  isTrustedDevice,
  issueLoginTicket,
  markChallengeVerified,
  setTrustedDevice,
  takeChallengeAttempt,
  wrongCodeMessage,
} from "@/lib/two-factor";

type Result<T> = { success: true; data: T } | { success: false; error: string };

export type StartLoginData =
  | { step: "ticket"; ticket: string }
  | { step: "code"; challengeId: string }
  | { step: "enroll"; challengeId: string; qrDataUrl: string; secret: string; accountName: string };

const BAD_CREDENTIALS = "Email ou mot de passe incorrect.";
const TOO_MANY = "Trop de tentatives. Réessayez dans quelques minutes.";

async function clientIp(): Promise<string> {
  try {
    return ipFromHeaders(await headers());
  } catch {
    return "0.0.0.0";
  }
}

/**
 * Étape 1 : email + mot de passe.
 * - compte non administrateur → jeton de session direct (pas de 2FA) ;
 * - appareil de confiance → jeton de session direct ;
 * - administrateur avec application configurée → demande du code à 6 chiffres ;
 * - sinon → configuration de l'application (QR code), obligatoire.
 */
export async function startLogin(input: {
  email: string;
  password: string;
  rememberDevice?: boolean;
}): Promise<Result<StartLoginData>> {
  const email = String(input.email ?? "").trim().toLowerCase();
  const password = String(input.password ?? "");
  if (!email || !password) return { success: false, error: BAD_CREDENTIALS };

  // Anti brute-force : 5 essais / 5 min par (email, IP) + 20 / 5 min par IP.
  // ⚠️ En mémoire (voir lib/rate-limit.ts) : chaque instance compte à part.
  const ip = await clientIp();
  const perPair = rateLimit(`login:${email}|${ip}`, 5, 5 * 60_000);
  const perIp = rateLimit(`login:${ip}`, 20, 5 * 60_000);
  if (!perPair.ok || !perIp.ok) return { success: false, error: TOO_MANY };

  const user = await prisma.user.findUnique({ where: { email } });
  if (!user || !user.passwordHash || !user.active) {
    // Temps de réponse comparable à un vrai bcrypt.compare (pas d'énumération).
    await bcrypt.compare(password, "$2a$10$invalidsaltinvalidsaltinvalidsaltinvalidsaltinvali");
    return { success: false, error: BAD_CREDENTIALS };
  }
  if (!(await bcrypt.compare(password, user.passwordHash))) return { success: false, error: BAD_CREDENTIALS };

  // La double authentification n'est exigée que pour les administrateurs :
  // clients, staff et partenaires se connectent avec le mot de passe seul.
  if (user.role !== "ADMIN") {
    return { success: true, data: { step: "ticket", ticket: await issueLoginTicket(user.id) } };
  }

  const enrolled = !!(user.totpEnabledAt && user.totpSecret);
  if (enrolled && (await isTrustedDevice(user))) {
    return { success: true, data: { step: "ticket", ticket: await issueLoginTicket(user.id) } };
  }

  // Un seul défi ouvert à la fois par compte.
  await prisma.loginChallenge.updateMany({
    where: { userId: user.id, usedAt: null, verifiedAt: null },
    data: { usedAt: new Date() },
  });
  const expiresAt = new Date(Date.now() + LOGIN_CHALLENGE_EXPIRY_MIN * 60_000);

  if (enrolled) {
    const challenge = await prisma.loginChallenge.create({
      data: { userId: user.id, expiresAt, rememberDevice: !!input.rememberDevice },
    });
    return { success: true, data: { step: "code", challengeId: challenge.id } };
  }

  const secret = generateTotpSecret();
  const challenge = await prisma.loginChallenge.create({
    data: {
      userId: user.id,
      expiresAt,
      rememberDevice: !!input.rememberDevice,
      enrollSecret: encryptTotpSecret(secret),
    },
  });
  const qrDataUrl = await QRCode.toDataURL(totpUri(secret, user.email), { margin: 1, width: 220 });
  return {
    success: true,
    data: {
      step: "enroll",
      challengeId: challenge.id,
      qrDataUrl,
      secret: formatSecretForDisplay(secret),
      accountName: user.email,
    },
  };
}

/** Étape 2 (application déjà configurée) : code à 6 chiffres ou code de secours. */
export async function verifyLoginCode(input: {
  challengeId: string;
  code: string;
}): Promise<Result<{ ticket: string; usedRecoveryCode: boolean; recoveryCodesLeft: number }>> {
  if (!rateLimit(`login-code:${await clientIp()}`, 30, 5 * 60_000).ok) return { success: false, error: TOO_MANY };

  const taken = await takeChallengeAttempt(String(input.challengeId ?? ""));
  if (!taken.ok) return { success: false, error: taken.error };
  const { row } = taken;
  if (row.enrollSecret) return { success: false, error: "Configurez d'abord votre application." };

  const user = await prisma.user.findUnique({ where: { id: row.userId } });
  if (!user || !user.active || !user.totpEnabledAt) {
    return { success: false, error: "Session de connexion expirée. Reconnectez-vous." };
  }
  const factor = await checkSecondFactor(user, String(input.code ?? "").trim());
  if (!factor) return { success: false, error: wrongCodeMessage(row.attempts) };
  if (!(await markChallengeVerified(row.id))) return { success: false, error: "Ce code a déjà été utilisé." };

  if (row.rememberDevice) await setTrustedDevice(user);
  const recoveryCodesLeft = user.totpRecoveryCodes.length - (factor === "recovery" ? 1 : 0);
  return {
    success: true,
    data: {
      ticket: await issueLoginTicket(user.id, row.id),
      usedRecoveryCode: factor === "recovery",
      recoveryCodesLeft,
    },
  };
}

/**
 * Étape 2 (première configuration) : le code saisi prouve que l'application a
 * bien enregistré le secret. Active la 2FA, crée les codes de secours (montrés
 * une seule fois) et remet le jeton de session.
 */
export async function confirmTotpEnrollment(input: {
  challengeId: string;
  code: string;
}): Promise<Result<{ ticket: string; recoveryCodes: string[] }>> {
  if (!rateLimit(`login-code:${await clientIp()}`, 30, 5 * 60_000).ok) return { success: false, error: TOO_MANY };

  const taken = await takeChallengeAttempt(String(input.challengeId ?? ""));
  if (!taken.ok) return { success: false, error: taken.error };
  const { row } = taken;
  if (!row.enrollSecret) return { success: false, error: "Session de connexion expirée. Reconnectez-vous." };

  const code = String(input.code ?? "").replace(/\s/g, "");
  let secret: string;
  try {
    secret = decryptTotpSecret(row.enrollSecret);
  } catch {
    return { success: false, error: "Session de connexion expirée. Reconnectez-vous." };
  }
  const step = verifyTotp(secret, code);
  if (step == null) return { success: false, error: wrongCodeMessage(row.attempts) };

  const user = await prisma.user.findUnique({ where: { id: row.userId } });
  if (!user || !user.active) return { success: false, error: "Compte désactivé." };
  if (user.totpEnabledAt) {
    return { success: false, error: "Une application est déjà configurée pour ce compte. Reconnectez-vous." };
  }
  if (!(await markChallengeVerified(row.id))) return { success: false, error: "Ce code a déjà été utilisé." };

  const recoveryCodes = generateRecoveryCodes();
  const enabled = await prisma.user.update({
    where: { id: user.id },
    data: {
      totpSecret: encryptTotpSecret(secret),
      totpEnabledAt: new Date(),
      totpLastStep: step,
      totpRecoveryCodes: recoveryCodes.map(hashRecoveryCode),
    },
  });
  await prisma.auditLog
    .create({ data: { userId: user.id, action: "2FA_ENABLED", entity: "User", entityId: user.id } })
    .catch(() => undefined);

  if (row.rememberDevice) await setTrustedDevice(enabled);
  return { success: true, data: { ticket: await issueLoginTicket(user.id, row.id), recoveryCodes } };
}

/**
 * ADMIN : réinitialise la double authentification d'un compte (téléphone perdu,
 * codes de secours épuisés). À la prochaine connexion, la personne configure à
 * nouveau son application. Les appareils de confiance sont invalidés.
 */
export async function resetUserTwoFactor(userId: string): Promise<Result<null>> {
  const session = await requireRole("ADMIN");
  if (userId === session.user.id) {
    return { success: false, error: "Vous ne pouvez pas réinitialiser votre propre 2FA : demandez à un autre admin." };
  }
  await prisma.$transaction([
    prisma.user.update({
      where: { id: userId },
      data: { totpSecret: null, totpEnabledAt: null, totpLastStep: null, totpRecoveryCodes: [] },
    }),
    prisma.loginChallenge.updateMany({ where: { userId, usedAt: null }, data: { usedAt: new Date() } }),
  ]);
  await prisma.auditLog
    .create({
      data: { userId: session.user.id, action: "2FA_RESET", entity: "User", entityId: userId },
    })
    .catch(() => undefined);
  revalidatePath("/admin/staff");
  revalidatePath("/admin/clients");
  return { success: true, data: null };
}
