"""Offline browser checks against a local `wrangler dev --port 8788`.
Requires Python Playwright and Chromium; all management APIs are fixtures.
No production settings, Notion writes or model generations are performed.
"""
import asyncio, copy, json, os
from pathlib import Path
from playwright.async_api import async_playwright

BASE = os.environ.get('DASHBOARD_TEST_URL', 'http://127.0.0.1:8788')
TOKEN = 'test-browser-admin-token'
EVENT = '10000000-0000-4000-8000-000000000002'
DEPLOYMENT = {'AI_PROVIDER':'compatible','AI_MODEL':'example-model','AI_API_PROTOCOL':'responses','AI_JSON_MODE':'json_schema','AI_CHAT_MAX_TOKENS_FIELD':'max_completion_tokens','AI_BILLING_MODE':'subscription','AI_DAILY_CALL_LIMIT':'20','AI_CALL_USD_LIMIT':'0.1','AI_DAILY_USD_LIMIT':'0.5','AI_TOTAL_USD_LIMIT':'5','AI_MAX_INPUT_BYTES':'12000','AI_MAX_INPUT_TOKENS':'24000','AI_MAX_OUTPUT_TOKENS':'15000','AI_CONVERSATION_TURNS':'4','AI_MEDIA_ENABLED':'true','DEEPSEEK_THINKING':'enabled','DEEPSEEK_REASONING_EFFORT':'high'}

