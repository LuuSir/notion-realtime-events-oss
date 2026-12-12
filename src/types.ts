export interface Env {
  DB: D1Database;
  ADMIN_TOKEN?: string;
  BOOTSTRAP_ENCRYPTION_KEY?: string;
  NOTION_VERIFICATION_TOKEN?: string;
  NOTION_TOKEN?: string;
  NOTION_MCP_TOKEN?: string;
  NOTION_SELECTION_ENABLED?: string;
  NOTION_MCP_OAUTH_ENABLED?: string;
  NOTION_MCP_PUBLIC_URL?: string;
  NOTION_MCP_AUTH?: DurableObjectNamespace;
  NOTION_API_VERSION: string;
  ALLOWED_PAGE_IDS: string;
  ALLOWED_DATABASE_IDS: string;
  IGNORE_BOT_AUTHORS: string;
  TRIGGER_ADAPTERS: string;
  HTTP_FORWARD_URL?: string;
  HTTP_FORWARD_TOKEN?: string;
  DOUBAO_SESSION_MAP?: string;
  PAGE_JOBS?: DurableObjectNamespace;
  AI_ASYNC_ENABLED?: string;
  AUTO_REPLY_ENABLED?: string;
  AI_PROVIDER?: string;
  AI_MODEL?: string;
  AI_BASE_URL?: string;
  AI_API_PROTOCOL?: string;
  AI_API_KEY?: string;
  DEEPSEEK_API_KEY?: string;
  DEEPSEEK_THINKING?: string;
  DEEPSEEK_REASONING_EFFORT?: string;
  AI_INPUT_USD_PER_MILLION?: string;
  AI_OUTPUT_USD_PER_MILLION?: string;
  AI_REQUEST_TIMEOUT_SECONDS?: string;
  AI_JSON_MODE?: string;
  AI_CHAT_MAX_TOKENS_FIELD?: string;
  AI_BILLING_MODE?: string;
  AI_MEDIA_ENABLED?: string;
  AI_IMAGE_BASE_URL?: string;
  AI_IMAGE_SUBSCRIPTION_BASE_URL?: string;
  AI_IMAGE_API_KEY?: string;
  AI_IMAGE_MODEL?: string;
  AI_IMAGE_BILLING_MODE?: string;
  AI_IMAGE_USD_PER_CALL?: string;
  AI_IMAGE_DAILY_LIMIT?: string;
  OPENAI_API_KEY?: string;
  CONTENT_ENCRYPTION_KEY?: string;
  AI_DAILY_CALL_LIMIT?: string;
  AI_DAILY_USD_LIMIT?: string;
  AI_TOTAL_USD_LIMIT?: string;
  AI_CALL_USD_LIMIT?: string;
  AI_MAX_INPUT_BYTES?: string;
  AI_MAX_INPUT_TOKENS?: string;
  AI_MAX_OUTPUT_TOKENS?: string;
  AI_CONVERSATION_TURNS?: string;
}
export interface NotionEvent {
  id: string; type: string; timestamp: string;
  workspace_id: string; subscription_id: string; integration_id: string;
  authors: Array<{id: string; type: 'person' | 'bot' | 'agent'}>;
  entity: {id: string; type: string};
  data?: {page_id?: string; parent?: {id: string; type: string}};
}
export interface EventRow {
  event_id: string; event_type: string; workspace_id: string; entity_id: string;
  entity_type: string; timestamp: string; occurred_at_ms: number; received_at: string;
  status: string; error_message: string | null; error_code: string | null;
  page_id: string | null; comment_id: string | null; discussion_id: string | null;
  subscription_id: string; integration_id: string; authors_json: string;
  parent_id: string | null; parent_type: string | null; attempts: number;
  lease_token: string | null; lease_until: number | null; next_retry_at: number | null;
}
export interface RichText {plain_text?: string; text?: {content: string}; equation?: {expression:string}}
export interface Parent {type: string; page_id?: string; block_id?: string; data_source_id?: string; database_id?: string}
export interface Comment {
  id: string; discussion_id: string; parent: Parent; rich_text: RichText[];
  created_by: {id: string}; created_time: string; last_edited_time: string;
  attachments?: Array<{category:string;file:{url:string;expiry_time?:string}}>;
}
export interface TriggerContext {
  eventId: string; eventType: string; workspaceId: string; pageId: string;
  commentId?: string; discussionId?: string; commentText?: string;
  commentParentId?: string;
  commentAnchor?: import('./selection/parse').CommentAnchor;
  botId?: string;
  discussion?: Array<{id: string; authorId: string; text: string}>;
  pageText: string; eventTime: string; idempotencyKey: string;
  doubaoSessionId?: string;
}
export interface TriggerAdapter {readonly name: string; trigger(context: TriggerContext): Promise<void>}
export class ServiceError extends Error {
  constructor(public code: string, message: string, public retryable = false, public retryAfter = 0) {super(message)}
}
export const idKey = (value: string) => value.replaceAll('-', '').toLowerCase();
export const ids = (value: string) => new Set(value.split(',').map(v => idKey(v.trim())).filter(Boolean));
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isEvent(value: unknown): value is NotionEvent {
  if (!value || typeof value !== 'object') return false;
  const e = value as NotionEvent;
  return uuid.test(e.id) && typeof e.type === 'string' && e.type.length < 100 &&
    typeof e.timestamp === 'string' && Number.isFinite(Date.parse(e.timestamp)) &&
    uuid.test(e.workspace_id) && uuid.test(e.subscription_id) && uuid.test(e.integration_id) &&
    !!e.entity && uuid.test(e.entity.id) && typeof e.entity.type === 'string' &&
    Array.isArray(e.authors) && e.authors.length <= 100 && e.authors.every(a =>
      !!a && uuid.test(a.id) && ['person', 'bot', 'agent'].includes(a.type));
}
export const SUPPORTED = new Set(['comment.created', 'comment.updated', 'page.content_updated']);
