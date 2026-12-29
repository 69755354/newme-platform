import type { WhatsAppAdEvent } from "./whatsapp-ctwa.mjs";
export interface WhatsAppAdIngestSummary {
  recorded: number; duplicate: number; leads_created: number; attributed: number; queued: number; failed: number; notify_failed?: number; voice_failed?: number; media_failed?: number;
}
export function organicLeadsEnabled(env?: Record<string, string | undefined>): boolean;
export function internalNumberKeys(env?: Record<string, string | undefined>): Set<string>;
export function adLeadsEnabled(env?: Record<string, string | undefined>): boolean;
export function recordWhatsAppAdEvents(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: { from?: (table: string) => any; rpc: (name: string, args: Record<string, unknown>) => PromiseLike<{ data: Record<string, unknown> | null; error: unknown }> },
  events: WhatsAppAdEvent[], options?: { createOrganic?: boolean; internalKeys?: Set<string> },
): Promise<WhatsAppAdIngestSummary>;

export interface WhatsAppSalesEvent {
  channel_id: string; waba_id: string; phone_number_id: string; customer_phone: string;
  direction: "inbound" | "outbound"; source: "messages" | "smb_message_echoes"; message_id: string; message_type: string;
  body: string | null; body_kind: "text" | "media" | "other"; occurred_at: string;
}
export interface WhatsAppSalesSummary { recorded: number; duplicate: number; linked: number; internal: number; rejected: number; failed: number }
export interface ChannelPartition<C> { intake: C[]; sales: C[]; rejected: number; missing: number }
export function salesChannelsEnabled(env?: Record<string, string | undefined>): boolean;
export function partitionChannelsByPurpose<C>(channels: C[]): ChannelPartition<C>;
export function extractWhatsAppSalesEvents(payload: unknown, salesChannels: unknown[], now?: number): WhatsAppSalesEvent[];
export function recordSalesEventsForRoute(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: { from?: (table: string) => any; rpc: (name: string, args: Record<string, unknown>) => PromiseLike<{ data: Record<string, unknown> | null; error: unknown }> },
  events: WhatsAppSalesEvent[],
): Promise<WhatsAppSalesSummary>;
export interface WhatsAppSalesHistoryParsed {
  messages: Array<Omit<WhatsAppSalesEvent, "channel_id" | "source">>; declined: number; no_phone: number; skipped_group: number;
}
export interface WhatsAppSalesHistorySummary { messages: number; inserted: number; duplicate: number; rejected: number; failed: number }
export function extractWhatsAppSalesHistory(payload: unknown, salesChannels: unknown[], now?: number): WhatsAppSalesHistoryParsed;
export function recordSalesHistoryForRoute(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: { from?: (table: string) => any; rpc: (name: string, args: Record<string, unknown>) => PromiseLike<{ data: Record<string, unknown> | null; error: unknown }> },
  messages: WhatsAppSalesHistoryParsed["messages"],
): Promise<WhatsAppSalesHistorySummary>;
