import type { ContactRecord, MessageRecord, Store } from './types';
import { applyStatus } from './types';

export class MemoryStore implements Store {
  readonly messages = new Map<string, MessageRecord>();
  readonly contacts = new Map<string, ContactRecord>();

  async recordSent(r: Parameters<Store['recordSent']>[0]): Promise<void> {
    const existing = this.messages.get(r.wamid) ?? { id: r.wamid, statuses: {} };
    this.messages.set(r.wamid, {
      ...existing,
      to: r.to,
      requestId: r.requestId,
      template: r.template,
      reference: r.reference,
      sentAt: new Date().toISOString(),
    });
  }

  async recordStatus(s: Parameters<Store['recordStatus']>[0]): Promise<void> {
    const existing = this.messages.get(s.wamid) ?? { id: s.wamid, statuses: {} };
    this.messages.set(s.wamid, applyStatus(existing, s));
  }

  async getMessage(wamid: string) {
    return this.messages.get(wamid);
  }

  async isOptedOut(phone: string): Promise<boolean> {
    return this.contacts.get(phone)?.optedOut ?? false;
  }

  async setOptOut(phone: string, optedOut: boolean): Promise<void> {
    const c = this.contacts.get(phone) ?? { id: phone, optedOut: false };
    this.contacts.set(phone, { ...c, optedOut, optOutChangedAt: new Date().toISOString() });
  }

  async recordInbound(phone: string, at: string): Promise<void> {
    const c = this.contacts.get(phone) ?? { id: phone, optedOut: false };
    this.contacts.set(phone, { ...c, lastInboundAt: at });
  }
}
