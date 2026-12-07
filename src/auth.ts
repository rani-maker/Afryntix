import NextAuth from "next-auth";
import Credentials from "next-auth/providers/credentials";
import { prisma } from "./lib/prisma";
import { consumeLoginTicket } from "./lib/two-factor";
import type { Role } from "@prisma/client";

declare module "next-auth" {
  interface Session {
    user: {
      id: string;
      email: string;
      name: string;
      role: Role;
      phone?: string | null;
    };
  }
  interface User {
    role?: Role;
    phone?: string | null;
  }
}

export const { handlers, auth, signIn, signOut } = NextAuth({
  // 30 min sans requête → la session expire côté serveur (filet de sécurité
  // si le navigateur est fermé). Le minuteur d'inactivité côté navigateur
  // (src/components/auth/idle-logout.tsx) déconnecte après 30 min sans
  // action humaine, même si la cloche continue d'interroger le serveur.
  session: { strategy: "jwt", maxAge: 30 * 60 },
  pages: { signIn: "/login" },
  providers: [
    // Connexion en deux étapes (voir src/lib/two-factor.ts) : les server actions
    // `startLogin` → `verifyLoginCode` / `confirmTotpEnrollment` vérifient le
    // mot de passe PUIS le code de l'application d'authentification, et remettent
    // un jeton à usage unique (2 min). Ce provider n'accepte que ce jeton : le
    // mot de passe seul n'ouvre jamais de session.
    Credentials({
      name: "credentials",
      credentials: {
        ticket: { label: "Jeton", type: "text" },
      },
      async authorize(creds) {
        const userId = await consumeLoginTicket(String(creds?.ticket ?? ""));
        if (!userId) return null;
        const user = await prisma.user.findUnique({ where: { id: userId } });
        if (!user || !user.active) return null;
        return {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          phone: user.phone,
        };
      },
    }),
  ],
  callbacks: {
    async jwt({ token, user }) {
      if (user) {
        token.userId = user.id;
        token.role = user.role;
        token.phone = user.phone;
      }
      return token;
    },
    async session({ session, token }) {
      if (token && session.user) {
        session.user.id = token.userId as string;
        session.user.role = token.role as Role;
        session.user.phone = (token.phone as string | null | undefined) ?? null;
      }
      return session;
    },
  },
});

// Helpers serveur
export async function requireAuth() {
  const session = await auth();
  if (!session?.user) {
    throw new Error("UNAUTHORIZED");
  }
  return session;
}

export async function requireRole(...roles: Role[]) {
  const session = await requireAuth();
  if (!roles.includes(session.user.role)) {
    throw new Error("FORBIDDEN");
  }
  return session;
}
