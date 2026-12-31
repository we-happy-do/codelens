export function settleOrder(orderId: string): string {
  return `settled:${orderId}`;
}
