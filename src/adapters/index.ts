import {Env, ServiceError, TriggerAdapter, TriggerContext} from '../types';
export class LogAdapter implements TriggerAdapter {
  readonly name = 'log';
  async trigger(context: TriggerContext) {
    console.log(JSON.stringify({event:'notion_event',id:context.eventId,type:context.eventType,page_id:context.pageId,comment_id:context.commentId,discussion_id:context.discussionId,time:context.eventTime}));
  }
}
export class HttpWebhookAdapter implements TriggerAdapter {
  readonly name = 'http';
  constructor(private env: Env) {}
  async trigger(context: TriggerContext) {
    if (!this.env.HTTP_FORWARD_URL || !this.env.HTTP_FORWARD_TOKEN) throw new ServiceError('http_not_configured','HTTP_FORWARD_URL and HTTP_FORWARD_TOKEN Secrets are required',true);
    const url = new URL(this.env.HTTP_FORWARD_URL);
    if (url.protocol !== 'https:' || url.username || url.password) throw new ServiceError('invalid_forward_url','HTTP forwarding requires an HTTPS URL without embedded credentials');
    let response: Response;
    try {
      response = await fetch(url, {method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${this.env.HTTP_FORWARD_TOKEN}`,'Idempotency-Key':context.idempotencyKey},body:JSON.stringify(context),redirect:'manual',signal:AbortSignal.timeout(6000)});
    } catch {throw new ServiceError('trigger_network','HTTP adapter request failed or timed out',true,10)}
    await response.body?.cancel();
    if (!response.ok) throw new ServiceError('trigger_http',`HTTP adapter returned ${response.status}`,response.status===429||response.status>=500,Number(response.headers.get('Retry-After'))||10);
  }
}
/** No official existing-session API has been confirmed. Never calls a Doubao endpoint. */
export class DoubaoAdapter implements TriggerAdapter {
  readonly name = 'doubao';
  async trigger(_context: TriggerContext): Promise<void> {throw new ServiceError('doubao_unsupported','Doubao adapter is disabled pending a confirmed official API')}
}
export function adapters(env: Env): TriggerAdapter[] {
  const names = [...new Set(env.TRIGGER_ADAPTERS.split(',').map(s => s.trim()).filter(Boolean))];
  if (!names.length) throw new ServiceError('empty_adapters','At least one trigger adapter must be configured',true);
  if (names.some(n => !['log','http'].includes(n))) throw new ServiceError('adapter_disabled','Unsupported adapter selected; Doubao is disabled',true);
  return names.map(n => n === 'log' ? new LogAdapter() : new HttpWebhookAdapter(env));
}
