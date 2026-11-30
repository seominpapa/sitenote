import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSummaryWorkflow } from '../web/summary.ts';
import { summaryContextTooLarge } from '../server/summary-policy.mjs';

const refA = '[record:meeting#opening]';
const refB = '[record:meeting#supplement]';
const opening = refA + '\n{"text":"처음에는 금요일로 제안함"}';
const supplement = refB + '\n{"text":"최종 일정 월요일을 확인함"}';
const transcript = opening + '\n\n' + supplement;
const overflow = () => Object.assign(Error('limit'), {code:summaryContextTooLarge});
const summary = (markdown: string) => ({markdown,questions:[]});

test('summarizes the full record and supplement once when the model accepts the context', async () => {
  const calls: object[] = [];
  const run = createSummaryWorkflow(async body => {calls.push(body); return summary('# 월요일');});
  assert.equal((await run('meeting',transcript,'')).markdown,'# 월요일');
  assert.deepEqual(calls,[{kind:'meeting',context:transcript}]);
});

test('splits only on context overflow, preserves sources, and resumes successful partials after failure', async () => {
  const seen: string[] = [];
  let fail = true;
  const run = createSummaryWorkflow(async ({context,stage}) => {
    seen.push(context);
    if (context === transcript) throw overflow();
    if (context === opening) {
      assert.equal(stage,'partial');
      return summary('# 금요일 제안 ' + refA);
    }
    if (context === supplement) {
      assert.equal(stage,'partial');
      if (fail) throw Error('network interrupted');
      return summary('# 월요일 결정 ' + refB);
    }
    assert.equal(stage,undefined);
    assert(context.indexOf(refA) < context.indexOf(refB));
    assert.match(context,/금요일 제안/);
    assert.match(context,/월요일 결정/);
    return summary('# 월요일');
  });
  await assert.rejects(run('meeting',transcript,''),/network interrupted/);
  fail = false;
  assert.equal((await run('meeting',transcript,'')).markdown,'# 월요일');
  assert.deepEqual(seen.slice(0,4),[transcript,opening,supplement,supplement]);
  assert.equal(seen.length,5);
});

test('does not fan out when the model or connection fails for another reason', async () => {
  let requests = 0;
  const run = createSummaryWorkflow(async () => {
    requests++;
    throw Error('OpenAI 권한 확인');
  });
  await assert.rejects(run('meeting',transcript,''),/권한 확인/);
  assert.equal(requests,1);
});

test('combines oversized intermediate summaries in smaller groups without losing either decision source', async () => {
  const refs = [refA, '[record:meeting#middle-1]', '[record:meeting#middle-2]', refB];
  const utterances = refs.map((ref, index) => ref + '\n' + JSON.stringify({text:`회의 발언 ${index}: ` + '점검 결과를 공유했습니다. '.repeat(22)}));
  const full = utterances.join('\n\n');
  const calls: {context: string; stage?: 'partial'}[] = [];
  const run = createSummaryWorkflow(async ({context,stage}) => {
    calls.push({context,stage});
    const included = refs.filter(ref => context.includes(ref));
    const draft = (index: number) => `${['금요일 납품 결정', '안건 1', '안건 2', '월요일 납품으로 변경 확정'][index]} ${refs[index]}`;
    if (context.includes('회의 발언')) {
      if (included.length !== 1) throw overflow();
      return summary(draft(refs.indexOf(included[0]!)));
    }
    if (included.length === 4 && context.includes('안건 1')) throw overflow();
    if (stage === 'partial') {
      assert.equal(included.length,2);
      return summary(draft(included.includes(refA) ? 0 : 3));
    }
    assert.deepEqual(included,[refA,refB]);
    assert(context.indexOf(refA) < context.indexOf(refB));
    return summary(`${draft(0)}\n${draft(3)}`);
  });
  assert.equal((await run('meeting',full,'')).markdown,`금요일 납품 결정 ${refA}\n월요일 납품으로 변경 확정 ${refB}`);
  assert.equal(calls.filter(call => call.stage === 'partial' && !call.context.includes('회의 발언')).length,2);
});
