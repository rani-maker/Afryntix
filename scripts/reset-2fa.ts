/**
 * Secours : réinitialise la double authentification d'un compte depuis le
 * serveur (cas d'un admin unique qui a perdu son téléphone ET ses codes de
 * secours). Pour tout autre compte, utiliser le bouton « Réinitialiser » de
 * /admin/staff ou /admin/clients.
 *
 *   npx tsx scripts/reset-2fa.ts adresse@email.com
 */
import { PrismaClient } from "@prisma/client";

async function main() {
  const email = process.argv[2]?.trim().toLowerCase();
  if (!email) {
    console.error("Usage : npx tsx scripts/reset-2fa.ts adresse@email.com");
    process.exit(1);
  }
  const prisma = new PrismaClient();
  try {
    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) {
      console.error(`Aucun compte pour ${email}.`);
      process.exit(1);
    }
    await prisma.$transaction([
      prisma.user.update({
        where: { id: user.id },
        data: { totpSecret: null, totpEnabledAt: null, totpLastStep: null, totpRecoveryCodes: [] },
      }),
      prisma.loginChallenge.updateMany({ where: { userId: user.id, usedAt: null }, data: { usedAt: new Date() } }),
      prisma.auditLog.create({
        data: { userId: null, action: "2FA_RESET_CLI", entity: "User", entityId: user.id },
      }),
    ]);
    console.log(`2FA réinitialisée pour ${user.email} (${user.role}). Nouveau QR code à la prochaine connexion.`);
  } finally {
    await prisma.$disconnect();
  }
}

main();