async def check(browser, width, height):
    context = await browser.new_context(viewport={'width':width,'height':height}, locale='zh-CN')
    page = await context.new_page()
    page_errors, csp_errors, writes = [], [], []
    page.on('pageerror', lambda error: page_errors.append(str(error)))
    page.on('console', lambda msg: csp_errors.append(msg.text) if 'Content Security Policy' in msg.text else None)
    state = {'config':{'revision':0,'source':'deployment','effective':copy.deepcopy(DEPLOYMENT),'deployment':copy.deepcopy(DEPLOYMENT),'gateway_base_url':'https://gateway.example/v1','providers':[{'id':'compatible','key_configured':True},{'id':'deepseek','key_configured':True}]}, 'status':{'automatic_replies':True,'configuration_valid':True,'production_approved':True,'provider':'compatible','model':'example-model','protocol':'responses','base_url':'https://gateway.example/v1','provider_key_configured':True,'limits':{'dailyCalls':20,'billingMode':'subscription'},'budgets':[],'jobs':[{'status':'done','count':12},{'status':'failed','count':1}]}}
    job = {'event_id':EVENT,'created_at':1792466000000,'status':'done','phase':'done','reply_comment_id':EVENT,'error_message':'<img src=x onerror="alert(1)">'}
    async def handle(route):
        request = route.request
        if request.headers.get('authorization') != 'Bearer '+TOKEN:
            return await route.fulfill(status=401,json={'error':'unauthorized'})
        path = request.url.split(BASE)[-1]
        body = json.loads(request.post_data) if request.post_data else None
        if body is not None:
            writes.append((path,body))
        if path == '/admin/ai/status': data=state['status']
        elif path == '/admin/ai/config':
            if body:
                if body.get('confirm_profile_change') is not True:
                    return await route.fulfill(status=409,json={'error':'profile_change_confirmation_required'})
                state['config']['revision'] += 1
                state['config']['source']='dashboard'
                state['config']['effective']={**DEPLOYMENT, **body['overrides']}
                state['status'].update(provider='deepseek',model='deepseek-flash',protocol='chat_completions',base_url='https://api.deepseek.com/v1',automatic_replies=False,production_approved=False)
                data={**state['config'],'requires_acceptance':True}
            else: data=state['config']
        elif path.startswith('/admin/ai/models'): data={'models':['deepseek-flash','deepseek-v4-pro']}
        elif path.startswith('/admin/ai/jobs?'): data={'jobs':[job]}
        elif path.startswith('/admin/events'): data={'events':[{'event_id':EVENT,'event_type':'comment.created','status':'record_only','page_id':EVENT,'received_at':'2026-10-20T03:13:31Z'}],'next_cursor':None}
        elif path == '/admin/ai/media': data={'enabled':True,'image_daily_limit':3,'assets':[{'id':'reply:'+EVENT,'kind':'diagram','status':'done','byte_length':14794,'created_at':1792466000000}]}
        elif path == '/admin/ai/notion': data={'selection_enabled':True,'oauth_enabled':True,'connection':{'status':'disconnected','authorized':False}}
        elif path == '/admin/ai/notion/connect': data={'authorization_url':'https://mcp.notion.com/authorize?state=test-state','expires_in':600}
        elif path.startswith('/admin/ai/selection/'): data={'anchor':{'status':'exact','source':'notion_mcp','selectedText':'VSWR'}}
        elif path.startswith('/admin/ai/replies/'): data={'reply':'测试回复','attachment_count':1,'verified_original_discussion':True}
        else: return await route.fulfill(status=404,json={'error':'unexpected_test_route'})
        await route.fulfill(json=data)
    await page.route('**/admin/ai/**',handle)
    await page.route('**/admin/events*',handle)
    response = await page.goto(BASE+'/admin')
    assert "frame-ancestors 'none'" in response.headers['content-security-policy']
    assert await page.locator('#login').evaluate("e => getComputedStyle(e).display") == 'grid', 'Stylesheet must be applied'
    await page.locator('#admin-token').fill('wrong-token')
    await page.locator('#login-button').click()
    await page.get_by_text('管理员令牌无效，请重新输入。',exact=True).wait_for()
    await page.locator('#admin-token').fill(TOKEN)
    await page.locator('#login-button').click()
    await page.locator('#console').wait_for(state='visible')
    assert await page.locator('#admin-token').input_value() == ''
    assert await page.locator('#stat-done').text_content() == '12'
    assert await page.locator('#current-model').text_content() == 'example-model'
    assert await page.evaluate('localStorage.length + sessionStorage.length') == 0
    assert not await context.cookies()
    assert await page.evaluate('document.documentElement.scrollWidth <= innerWidth'), 'Overview overflows viewport'
    await page.screenshot(path=f'/tmp/notion-dashboard-{width}.png',full_page=True)
    await page.locator('[data-view=jobs]').click()
    await page.locator('#jobs-table button').first.click()
    await page.locator('#detail-dialog[open]').wait_for()
    assert '<img' in await page.locator('#detail-body').text_content()
    assert await page.locator('#detail-body img').count() == 0
    await page.locator('#close-detail').click()
    await page.locator('[data-view=settings]').click()
    await page.locator('#connect-notion').click()
    await page.locator('#notion-authorize').wait_for(state='visible')
    assert (await page.locator('#notion-authorize').get_attribute('href')).startswith('https://mcp.notion.com/authorize?')
    await page.locator('#provider').select_option('deepseek')
    assert await page.locator('#model').input_value() == 'deepseek-flash'
    assert await page.locator('#input-price').input_value() == '0.3'
    assert await page.locator('#output-price').input_value() == '1.2'
    assert await page.locator('#effort').input_value() == 'high'
    await page.locator('#load-models').click()
    await page.locator('#notice').filter(has_text='已读取 2 个模型').wait_for()
    assert await page.locator('#model-options option').count() == 2
    await page.locator('#save-config').click()
    await page.locator('#notice').filter(has_text='请先勾选').wait_for()
    await page.locator('#confirm-profile').check()
    await page.locator('#save-config').click()
    await page.locator('#notice').filter(has_text='设置已保存').wait_for()
    submitted=writes[-1][1]['overrides']
    assert submitted['AI_PROVIDER']=='deepseek' and submitted['AI_BILLING_MODE']=='metered'
    assert submitted['AI_CHAT_MAX_TOKENS_FIELD']=='max_tokens'
    assert submitted['DEEPSEEK_REASONING_EFFORT']=='high'
    assert 'API_KEY' not in json.dumps(submitted)
    assert await page.evaluate('document.documentElement.scrollWidth <= innerWidth'), 'Settings overflows viewport'
    await page.screenshot(path=f'/tmp/notion-dashboard-settings-{width}.png',full_page=True)
    await page.locator('[data-view=media]').click()
    assert '程序绘图' in await page.locator('#media-table').text_content()
    await page.locator('[data-view=events]').click()
    await page.get_by_text('查看选区',exact=True).click()
    await page.locator('#detail-dialog[open]').wait_for()
    assert 'VSWR' in await page.locator('#detail-body').text_content()
    await page.locator('#close-detail').click()
    await page.locator('#logout').click()
    assert await page.locator('#console').is_hidden()
    assert not await page.locator('#events-table').text_content()
    await page.reload()
    assert await page.locator('#console').is_hidden()
    assert await page.locator('#admin-token').input_value()==''
    assert not page_errors, page_errors
    assert not csp_errors, csp_errors
    await context.close()
    print(f'{width}px: login/auth, navigation, DeepSeek settings, model discovery, safe rendering, logout and responsive layout passed')

async def main():
    async with async_playwright() as p:
        browser=await p.chromium.launch(executable_path='/usr/bin/chromium',args=['--no-sandbox'])
        await check(browser,1440,1000)
        await check(browser,390,844)
        await browser.close()
if __name__ == '__main__': asyncio.run(main())
