import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { createApp } from '../app.mjs';

async function summaryEndpoint(t, transport, textModel) {
  const token = randomBytes(32).toString('hex');
  const app = createApp({accessToken:token, openaiKey:'mock', transport, textModel});
  const ready = once(app,'listening');
  app.listen(0,'127.0.0.1');
  await ready;
  t.after(() => new Promise(resolve => app.close(resolve)));
  return body => fetch(`http://127.0.0.1:${app.address().port}/summary`, {
    method:'POST', headers:{Authorization:'Bearer '+token, 'Content-Type':'application/json'},
    body:JSON.stringify(body),
  });
}

const counted = (input_tokens) => Response.json({object:'response.input_tokens',input_tokens});
const capped = () => Response.json({status:'incomplete',incomplete_details:{reason:'max_output_tokens'}});
const isCount = (url) => url.endsWith('/input_tokens');
const result = Response.json({status:'completed',output:[{type:'message',content:[{
  type:'output_text',text:JSON.stringify({markdown:'# 결과',questions:[]}),
}]}]});

test('a 74K meeting is sent to the configured model without truncating its beginning or supplement', async t => {
  const seen = [];
  const call = await summaryEndpoint(t, async (url,request) => {
    seen.push(JSON.parse(request.body));
    return isCount(url) ? counted(50_000) : result.clone();
  });
  const context = '첫 발언\n' + '회의회의'.repeat(18_500) + '\n마지막 보충 답변';
  const response = await call({kind:'meeting',context});
  assert.equal(response.status,200);
  assert.equal(seen.length,2);
  assert.equal(JSON.parse(seen[0].input).source,context);
  const {store, max_output_tokens, ...countFields} = seen[1];
  assert.deepEqual(seen[0],countFields);
  assert.equal(countFields.truncation,'disabled');
  assert.equal(store,false);
  assert.equal(max_output_tokens,6_000);
  assert.match(countFields.instructions,/결정 변경 이력/);
  assert.match(countFields.instructions,/초기 결정의 근거를 최신 발언으로 대체하지 않는다/);
});

test('measured input must leave room for generating the summary, including on the documented snapshot', async t => {
  let requests = 0;
  const call = await summaryEndpoint(t, async (url) => {
    requests += 1;
    assert(isCount(url));
    return counted(395_000);
  }, 'gpt-5.4-mini-2026-03-17');
  const response = await call({kind:'meeting',context:'긴 노트'});
  assert.equal(response.status,413);
  assert.equal((await response.json()).code,'summary_context_too_large');
  assert.equal(requests,1);
});

test('fall back to generation when counting fails; upstream context overflow still requests a split', async t => {
  const call = await summaryEndpoint(t, async (url,request) => isCount(url) ? Response.json({}, {status:503}) : Response.json({
    error:{code:JSON.parse(request.body).input.includes('overflow') ? 'context_length_exceeded' : 'invalid_api_key',
      message:'private provider response'},
  },{status:400}));
  const overflow = await call({kind:'meeting',context:'overflow'});
  assert.equal(overflow.status,413);
  assert.equal((await overflow.json()).code,'summary_context_too_large');
  const other = await call({kind:'meeting',context:'ordinary'});
  assert.equal(other.status,502);
  assert.doesNotMatch(JSON.stringify(await other.json()),/private provider response|invalid_api_key/);
});

test('partial summary has a lower output budget and a stage-specific prompt', async t => {
  const seen = [];
  const call = await summaryEndpoint(t, async (url,request) => {
    if (isCount(url)) return counted(500);
    seen.push(JSON.parse(request.body));
    return result.clone();
  });
  assert.equal((await call({kind:'meeting',context:'첫 번째 구간',stage:'partial'})).status,200);
  assert.equal((await call({kind:'meeting',context:'잘못된 단계',stage:'unexpected'})).status,400);
  assert.equal(seen.length,1);
  assert(seen[0].max_output_tokens < 4_500);
  assert.match(seen[0].instructions,/이 구간의 중요한 최초 결정과 후속 변경/);
});

test('a capped summary is retried once with the same source and a higher output budget', async t => {
  const sent = [];
  const call = await summaryEndpoint(t, async (url,request) => {
    if (isCount(url)) return counted(2_000);
    sent.push(JSON.parse(request.body));
    return sent.length === 1 ? capped() : result.clone();
  });
  assert.equal((await call({kind:'meeting',context:'첫 발언과 보충 답변'})).status,200);
  assert.equal(sent.length,2);
  assert.deepEqual(sent[1],{...sent[0],max_output_tokens:12_000});
});

test('a retry cannot exceed context headroom and requests a split if it exhausts that room', async t => {
  const budgets = [];
  const call = await summaryEndpoint(t, async (url,request) => {
    if (isCount(url)) return counted(392_000);
    budgets.push(JSON.parse(request.body).max_output_tokens);
    return capped();
  });
  const response = await call({kind:'meeting',context:'한도에 가까운 노트'});
  assert.equal(response.status,413);
  assert.equal((await response.json()).code,'summary_context_too_large');
  assert.deepEqual(budgets,[6_000,8_000]);
});

test('repeatedly running out of output tokens is bounded and distinct from a context overflow', async t => {
  let generations = 0;
  const call = await summaryEndpoint(t, async (url) => {
    if (isCount(url)) return counted(2_000);
    generations += 1;
    return capped();
  });
  const response = await call({kind:'meeting',context:'short'});
  assert.equal(response.status,502);
  const body = await response.json();
  assert.match(body.error,/출력 한도/);
  assert.equal(body.code,undefined);
  assert.equal(generations,2);
});

test('a non-output incomplete response is not treated as a retry or context overflow', async t => {
  let generations = 0;
  const call = await summaryEndpoint(t, async (url) => {
    if (isCount(url)) return counted(2_000);
    generations += 1;
    return Response.json({status:'incomplete',incomplete_details:{reason:'content_filter'}});
  });
  assert.equal((await call({kind:'meeting',context:'short'})).status,502);
  assert.equal(generations,1);
});

test('a custom model is not assumed to have the default context window', async t => {
  const call = await summaryEndpoint(t, async (url) => {
    assert(!isCount(url));
    return result.clone();
  }, 'custom-text-model');
  assert.equal((await call({kind:'meeting',context:'짧은 노트'})).status,200);
});
