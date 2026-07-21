import { env } from "../../config/env.js";

export type ChatwootMessageInput = {
  customerName: string;
  phoneNumber: string;
  content: string;
  sourceId?: string;
};

export class ChatwootAdapter {
  get configured() {
    return Boolean(env.CHATWOOT_BASE_URL && env.CHATWOOT_ACCESS_TOKEN && env.CHATWOOT_ACCOUNT_ID && env.CHATWOOT_INBOX_ID);
  }

  async createConversation(input: ChatwootMessageInput) {
    if (!this.configured) {
      return {
        mode: "mock",
        status: "queued",
        conversationId: `mock-chatwoot-${input.sourceId ?? Date.now()}`,
        content: input.content
      };
    }

    const baseUrl = env.CHATWOOT_BASE_URL!.replace(/\/$/, "");
    const headers = {
      api_access_token: env.CHATWOOT_ACCESS_TOKEN!,
      "content-type": "application/json"
    };
    const contactResponse = await fetch(`${baseUrl}/api/v1/accounts/${env.CHATWOOT_ACCOUNT_ID}/contacts`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        inbox_id: Number(env.CHATWOOT_INBOX_ID),
        name: input.customerName,
        phone_number: input.phoneNumber,
        identifier: input.sourceId ?? input.phoneNumber
      })
    });
    const contact = await contactResponse.json() as { payload?: { contact?: { id?: number } }; id?: number };
    const contactId = contact.payload?.contact?.id ?? contact.id;

    const conversationResponse = await fetch(`${baseUrl}/api/v1/accounts/${env.CHATWOOT_ACCOUNT_ID}/conversations`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        source_id: input.sourceId ?? input.phoneNumber,
        inbox_id: Number(env.CHATWOOT_INBOX_ID),
        contact_id: contactId,
        status: "open"
      })
    });
    const conversation = await conversationResponse.json() as { id?: number };

    await fetch(`${baseUrl}/api/v1/accounts/${env.CHATWOOT_ACCOUNT_ID}/conversations/${conversation.id}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content: input.content, message_type: "outgoing" })
    });

    return {
      mode: "chatwoot",
      status: "sent",
      conversationId: conversation.id,
      content: input.content
    };
  }
}

export const chatwootAdapter = new ChatwootAdapter();
