import type { Server } from "node:http";

export interface ReferenceExternalAppOptions {
  webhookSecret?: string;
  notePrefix?: string;
  maxSkewSeconds?: number;
  fetcher?: typeof fetch;
  manifest?: Record<string, unknown>;
  publicBaseUrl?: string;
  healthy?: boolean;
  disableCallback?: boolean;
  onWebhook?: (payload: unknown) => void;
  onCallback?: (result: unknown) => void;
}

export interface ReferenceDeliveryRecord {
  receivedAt: string;
  eventHeader: string | string[] | undefined;
  deliveryHeader: string | string[] | undefined;
  payload: unknown;
}

export interface ReferenceExternalAppInstance {
  readonly server: Server;
  readonly deliveries: ReferenceDeliveryRecord[];
  readonly callbacks: unknown[];
  setWebhookSecret(nextSecret: string): void;
  start(port?: number, host?: string): Promise<string>;
  close(): Promise<void>;
}

export function loadDefaultManifest(
  manifestPath?: string,
): Record<string, unknown>;

export function createReferenceExternalAppServer(
  options?: ReferenceExternalAppOptions,
): ReferenceExternalAppInstance;

export function signWebhookPayload(
  secret: string,
  timestamp: string,
  rawBody: string,
): string;
