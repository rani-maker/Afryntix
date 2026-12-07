import { prisma } from "@/lib/prisma";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ServiceRequestsTable } from "@/components/services/service-requests-table";

export default async function StaffServicesPage() {
  const requests = await prisma.serviceRequest.findMany({
    orderBy: [{ status: "asc" }, { createdAt: "desc" }],
    take: 100,
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle>Demandes de service ({requests.length})</CardTitle>
      </CardHeader>
      <CardContent className="p-0">
        <ServiceRequestsTable requests={requests} emptyText="Aucune demande pour le moment." />
      </CardContent>
    </Card>
  );
}
