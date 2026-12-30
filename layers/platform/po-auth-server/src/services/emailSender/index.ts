/**
 * Delivery failures never include the recipient or the provider response body. `key` is stable per link or code, so a
 * retried send is deduplicated by a provider that supports it.
 */
export interface IdentityEmailSender {
  send(message: { to: string; subject: string; text: string; key?: string }): Promise<void>;
}

export function unsendboxEmailSender(
  config: { endpoint: string; organizationId: string; apiKey: string; from: string },
  transport: typeof fetch = fetch,
): IdentityEmailSender {
  return {
    async send(message) {
      const response = await transport(
        `${config.endpoint}/api/v1/organizations/${encodeURIComponent(config.organizationId)}/messages/send`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': config.apiKey },
          body: JSON.stringify({
            from: { address: config.from },
            to: [message.to],
            subject: message.subject,
            bodyText: message.text,
            ...(message.key ? { idempotencyKey: message.key } : {}),
          }),
          signal: AbortSignal.timeout(10_000),
        },
      );
      if (response.status !== 201 && response.status !== 202) throw new Error('Identity email delivery failed');
    },
  };
}
