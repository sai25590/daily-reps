import { param } from '../card/card';
import type { Member } from '../pact/model';
import type { Store } from '../store/types';
import type { OutboundNotification } from '../whatsapp/types';

/** The Utility templates for messages the app starts (README 1.2). Names as approved in WhatsApp Manager. */
export interface NoticeTemplates {
  language: string;
  partnerUpdate: string;
  eveningReminder: string;
  weeklySummary: string;
}

export type Enqueue = (id: string, n: OutboundNotification) => Promise<unknown>;

/**
 * Meta delivers free-form text only within 24 hours of the person's last message to the number. Inside that,
 * notices go as text (free, and can have line breaks); outside it they need an approved template.
 * Half an hour is kept spare so a message queued just before the window closes still goes through.
 */
const WINDOW_MS = 23.5 * 3600_000;

export interface TemplateNotice {
  name: string;
  /** Body variables {{1}}, {{2}}, …: already on one line and short enough. */
  params: string[];
  /** Quick-reply button payloads, in button order. */
  buttons?: string[];
}

export class Notifier {
  constructor(
    private readonly store: Pick<Store, 'getContact'>,
    private readonly enqueue: Enqueue,
    readonly templates: NoticeTemplates,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Whether the member messaged the number recently enough to get plain text. */
  async inWindow(member: Member): Promise<boolean> {
    const last = (await this.store.getContact(member.phone))?.lastInboundAt;
    return !!last && this.now().getTime() - Date.parse(last) < WINDOW_MS;
  }

  /** Send `text` if the member is in the 24-hour window, else the template. `id` makes it go once. */
  async send(id: string, member: Member, text: string, template: TemplateNotice): Promise<'text' | 'template'> {
    if (await this.inWindow(member)) {
      await this.enqueue(id, { requestId: id, to: member.phone, reference: id, text });
      return 'text';
    }
    const components: unknown[] = [{ type: 'body', parameters: template.params.map((t) => ({ type: 'text', text: t })) }];
    (template.buttons ?? []).forEach((payload, i) =>
      components.push({ type: 'button', sub_type: 'quick_reply', index: String(i), parameters: [{ type: 'payload', payload }] }),
    );
    await this.enqueue(id, { requestId: id, to: member.phone, reference: id, template: { name: template.name, language: this.templates.language, components } });
    return 'template';
  }

  /**
   * "Hi {{1}}, there is an update from your workout pact: {{2}}. Reply to this message to see how the week is going."
   * `news` is one sentence, e.g. "Sai finished Wednesday ✅".
   */
  update(id: string, member: Member, news: string) {
    const line = param(news.replace(/[.!\s]+$/, ''), 600, 'something changed');
    return this.send(id, member, `📣 ${news}`, { name: this.templates.partnerUpdate, params: [param(member.name, 40, 'there'), line] });
  }
}
