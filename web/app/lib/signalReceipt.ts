export function validReceipt(value: unknown, user: string, id: string) {
  const row = value as { ok?: boolean; userId?: string; deliveryId?: string; receivedAt?: string } | null;
  return row?.ok === true && row.userId === user && row.deliveryId === id && Number.isFinite(Date.parse(row.receivedAt ?? ""));
}
