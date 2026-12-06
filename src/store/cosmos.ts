import { CosmosClient, type Container } from '@azure/cosmos';
import type { TokenCredential } from '@azure/identity';
import type { ContactRecord, MessageRecord, Store } from './types';
import { applyStatus } from './types';

/**
 * Cosmos DB (NoSQL) store using Entra ID auth. Containers `messages` and `contacts`, both partitioned on /id.
 * Writes use read-modify-write with ETag checks so concurrent webhook deliveries don't clobber each other.
 */
export class CosmosStore implements Store {
  private readonly messages: Container;
  private readonly contacts: Container;

  constructor(endpoint: string, database: string, credential: TokenCredential) {
    const db = new CosmosClient({ endpoint, aadCredentials: credential }).database(database);
    this.messages = db.container('messages');
    this.contacts = db.container('contacts');
  }

  recordSent(r: Parameters<Store['recordSent']>[0]): Promise<void> {
    return mutate<MessageRecord>(this.messages, r.wamid, { id: r.wamid, statuses: {} }, (m) => ({
      ...m,
      to: r.to,
      requestId: r.requestId,
      template: r.template,
      reference: r.reference,
      sentAt: new Date().toISOString(),
    }));
  }

  recordStatus(s: Parameters<Store['recordStatus']>[0]): Promise<void> {
    return mutate<MessageRecord>(this.messages, s.wamid, { id: s.wamid, statuses: {} }, (m) => applyStatus(m, s));
  }

  async getMessage(wamid: string): Promise<MessageRecord | undefined> {
    const { resource } = await this.messages.item(wamid, wamid).read<MessageRecord>();
    return resource;
  }

  async isOptedOut(phone: string): Promise<boolean> {
    const { resource } = await this.contacts.item(phone, phone).read<ContactRecord>();
    return resource?.optedOut ?? false;
  }

  setOptOut(phone: string, optedOut: boolean): Promise<void> {
    return mutate<ContactRecord>(this.contacts, phone, { id: phone, optedOut: false }, (c) => ({
      ...c,
      optedOut,
      optOutChangedAt: new Date().toISOString(),
    }));
  }

  recordInbound(phone: string, at: string): Promise<void> {
    return mutate<ContactRecord>(this.contacts, phone, { id: phone, optedOut: false }, (c) => ({ ...c, lastInboundAt: at }));
  }
}

async function mutate<T extends { id: string }>(container: Container, id: string, initial: T, fn: (cur: T) => T, attempts = 5) {
  for (let i = 0; i < attempts; i++) {
    const { resource, etag } = await container.item(id, id).read<T>();
    try {
      if (!resource) {
        await container.items.create(fn(initial));
      } else {
        await container.item(id, id).replace(fn(resource), { accessCondition: { type: 'IfMatch', condition: etag! } });
      }
      return;
    } catch (err) {
      const code = (err as { code?: number }).code;
      if (code !== 409 && code !== 412) throw err; // conflict / precondition failed => retry
    }
  }
  throw new Error(`Cosmos write contention on ${container.id}/${id}`);
}
