import {Comment, Env, EventRow, Parent, RichText, ServiceError, TriggerContext, idKey, ids} from './types';
import {readAnchor} from './selection/read';
interface Page {id: string; parent: Parent}
interface Block {id: string; type: string; has_children: boolean; parent?: Parent; [key: string]: unknown}
interface List<T> {results: T[]; has_more: boolean; next_cursor: string | null}
export const plain = (items: RichText[]) => items.map(t => t.plain_text ?? t.text?.content ?? t.equation?.expression ?? '').join('');

/** Only official Notion API endpoints. No cookies or unofficial sessions. */
export class NotionClient {
  private calls = 0;
  private started = Date.now();
  private blocks=new Map<string,Promise<Block>>();
  constructor(private env: Env) {}
  private async get<T>(path: string, query: Record<string,string> = {}): Promise<T> {
    if (!this.env.NOTION_TOKEN) throw new ServiceError('missing_notion_token', 'NOTION_TOKEN Secret has not been configured', true);
    if (++this.calls > 30 || Date.now() - this.started > 22000) throw new ServiceError('context_limit', 'Context exceeded 30 API calls or 22 seconds; narrow the note or retry', true, 30);
    const url = new URL('https://api.notion.com/v1/' + path);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    let response: Response;
    try {
      response = await fetch(url, {headers:{Authorization:`Bearer ${this.env.NOTION_TOKEN}`, 'Notion-Version':this.env.NOTION_API_VERSION}, redirect:'manual', signal:AbortSignal.timeout(6000)});
    } catch {throw new ServiceError('notion_network', 'Notion request failed or timed out', true, 5)}
    if (!response.ok) {
      const retry = response.status === 429 || response.status >= 500;
      const details: Record<number,string> = {401:'Invalid Notion integration token',403:'Integration lacks read-content/read-comments capability',404:'Object not found or not shared with this integration',429:'Notion rate limit exceeded'};
      throw new ServiceError(`notion_${response.status}`, details[response.status] ?? `Notion API returned HTTP ${response.status}`, retry, Number(response.headers.get('Retry-After')) || 5);
    }
    return response.json<T>();
  }
  page(id: string) {return this.get<Page>(`pages/${encodeURIComponent(id)}`)}
  comment(id: string) {return this.get<Comment>(`comments/${encodeURIComponent(id)}`)}
  block(id:string) {
    const key=idKey(id);
    if(!this.blocks.has(key))this.blocks.set(key,this.get<Block>(`blocks/${encodeURIComponent(id)}`));
    return this.blocks.get(key)!;
  }
  me() {return this.get<{id: string}>('users/me')}
  async list<T>(path: string, query: Record<string,string> = {}): Promise<T[]> {
    const results: T[] = []; let cursor: string | undefined;
    const cursors = new Set<string>();
    do {
      const page = await this.get<List<T>>(path, {...query, page_size:'100', ...(cursor ? {start_cursor:cursor} : {})});
      if (!Array.isArray(page.results)) throw new ServiceError('invalid_notion_response','Missing paginated Notion results');
      results.push(...page.results);
      if (results.length > 2000) throw new ServiceError('context_limit','More than 2000 context objects; processing refused to avoid silent truncation');
      cursor = page.has_more ? page.next_cursor ?? undefined : undefined;
      if (page.has_more && !cursor) throw new ServiceError('invalid_notion_response','Missing pagination cursor');
      if (cursor && cursors.has(cursor)) throw new ServiceError('invalid_notion_response','Repeated pagination cursor');
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return results;
  }
  comments(parentId: string) {return this.list<Comment>('comments', {block_id:parentId})}
  async resolvePage(parent: Parent): Promise<string> {
    for (let depth = 0; depth < 12; depth++) {
      if (parent.type === 'page_id' && parent.page_id) return parent.page_id;
      if (parent.type !== 'block_id' || !parent.block_id) break;
      const block = await this.block(parent.block_id);
      if (!block.parent) break;
      parent = block.parent;
    }
    throw new ServiceError('unresolved_comment_parent','Cannot resolve the comment parent block to a page');
  }
  async inScope(pageId: string): Promise<boolean> {
    const pages = ids(this.env.ALLOWED_PAGE_IDS); const databases = ids(this.env.ALLOWED_DATABASE_IDS);
    if (!pages.size && !databases.size) return false;
    let current = pageId;
    for (let depth = 0; depth < 12; depth++) {
      if (pages.has(idKey(current))) return true;
      const {parent} = await this.page(current);
      if (parent.type === 'database_id') return !!parent.database_id && databases.has(idKey(parent.database_id));
      if (parent.type === 'data_source_id' && parent.data_source_id) {
        if (parent.database_id) return databases.has(idKey(parent.database_id));
        const source = await this.get<{parent:Parent}>(`data_sources/${encodeURIComponent(parent.data_source_id)}`);
        return !!source.parent.database_id && databases.has(idKey(source.parent.database_id));
      }
      if (parent.type !== 'page_id' || !parent.page_id) return false;
      current = parent.page_id;
    }
    throw new ServiceError('ancestor_limit','Page ancestry exceeds the scope resolution limit');
  }
  async pageText(pageId: string): Promise<string> {
    const lines: string[] = []; let total = 0; const seen = new Set<string>();
    const visit = async (id: string, depth: number): Promise<void> => {
      if (depth > 12 || seen.has(id)) throw new ServiceError('context_limit','Block nesting or cycle limit exceeded');
      seen.add(id);
      for (const block of await this.list<Block>(`blocks/${encodeURIComponent(id)}/children`)) {
        if (++total > 400) throw new ServiceError('context_limit','Note exceeds 400 blocks; no truncated context was dispatched');
        const data = block[block.type] as {rich_text?: RichText[]; caption?: RichText[];expression?:string} | undefined;
        const text = data?.rich_text ?? data?.caption;
        if (text) lines.push(plain(text));
        if(block.type==='equation'&&data?.expression)lines.push('\\['+data.expression+'\\]');
        // Child pages/databases are separate resources; do not crawl unrelated notes.
        if (block.has_children && !['child_page','child_database','link_to_page'].includes(block.type)) await visit(block.id, depth + 1);
      }
    };
    await visit(pageId, 0);
    return lines.join('\n');
  }
}

export async function buildContext(row: EventRow, env: Env): Promise<TriggerContext | 'out_of_scope' | 'bot'> {
  const client = new NotionClient(env);
  const authors = JSON.parse(row.authors_json) as Array<{id:string;type:string}>;
  if (env.IGNORE_BOT_AUTHORS !== 'false' && authors.length && authors.every(a => a.type !== 'person')) return 'bot';
  const pageId = row.page_id;
  if (!pageId) throw new ServiceError('missing_page_id','Official event did not provide a valid page ID');
  if (!await client.inScope(pageId)) return 'out_of_scope';
  const context: TriggerContext = {eventId:row.event_id,eventType:row.event_type,workspaceId:row.workspace_id,pageId,eventTime:row.timestamp,idempotencyKey:row.event_id,pageText:''};
  let restBlockId:string|undefined;
  if (row.comment_id) {
    const comment = await client.comment(row.comment_id);
    if (idKey(comment.id) !== idKey(row.comment_id)) throw new ServiceError('comment_id_mismatch','Comment response ID differs from the event');
    const resolved = await client.resolvePage(comment.parent);
    if (idKey(resolved) !== idKey(pageId)) throw new ServiceError('page_id_mismatch','API comment parent page differs from event data.page_id');
    const self = await client.me();
    context.botId = self.id;
    if (idKey(comment.created_by.id) === idKey(self.id) || authors.some(a => idKey(a.id) === idKey(self.id))) return 'bot';
    context.commentId = comment.id; context.discussionId = comment.discussion_id;
    context.commentText = plain(comment.rich_text);
    const parentId = comment.parent.block_id ?? comment.parent.page_id;
    if (!parentId) throw new ServiceError('invalid_comment_parent','Comment has no page/block parent');
    context.commentParentId = parentId;
    const siblings = await client.comments(parentId);
    if (!siblings.some(c => c.id === comment.id)) siblings.push(comment);
    context.discussion = siblings.filter(c => c.discussion_id === comment.discussion_id)
      .sort((a,b) => a.created_time.localeCompare(b.created_time))
      .map(c => ({id:c.id,authorId:c.created_by.id,text:plain(c.rich_text)}));
    restBlockId=comment.parent.block_id;
  }
  context.pageText = await client.pageText(pageId);
  if(env.NOTION_SELECTION_ENABLED==='true'&&context.discussionId)context.commentAnchor=await readAnchor(env,client,pageId,context.discussionId,restBlockId);
  if (env.DOUBAO_SESSION_MAP) {
    const map = JSON.parse(env.DOUBAO_SESSION_MAP) as Record<string,string>;
    context.doubaoSessionId = map[pageId] ?? map[idKey(pageId)];
  }
  return context;
}
