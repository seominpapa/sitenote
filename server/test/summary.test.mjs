import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { createApp } from '../app.mjs';

async function summaryEndpoint(t, transport) {
  const token = randomBytes(32).toString('hex');
  const app = createApp({accessToken:token, openaiKey:'mock', transport});
  const ready = once(app,'listening');
  app.listen(0,'127.0.0.1');
  await ready;
  t.after(() => new Promise(resolve => app.close(resolve)));
  return body => fetch(`http://127.0.0.1:${app.address().port}/summary`, {
    method:'POST', headers:{Authorization:'Bearer '+token, 'Content-Type':'application/json'},
    body:JSON.stringify(body),
  });
}

const result = Response.json({status:'completed',output:[{type:'message',content:[{
  type:'output_text',text:JSON.stringify({markdown:'# 결과',questions:[]}),
}]}]});

test('a 74K meeting is sent to the configured model without truncating its beginning or supplement', async t => {
  const seen = [];
  const call = await summaryEndpoint(t, async (_url,request) => {
    seen.push(JSON.parse(request.body));
    return result.clone();
  });
  const context = '첫 발언\n' + '회의회의'.repeat(18_500) + '\n마지막 보충 답변';
  const response = await call({kind:'meeting',context});
  assert.equal(response.status,200);
  assert.equal(seen.length,1);
  assert.equal(JSON.parse(seen[0].input).source,context);
  assert.equal(seen[0].truncation,'disabled');
  assert.equal(seen[0].store,false);
});

test('only an upstream context overflow requests a split, with no provider text exposed', async t => {
  const call = await summaryEndpoint(t, async (_url,request) => Response.json({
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
  const call = await summaryEndpoint(t, async (_url,request) => {
    seen.push(JSON.parse(request.body));
    return result.clone();
  });
  assert.equal((await call({kind:'meeting',context:'첫 번째 구간',stage:'partial'})).status,200);
  assert.equal((await call({kind:'meeting',context:'잘못된 단계',stage:'unexpected'})).status,400);
  assert.equal(seen.length,1);
  assert(seen[0].max_output_tokens < 4_500);
  assert.match(seen[0].instructions,/구간/);
});

test('running out of output tokens reports the distinct problem and does not request splitting', async t => {
  const call = await summaryEndpoint(t, async () => Response.json({
    status:'incomplete',incomplete_details:{reason:'max_output_tokens'},
  }));
  const response = await call({kind:'meeting',context:'short'});
  assert.equal(response.status,502);
  const body = await response.json();
  assert.match(body.error,/출력 한도/);
  assert.equal(body.code,undefined);
});
