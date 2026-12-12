import {defineConfig} from 'vitest/config';
import {cloudflareTest,readD1Migrations} from '@cloudflare/vitest-plugin';
export default defineConfig({
  plugins:[cloudflareTest({wrangler:{configPath:'./wrangler.jsonc'},miniflare:{bindings:{
    TEST_MIGRATIONS:await readD1Migrations('./migrations'),
    ADMIN_TOKEN:'test-admin-secret',BOOTSTRAP_ENCRYPTION_KEY:'a'.repeat(64),
    NOTION_MCP_PUBLIC_URL:'https://worker.example',AI_IMAGE_SUBSCRIPTION_BASE_URL:'',AI_BASE_URL:'https://gateway.example/v1',AI_CALL_USD_LIMIT:'0.10',
    NOTION_SELECTION_ENABLED:'false',NOTION_MCP_OAUTH_ENABLED:'true',
    NOTION_VERIFICATION_TOKEN:'secret_test_verification_token',NOTION_TOKEN:'test-notion-token',
    ALLOWED_PAGE_IDS:'10000000-0000-4000-8000-000000000003',ALLOWED_DATABASE_IDS:'',
    AI_ASYNC_ENABLED:'false',AUTO_REPLY_ENABLED:'false',AI_MEDIA_ENABLED:'false',AI_PROVIDER:'openai',AI_BILLING_MODE:'metered',AI_JSON_MODE:'json_object',AI_MODEL:'gpt-4.1-mini-2025-04-14',AI_MAX_OUTPUT_TOKENS:'1500',CONTENT_ENCRYPTION_KEY:'b'.repeat(64),OPENAI_API_KEY:'test-openai-key',
  }}})],
  test:{include:['test/**/*.test.ts'],testTimeout:15000,fileParallelism:false},
});
