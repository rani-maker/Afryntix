import type { ServiceRequest } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { formatDateTime } from "@/lib/utils";
import { toWhatsAppNumber } from "@/lib/facture-link";
import { SERVICE_STATUS_LABELS, SERVICE_TYPE_LABELS, serviceReplyTemplate } from "@/lib/service-labels";
import { ServiceRequestActions, type ServiceReplyLog } from "./service-request-actions";

/** Tableau des demandes de service (staff et admin) avec réponse email / WhatsApp. */
export async function ServiceRequestsTable({
  requests,
  emptyText,
}: {
  requests: ServiceRequest[];
  emptyText: string;
}) {
  const templates = requests.map((r) => serviceReplyTemplate(r.id));
  const logs = templates.length
    ? await prisma.notification.findMany({
        where: { template: { in: templates } },
        orderBy: { createdAt: "desc" },
        select: { id: true, template: true, channel: true, to: true, status: true, body: true, error: true, createdAt: true },
      })
    : [];
  const repliesByTemplate = new Map<string, ServiceReplyLog[]>();
  for (const l of logs) {
    const list = repliesByTemplate.get(l.template) ?? [];
    list.push({
      id: l.id,
      channel: l.channel,
      to: l.to,
      status: l.status,
      body: l.body,
      error: l.error,
      createdAt: l.createdAt.toISOString(),
    });
    repliesByTemplate.set(l.template, list);
  }

  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Référence</TableHead>
          <TableHead>Type</TableHead>
          <TableHead>Demandeur</TableHead>
          <TableHead>Message</TableHead>
          <TableHead>Budget</TableHead>
          <TableHead>Statut</TableHead>
          <TableHead>Reçu</TableHead>
          <TableHead className="text-right">Actions</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {requests.length === 0 ? (
          <TableRow>
            <TableCell colSpan={8} className="text-center text-muted-foreground py-6">
              {emptyText}
            </TableCell>
          </TableRow>
        ) : (
          requests.map((r) => {
            const typeLabel = SERVICE_TYPE_LABELS[r.type] ?? r.type;
            const replies = repliesByTemplate.get(serviceReplyTemplate(r.id)) ?? [];
            return (
              <TableRow key={r.id}>
                <TableCell className="font-mono text-xs">{r.reference}</TableCell>
                <TableCell>
                  <Badge variant="info">{typeLabel}</Badge>
                </TableCell>
                <TableCell>
                  <div className="text-sm">{r.clientName}</div>
                  <div className="text-xs text-muted-foreground">
                    {r.clientPhone}
                    {r.clientEmail ? ` • ${r.clientEmail}` : ""}
                  </div>
                </TableCell>
                <TableCell className="max-w-xs">
                  <div className="text-xs line-clamp-3">{r.message}</div>
                </TableCell>
                <TableCell className="text-xs">{r.budget ?? "—"}</TableCell>
                <TableCell>
                  <Badge
                    variant={
                      r.status === "COMPLETED" ? "success" : r.status === "CANCELLED" ? "destructive" : r.status === "IN_PROGRESS" ? "info" : "warning"
                    }
                  >
                    {SERVICE_STATUS_LABELS[r.status]}
                  </Badge>
                  {replies.length === 0 && r.status === "REQUESTED" && (
                    <div className="mt-1 text-[11px] text-amber-700">Sans réponse</div>
                  )}
                </TableCell>
                <TableCell className="text-xs text-muted-foreground">{formatDateTime(r.createdAt)}</TableCell>
                <TableCell className="text-right">
                  <ServiceRequestActions
                    request={{
                      id: r.id,
                      reference: r.reference,
                      typeLabel,
                      clientName: r.clientName,
                      clientEmail: r.clientEmail,
                      clientPhone: r.clientPhone,
                      message: r.message,
                      budget: r.budget,
                      status: r.status,
                    }}
                    waNumber={toWhatsAppNumber(r.clientPhone)}
                    replies={replies}
                  />
                </TableCell>
              </TableRow>
            );
          })
        )}
      </TableBody>
    </Table>
  );
}
