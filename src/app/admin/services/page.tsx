import Link from "next/link";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { ServiceRequestsTable } from "@/components/services/service-requests-table";

export default async function AdminServicesPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string }>;
}) {
  const { q } = await searchParams;
  const search = q?.trim() ?? "";

  const where: Prisma.ServiceRequestWhereInput = search
    ? {
        OR: [
          { reference: { contains: search, mode: "insensitive" } },
          { clientName: { contains: search, mode: "insensitive" } },
          { clientEmail: { contains: search, mode: "insensitive" } },
          { clientPhone: { contains: search, mode: "insensitive" } },
          { message: { contains: search, mode: "insensitive" } },
          { budget: { contains: search, mode: "insensitive" } },
        ],
      }
    : {};

  const requests = await prisma.serviceRequest.findMany({
    where,
    orderBy: { createdAt: "desc" },
    take: 100,
  });

  return (
    <Card>
      <CardHeader className="space-y-3">
        <CardTitle>Demandes de service ({requests.length})</CardTitle>
        <form className="flex gap-2 max-w-md" action="/admin/services">
          <Input
            name="q"
            defaultValue={search}
            placeholder="Référence, demandeur, email, téléphone, message…"
          />
          <Button type="submit" variant="outline">Rechercher</Button>
          {search && (
            <Button asChild variant="ghost">
              <Link href="/admin/services">Effacer</Link>
            </Button>
          )}
        </form>
      </CardHeader>
      <CardContent className="p-0">
        <ServiceRequestsTable
          requests={requests}
          emptyText={search ? `Aucune demande ne correspond à « ${search} ».` : "Aucune demande pour le moment."}
        />
      </CardContent>
    </Card>
  );
}
